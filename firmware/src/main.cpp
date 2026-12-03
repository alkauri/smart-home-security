// Node keamanan ESP32 - PIR + Magnetic Reed Switch (BASELINE SEDERHANA)
//
// Wiring (board esp32dev):
//   PIR    OUT -> GPIO27   (HIGH = gerakan terdeteksi)
//   Reed   COM -> GPIO15   (INPUT_PULLUP; NO -> GND; LOW=magnet menempel/tutup, HIGH=dibuka/triggered)
//   LED        -> GPIO4    (HIGH = menyala)
//   Buzzer     -> GPIO2    (active buzzer, HIGH = berbunyi)
//   VCC PIR    -> 3V3 (atau VIN 5V sesuai modul HC-SR501)
//   GND bersama-> GND board
//
// Sedang SEDERHANAKAN. Saat ini prioritas HANYA:
//   - sensor terbaca
//   - data masuk backend -> dashboard (HTTP POST)
//   - saat reed terbuka (sensor dijauhkan dari magnet): LED + buzzer lokal menyala/berbunyi
// MQTT & WiFi hardening DITUNDA sampai baseline stabil.
//
// Firmware hanya mengirim HTTP saat state berubah (+ heartbeat), bukan tiap loop.

#include <Arduino.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <WiFi.h>
#include <esp_task_wdt.h>

#if __has_include("esp_arduino_version.h")
#include "esp_arduino_version.h"
#endif

#if __has_include("secrets.h")
#include "secrets.h"
#else
#error "File include/secrets.h belum ada. Salin include/secrets.h.example menjadi include/secrets.h."
#endif

namespace {

constexpr uint8_t kPirPin = 27;
constexpr uint8_t kReedPin = 15;
constexpr uint8_t kLedPin = 4;
constexpr uint8_t kBuzzerPin = 2;

// Alarm lokal: saat pintu (reed) terbuka. Kalau true, gerakan PIR juga membunyikan alarm.
constexpr bool kAlarmOnMotion = false;

constexpr uint32_t kSampleIntervalMs = 20;
constexpr uint32_t kDebounceMs = 80;
constexpr uint32_t kHeartbeatMs = 60UL * 1000UL;
constexpr uint32_t kWifiRetryMs = 10UL * 1000UL;
constexpr uint16_t kHttpTimeoutMs = 4000;
constexpr uint32_t kWdtTimeoutSeconds = 30;

struct DebouncedInput {
  const char *sensorType;
  uint8_t pin;
  uint8_t activeLevel;
  bool stable;
  bool candidate;
  uint32_t candidateSinceMs;
};

// Reed bare switch ke GND + INPUT_PULLUP: magnet menempel = LOW (tutup), dibuka = HIGH (triggered).
constexpr uint8_t kPirActiveLevel = HIGH;
constexpr uint8_t kReedActiveLevel = HIGH;

DebouncedInput gPir{"pir", kPirPin, kPirActiveLevel, false, false, 0};
DebouncedInput gReed{"reed", kReedPin, kReedActiveLevel, false, false, 0};

uint32_t gLastWifiAttemptMs = 0;
uint32_t gLastHeartbeatMs = 0;
uint32_t gLastRawLogMs = 0;
uint32_t gLastBeepToggleMs = 0;
bool gWifiConnected = false;
bool gBuzzerOn = false;

bool readTriggered(const DebouncedInput &input) {
  return digitalRead(input.pin) == input.activeLevel;
}

bool updateDebounced(DebouncedInput &input, uint32_t now) {
  const bool raw = readTriggered(input);

  if (raw != input.candidate) {
    input.candidate = raw;
    input.candidateSinceMs = now;
    return false;
  }

  if (input.candidate != input.stable && now - input.candidateSinceMs >= kDebounceMs) {
    input.stable = input.candidate;
    return true;
  }

  return false;
}

void updateLocalAlarm(uint32_t now) {
  const bool doorOpen = gReed.stable;          // reed terbuka
  const bool motion = kAlarmOnMotion && gPir.stable;
  const bool alarm = doorOpen || motion;

  digitalWrite(kLedPin, alarm ? HIGH : LOW);

  if (!alarm) {
    digitalWrite(kBuzzerPin, LOW);
    gBuzzerOn = false;
    return;
  }

  // Beep 200 ms lalu diam 1800 ms.
  const uint32_t period = gBuzzerOn ? 200 : 1800;
  if (now - gLastBeepToggleMs >= period) {
    gLastBeepToggleMs = now;
    gBuzzerOn = !gBuzzerOn;
    digitalWrite(kBuzzerPin, gBuzzerOn ? HIGH : LOW);
  }
}

void initWatchdog() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  esp_task_wdt_config_t config = {};
  config.timeout_ms = kWdtTimeoutSeconds * 1000;
  config.idle_core_mask = 0;
  config.trigger_panic = true;

  if (esp_task_wdt_init(&config) == ESP_ERR_INVALID_STATE) {
    esp_task_wdt_reconfigure(&config);
  }
#else
  const esp_err_t err = esp_task_wdt_init(kWdtTimeoutSeconds, true);
  if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
    Serial.printf("[WDT] init gagal: %d\n", static_cast<int>(err));
  }
#endif

  esp_task_wdt_add(nullptr);
}

void onWifiEvent(WiFiEvent_t event, WiFiEventInfo_t info) {
  switch (event) {
    case ARDUINO_EVENT_WIFI_STA_GOT_IP:
      Serial.printf("[WiFi] dapat IP %s\n", WiFi.localIP().toString().c_str());
      break;
    case ARDUINO_EVENT_WIFI_STA_DISCONNECTED:
      Serial.printf("[WiFi] terputus (reason=%u)\n",
                    static_cast<unsigned>(info.wifi_sta_disconnected.reason));
      break;
    default:
      break;
  }
}

void ensureWifi(uint32_t now) {
  if (WiFi.status() == WL_CONNECTED) {
    if (!gWifiConnected) {
      gWifiConnected = true;
      Serial.printf("[WiFi] tersambung: IP %s, RSSI %d\n", WiFi.localIP().toString().c_str(),
                    WiFi.RSSI());
    }
    return;
  }

  gWifiConnected = false;

  if (now - gLastWifiAttemptMs < kWifiRetryMs) {
    return;
  }

  gLastWifiAttemptMs = now;
  Serial.printf("[WiFi] ulangi begin() untuk '%s' (status=%d)\n", WIFI_SSID,
                static_cast<int>(WiFi.status()));
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

bool postEvent(const char *sensorType, bool triggered) {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.printf("[HTTP] lewati %s: WiFi belum tersambung\n", sensorType);
    return false;
  }

  JsonDocument doc;
  doc["deviceId"] = DEVICE_ID;
  doc["zone"] = ZONE;
  doc["sensorType"] = sensorType;
  doc["triggered"] = triggered;
  doc["rssi"] = WiFi.RSSI();

  String body;
  serializeJson(doc, body);

  HTTPClient http;
  http.setConnectTimeout(kHttpTimeoutMs);
  http.setTimeout(kHttpTimeoutMs);

  if (!http.begin(API_URL)) {
    Serial.printf("[HTTP] begin() gagal, cek API_URL\n");
    return false;
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-device-key", DEVICE_API_KEY);

  const int status = http.POST(body);
  http.end();

  const bool accepted = (status == 201);
  if (accepted) {
    Serial.printf("[HTTP] %s triggered=%d terkirim\n", sensorType, triggered ? 1 : 0);
  } else {
    Serial.printf("[HTTP] %s triggered=%d -> status %d\n", sensorType, triggered ? 1 : 0, status);
  }

  return accepted;
}

}  // namespace

void setup() {
  Serial.begin(115200);
  delay(200);

  pinMode(kPirPin, INPUT);
  pinMode(kReedPin, INPUT_PULLUP);
  pinMode(kLedPin, OUTPUT);
  pinMode(kBuzzerPin, OUTPUT);
  digitalWrite(kLedPin, LOW);
  digitalWrite(kBuzzerPin, LOW);

  // Tes singkat saat boot: LED + buzzer aktif 300 ms.
  digitalWrite(kLedPin, HIGH);
  digitalWrite(kBuzzerPin, HIGH);
  delay(300);
  digitalWrite(kBuzzerPin, LOW);
  digitalWrite(kLedPin, LOW);

  // Seed state awal supaya boot tidak mengirim event palsu.
  gPir.stable = gPir.candidate = readTriggered(gPir);
  gPir.candidateSinceMs = millis();
  gReed.stable = gReed.candidate = readTriggered(gReed);
  gReed.candidateSinceMs = millis();

  initWatchdog();

  WiFi.mode(WIFI_STA);
  WiFi.persistent(false);
  WiFi.setAutoReconnect(true);
  WiFi.onEvent(onWifiEvent);

  Serial.printf("[BOOT] device=%s zone=%s pir=GPIO%u reed=GPIO%u led=GPIO%u buzzer=GPIO%u\n",
                DEVICE_ID, ZONE, static_cast<unsigned>(kPirPin), static_cast<unsigned>(kReedPin),
                static_cast<unsigned>(kLedPin), static_cast<unsigned>(kBuzzerPin));
  Serial.printf("[BOOT] MAC %s SSID '%s'\n", WiFi.macAddress().c_str(), WIFI_SSID);

  gLastWifiAttemptMs = 0;
  ensureWifi(millis());

  gLastHeartbeatMs = millis();
  gLastBeepToggleMs = millis();
}

void loop() {
  esp_task_wdt_reset();

  const uint32_t now = millis();

  ensureWifi(now);

  if (updateDebounced(gPir, now)) {
    postEvent(gPir.sensorType, gPir.stable);
  }

  if (updateDebounced(gReed, now)) {
    postEvent(gReed.sensorType, gReed.stable);
  }

  updateLocalAlarm(now);

  if (now - gLastHeartbeatMs >= kHeartbeatMs) {
    gLastHeartbeatMs = now;
    postEvent(gPir.sensorType, gPir.stable);
    postEvent(gReed.sensorType, gReed.stable);
  }

  if (now - gLastRawLogMs >= 2000) {
    gLastRawLogMs = now;
    Serial.printf("[RAW] pir=%d reed=%d (trigger: pir=%d reed=%d)\n", digitalRead(kPirPin),
                  digitalRead(kReedPin), gPir.stable ? 1 : 0, gReed.stable ? 1 : 0);
  }

  delay(kSampleIntervalMs);
}
