// Smoke test end-to-end: backend -> InfluxDB, tanpa hardware.
// Jalankan: bun run smoke  (dari folder backend, membaca ../.env)
import { InfluxDB } from '@influxdata/influxdb-client'

const baseUrl = process.env.SMOKE_BASE_URL ?? 'http://localhost:3000'
const apiKey = process.env.DEVICE_API_KEY
const influxUrl = process.env.INFLUXDB_URL ?? 'http://localhost:8086'
const influxToken = process.env.INFLUXDB_TOKEN
const org = process.env.INFLUXDB_ORG ?? 'smart-home'
const bucket = process.env.INFLUXDB_BUCKET ?? 'security'

if (!apiKey || !influxToken) {
  console.error('DEVICE_API_KEY dan INFLUXDB_TOKEN harus tersedia (jalankan dengan --env-file=../.env)')
  process.exit(1)
}

const headers = { 'content-type': 'application/json', 'x-device-key': apiKey }
const checks: Array<[string, boolean, string]> = []

function check(name: string, ok: boolean, detail = '') {
  checks.push([name, ok, detail])
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

async function api(path: string, init?: RequestInit) {
  const res = await fetch(`${baseUrl}${path}`, { ...init, headers })
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> }
}

async function setMode(mode: 'ARMED' | 'DISARMED') {
  return api('/api/system/mode', { method: 'POST', body: JSON.stringify({ mode }) })
}

async function sendEvent(triggered: boolean) {
  return api('/api/telemetry', {
    method: 'POST',
    body: JSON.stringify({
      deviceId: 'esp32-smoke',
      zone: 'smoke_test',
      sensorType: 'pir',
      triggered,
      rssi: -60,
    }),
  })
}

const health = await api('/health')
check('backend /health', health.status === 200 && health.body.ok === true)

const current = await api('/api/system/mode')
check('GET /api/system/mode', current.status === 200, `mode=${current.body.mode}`)
const originalMode = current.body.mode === 'ARMED' ? 'ARMED' : 'DISARMED'

const disarmed = await setMode('DISARMED')
check('POST mode DISARMED', disarmed.status === 200 && disarmed.body.mode === 'DISARMED')

const stored = await sendEvent(true)
check('telemetry saat DISARMED diterima', stored.status === 201)

const armed = await setMode('ARMED')
check('POST mode ARMED', armed.status === 200 && armed.body.mode === 'ARMED')

const alerted = await sendEvent(true)
check('telemetry saat ARMED diterima', alerted.status === 201)

const restore = await setMode(originalMode)
check(`mode dikembalikan ke ${originalMode}`, restore.status === 200)

const queryApi = new InfluxDB({ url: influxUrl, token: influxToken }).getQueryApi(org)
try {
  const rows = await queryApi.collectRows<{ _time: string; _value: boolean }>(
    `from(bucket: "${bucket}")
      |> range(start: -5m)
      |> filter(fn: (r) => r._measurement == "security_event" and r._field == "triggered" and r.zone == "smoke_test")
      |> last()`,
  )
  check('data smoke_test tersimpan di InfluxDB', rows.length > 0, `rows=${rows.length}`)
} catch (err) {
  check('query InfluxDB', false, err instanceof Error ? err.message : String(err))
}

const failed = checks.filter(([, ok]) => !ok)
console.log(`\n${checks.length - failed.length}/${checks.length} check lulus`)
process.exit(failed.length === 0 ? 0 : 1)
