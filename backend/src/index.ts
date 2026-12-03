import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { InfluxDB, Point } from '@influxdata/influxdb-client'
import { Elysia, t } from 'elysia'

export type SystemMode = 'ARMED' | 'DISARMED'

export interface TelemetryPayload {
  deviceId: string
  zone: string
  sensorType: 'pir' | 'reed'
  triggered: boolean
  rssi?: number
}

export interface AppConfig {
  deviceApiKey: string
  writeTelemetry: (payload: TelemetryPayload) => Promise<void>
  /** Dipanggil hanya saat mode ARMED dan sensor triggered, setelah lolos cooldown. */
  sendAlert?: (payload: TelemetryPayload) => Promise<void>
  initialMode?: SystemMode
  onModeChange?: (mode: SystemMode) => void | Promise<void>
  /** Jarak minimum antar alert untuk device+sensor yang sama. */
  alertCooldownMs?: number
  /** Sumber waktu yang bisa diinjeksi untuk test. */
  now?: () => number
}

const TelemetryBody = t.Object({
  deviceId: t.String({ minLength: 1, maxLength: 64, pattern: '^[a-zA-Z0-9_-]+$' }),
  zone: t.String({ minLength: 1, maxLength: 32, pattern: '^[a-zA-Z0-9_-]+$' }),
  sensorType: t.Union([t.Literal('pir'), t.Literal('reed')]),
  triggered: t.Boolean(),
  rssi: t.Optional(t.Integer({ minimum: -120, maximum: 0 })),
})

const ModeBody = t.Object({
  mode: t.Union([t.Literal('ARMED'), t.Literal('DISARMED')]),
})

const DEFAULT_ALERT_COOLDOWN_MS = 30_000

function keysMatch(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false
  const a = createHash('sha256').update(provided).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

export function createApp(config: AppConfig) {
  const sendAlert = config.sendAlert
  const now = config.now ?? Date.now
  const cooldownMs = config.alertCooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS

  let mode: SystemMode = config.initialMode ?? 'DISARMED'
  const lastAlertAt = new Map<string, number>()

  const authorized = (key: string | undefined) => keysMatch(key, config.deviceApiKey)

  const alertAllowed = (payload: TelemetryPayload): boolean => {
    const key = `${payload.deviceId}:${payload.sensorType}`
    const at = now()
    const last = lastAlertAt.get(key)

    if (last !== undefined && at - last < cooldownMs) {
      return false
    }

    lastAlertAt.set(key, at)
    return true
  }

  return new Elysia()
    .get('/health', () => ({ ok: true }))
    .get('/api/system/mode', ({ headers, set }) => {
      if (!authorized(headers['x-device-key'])) {
        set.status = 401
        return { error: 'Unauthorized' }
      }
      return { mode }
    })
    .post(
      '/api/system/mode',
      async ({ body, headers, set }) => {
        if (!authorized(headers['x-device-key'])) {
          set.status = 401
          return { error: 'Unauthorized' }
        }

        mode = body.mode

        try {
          await config.onModeChange?.(mode)
        } catch (err) {
          console.error('Mode persistence failed:', err)
        }

        return { mode }
      },
      { body: ModeBody },
    )
    .post(
      '/api/telemetry',
      async ({ body, headers, set }) => {
        if (!authorized(headers['x-device-key'])) {
          set.status = 401
          return { error: 'Unauthorized' }
        }

        try {
          await config.writeTelemetry(body)
        } catch (err) {
          console.error('InfluxDB write failed:', err)
          set.status = 503
          return { error: 'Telemetry storage unavailable' }
        }

        if (mode === 'ARMED' && body.triggered && sendAlert && alertAllowed(body)) {
          try {
            await sendAlert(body)
          } catch (err) {
            // Data sudah tersimpan; kegagalan webhook tidak boleh menggagalkan request.
            console.error('Alert delivery failed:', err)
          }
        }

        set.status = 201
        return { accepted: true }
      },
      { body: TelemetryBody },
    )
}

export async function loadSystemMode(path: string): Promise<SystemMode | undefined> {
  try {
    const parsed = (await Bun.file(path).json()) as { mode?: unknown }
    return parsed.mode === 'ARMED' || parsed.mode === 'DISARMED' ? parsed.mode : undefined
  } catch {
    return undefined
  }
}

export async function saveSystemMode(path: string, mode: SystemMode): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await Bun.write(path, `${JSON.stringify({ mode }, null, 2)}\n`)
}

function createInfluxWriter() {
  const url = process.env.INFLUXDB_URL ?? 'http://localhost:8086'
  const token = process.env.INFLUXDB_TOKEN
  const org = process.env.INFLUXDB_ORG ?? 'smart-home'
  const bucket = process.env.INFLUXDB_BUCKET ?? 'security'

  if (!token) throw new Error('INFLUXDB_TOKEN is required')

  const client = new InfluxDB({ url, token })
  const writeApi = client.getWriteApi(org, bucket, 'ms')

  // ponytail: flush per request untuk visibilitas instan; ganti ke batch queue kalau >50 req/s.
  return async (payload: TelemetryPayload) => {
    const point = new Point('security_event')
      .tag('device_id', payload.deviceId)
      .tag('zone', payload.zone)
      .tag('sensor_type', payload.sensorType)
      .booleanField('triggered', payload.triggered)
      .intField('alert_level', payload.triggered ? 1 : 0)

    if (payload.rssi !== undefined) {
      point.intField('rssi', payload.rssi)
    }

    writeApi.writePoint(point)
    await writeApi.flush()
  }
}

function createWebhookNotifier() {
  const url = process.env.ALERT_WEBHOOK_URL
  if (!url) return undefined

  const field = process.env.ALERT_WEBHOOK_FIELD ?? 'text'

  return async (payload: TelemetryPayload) => {
    const signal = payload.rssi === undefined ? '' : `, RSSI ${payload.rssi}`
    const message = `ALERT: ${payload.zone} / ${payload.sensorType} TRIGGERED on ${payload.deviceId}${signal}`

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ [field]: message }),
      signal: AbortSignal.timeout(5000),
    })

    if (!res.ok) {
      throw new Error(`webhook responded ${res.status}`)
    }
  }
}

if (import.meta.main) {
  const deviceApiKey = process.env.DEVICE_API_KEY
  if (!deviceApiKey) throw new Error('DEVICE_API_KEY is required')

  const port = Number(process.env.PORT ?? 3000)
  const statePath = process.env.STATE_FILE ?? './data/system-state.json'
  const initialMode = await loadSystemMode(statePath)

  const app = createApp({
    deviceApiKey,
    writeTelemetry: createInfluxWriter(),
    sendAlert: createWebhookNotifier(),
    initialMode,
    onModeChange: (mode) => saveSystemMode(statePath, mode),
    alertCooldownMs: Number(process.env.ALERT_COOLDOWN_MS ?? 30_000),
  })

  app.listen(port)
  console.log(`Backend listening on http://localhost:${port} (mode: ${initialMode ?? 'DISARMED'})`)
}
