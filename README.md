# Smart Home Security

Sistem keamanan rumah berbasis ESP32: sensor PIR + magnetic reed switch mengirim event ke backend Elysia, disimpan di InfluxDB v2, lalu ditampilkan di Grafana. Backend juga menangani mode `ARMED`/`DISARMED` dan pengiriman webhook alert dengan cooldown.

```
ESP32 (PIR + Reed)  --HTTP JSON-->  Elysia (validasi + mode + alert)  -->  InfluxDB v2  -->  Grafana
```

## Struktur

| Path | Isi |
|---|---|
| `backend/` | Bun + Elysia, endpoint `/health`, `/api/telemetry`, `/api/system/mode` |
| `firmware/` | PlatformIO project ESP32 (`esp32dev`) |
| `infra/grafana/` | Provisioning datasource + dashboard JSON |
| `docker-compose.yml` | InfluxDB 2.7 + Grafana 11.3 |
| `.env` | Secret lokal (gitignored) |
| `smart-home-security.code-workspace` | Multi-root workspace VS Code |

## Prasyarat

- **Bun** ≥ 1.3 (`bun --version`)
- **Docker Desktop** (docker + compose)
- **PlatformIO** (extension VS Code atau CLI `pio`)
- Board **esp32dev** + sensor PIR + magnetic reed switch

## Quickstart

```powershell
# 1. Infra
copy .env.example .env      # hanya kalau .env belum ada
docker compose up -d        # InfluxDB :8086, Grafana :3001
docker compose ps           # tunggu sampai kedua service "healthy"

# 2. Backend
cd backend
bun install
bun run dev                 # http://localhost:3000

# 3. Cek pipeline tanpa hardware (terminal lain)
cd backend
bun run smoke               # 8 check: health, mode, telemetry, data masuk InfluxDB

# 4. Grafana
#    http://localhost:3001  login pakai GRAFANA_ADMIN_USER / GRAFANA_ADMIN_PASSWORD dari .env
```

Firmware:

```powershell
cd firmware
copy include\secrets.h.example include\secrets.h   # kalau belum ada
# edit secrets.h: WIFI_SSID, WIFI_PASSWORD, API_URL (IP LAN PC), DEVICE_API_KEY
pio run -t upload
pio device monitor
```

> `API_URL` **tidak boleh** `localhost`. Cari IP LAN PC dengan `ipconfig` (misal `192.168.1.15`), pastikan ESP32 dan PC di jaringan yang sama.

## Menjalankan di jaringan lain (kampus / hotspot)

URUTAN WAJIB: **Docker → backend → baru nyalakan/colok ESP32.** Kalau backend belum siap, event pertama hilang.

```powershell
# 1. Pastikan Docker Desktop sudah RUNNING (ikon paus di tray tidak animasi)
docker version              # kalau "not recognized", lihat Troubleshooting

# 2. Infra (dari root project)
cd "C:\Users\alkau\OneDrive\Documents\Desktop\belajar agentic ai\smart-home-security"
docker compose up -d
docker compose ps           # tunggu sampai ada kata "healthy"

# 3. Backend (terminal terpisah, biarkan terbuka)
cd backend
bun install                 # sekali saja per mesin
bun run dev

# 4. Verifikasi cepat tanpa hardware
bun run smoke               # harus 8/8 lulus

# 5. Baru colok ESP32
```

Ganti jaringan = `API_URL` di `firmware/include/secrets.h` harus menunjuk IP PC **di jaringan itu**:

```powershell
ipconfig | Select-String "IPv4"     # catat IP yang dipakai (mis. 192.168.1.15)
# edit secrets.h -> #define API_URL "http://<IP-ITU>:3000/api/telemetry"
cd firmware
pio run -t upload --upload-port COM3   # tahan BOOT + tekan EN saat upload
```

Catatan jaringan kampus:

- WiFi kampus sering pakai **WPA2-Enterprise** (butuh username) atau **captive portal** — ESP32 tidak bisa login halaman portal. Solusi paling praktis: pakai **hotspot HP** (aktifkan band 2.4 GHz) atau hotspot laptop, lalu isi SSID/password hotspot itu di `secrets.h`.
- Banyak WiFi kampus mengaktifkan **client isolation**: ESP32 bisa dapat IP tapi tidak bisa menghubungi PC. Gejalanya `status -1` di serial.
- Kalau pakai laptop lain, tambahkan rule firewall (PowerShell **Administrator**):

  ```powershell
  New-NetFirewallRule -DisplayName "Smart Home Backend" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Any
  ```

Arti kode error di Serial Monitor:

| Log | Arti |
|---|---|
| `[WiFi] ... reason=15` | Password WiFi salah |
| `[WiFi] ... reason=201` | SSID tidak ditemukan (salah nama / 5 GHz) |
| `[HTTP] ... status -1` | Tidak bisa connect ke backend: IP salah, firewall, atau client isolation |
| `[HTTP] ... status 401` | `DEVICE_API_KEY` di `secrets.h` beda dengan `.env` |
| `[HTTP] ... status 422` | Payload ditolak backend (biasanya kode firmware lama) |

Mematikan semuanya: `Ctrl+C` di terminal backend, lalu `docker compose stop` (data tetap ada) atau `docker compose down` (container dihapus, data tetap di volume).

## Endpoint

| Method | Path | Header wajib | Body |
|---|---|---|---|
| `GET` | `/health` | – | – |
| `POST` | `/api/telemetry` | `x-device-key` | `{ deviceId, zone, sensorType: "pir"\|"reed", triggered, rssi? }` |
| `GET` | `/api/system/mode` | `x-device-key` | – |
| `POST` | `/api/system/mode` | `x-device-key` | `{ mode: "ARMED"\|"DISARMED" }` |

Contoh:

```powershell
curl.exe http://localhost:3000/health

curl.exe -X POST http://localhost:3000/api/telemetry `
  -H "x-device-key: <DEVICE_API_KEY>" -H "content-type: application/json" `
  -d '{\"deviceId\":\"esp32-01\",\"zone\":\"front_door\",\"sensorType\":\"pir\",\"triggered\":true,\"rssi\":-58}'

curl.exe -X POST http://localhost:3000/api/system/mode `
  -H "x-device-key: <DEVICE_API_KEY>" -H "content-type: application/json" `
  -d '{\"mode\":\"ARMED\"}'
```

Respons: `201 {"accepted":true}` saat data tersimpan, `401` key salah, `422` payload tidak valid, `503` InfluxDB tidak bisa ditulis.

## Wiring Firmware

| Sensor | Pin sensor | ESP32 |
|---|---|---|
| PIR | OUT | GPIO27 |
| Reed switch | COM | GPIO26 |
| Reed switch | NO | GND |
| PIR | VCC | 3V3 (atau VIN 5V untuk HC-SR501) |
| Semua | GND | GND |

Logika: `HIGH` = triggered. Reed memakai `INPUT_PULLUP`, jadi magnet dekat = `LOW` = pintu tertutup.

Firmware mengirim HTTP hanya saat state berubah (debounce 60 ms) plus heartbeat 60 detik. Ada auto-reconnect WiFi, HTTP timeout 4 detik, dan task watchdog 30 detik.

## Environment

| Variable | Default | Fungsi |
|---|---|---|
| `INFLUXDB_USERNAME` / `INFLUXDB_PASSWORD` | – | Login InfluxDB saat init |
| `INFLUXDB_ORG` / `INFLUXDB_BUCKET` | `smart-home` / `security` | Organisasi & bucket |
| `INFLUXDB_TOKEN` | – | Token tulis InfluxDB (dipakai backend & Grafana) |
| `INFLUXDB_URL` | `http://localhost:8086` | URL InfluxDB dari host |
| `GRAFANA_ADMIN_USER` / `GRAFANA_ADMIN_PASSWORD` | – | Login Grafana |
| `PORT` | `3000` | Port backend |
| `DEVICE_API_KEY` | – | Secret `x-device-key` (harus sama dengan `secrets.h`) |
| `STATE_FILE` | `./data/system-state.json` | Lokasi persistensi mode |
| `ALERT_WEBHOOK_URL` | kosong (mati) | Webhook alert (Slack/Discord/generic) |
| `ALERT_WEBHOOK_FIELD` | `text` | `content` untuk Discord |
| `ALERT_COOLDOWN_MS` | `30000` | Jeda minimum alert per device+sensor |

## Data di InfluxDB

- Measurement: `security_event`
- Tag (kardinalitas rendah): `device_id`, `zone`, `sensor_type`
- Field: `triggered` (bool), `alert_level` (int), `rssi` (int, opsional)
- Retention bucket: 30 hari

## Troubleshooting

| Gejala | Penyebab / solusi |
|---|---|
| `docker: command not found` | Binary ada di `%LOCALAPPDATA%\Programs\DockerDesktop\resources\bin`. Tambahkan folder itu ke PATH (butuh restart terminal). |
| Grafana tidak bisa query | Token di `.env` berbeda dengan token yang tertanam di volume InfluxDB. Jalankan `docker compose down -v` lalu `up -d` (data hilang). |
| ESP32 gagal kirim (status < 0) | `API_URL` masih `localhost`/IP salah, atau Windows Firewall memblokir port 3000. Tambahkan inbound rule TCP 3000. |
| ESP32 reset berulang | Task watchdog reboot karena loop terblokir. Pastikan `delay()` panjang tidak dipakai dan WiFi tetap terjangkau. |
| Data tidak terlihat di Grafana | Range waktu dashboard (default 6 jam) tidak mencakup data; cek panel *Device Last Seen*. |

## Keamanan

- `.env`, `firmware/include/secrets.h`, `backend/data/`, `.pio/` sudah di-gitignore.
- Token InfluxDB tidak pernah dikirim ke ESP32; device hanya memegang `DEVICE_API_KEY`.
- `x-device-key` yang sama dipakai untuk telemetry dan mode. Untuk produksi, pisahkan `ADMIN_API_KEY` untuk endpoint mode.
- Untuk akses dari internet: taruh backend di belakang HTTPS reverse proxy (misal Caddy), jangan expose InfluxDB/Grafana langsung.
