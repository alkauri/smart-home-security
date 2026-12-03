import { describe, expect, it } from 'bun:test'
import { createApp, type SystemMode, type TelemetryPayload } from '../src/index'

interface TestOptions {
  failWrite?: boolean
  failAlert?: boolean
  mode?: SystemMode
  cooldownMs?: number
}

function makeTestApp(options: TestOptions = {}) {
  const written: TelemetryPayload[] = []
  const alerts: TelemetryPayload[] = []
  const modeChanges: SystemMode[] = []
  let clock = 1_000_000

  const app = createApp({
    deviceApiKey: 'test-secret-key',
    writeTelemetry: async (payload) => {
      if (options.failWrite) throw new Error('db down')
      written.push(payload)
    },
    sendAlert: async (payload) => {
      if (options.failAlert) throw new Error('webhook down')
      alerts.push(payload)
    },
    initialMode: options.mode,
    alertCooldownMs: options.cooldownMs,
    onModeChange: (mode) => {
      modeChanges.push(mode)
    },
    now: () => clock,
  })

  return {
    app,
    written,
    alerts,
    modeChanges,
    advance: (ms: number) => {
      clock += ms
    },
  }
}

function telemetryRequest(body: unknown, key = 'test-secret-key') {
  return new Request('http://localhost/api/telemetry', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-device-key': key },
    body: JSON.stringify(body),
  })
}

const motionEvent: TelemetryPayload = {
  deviceId: 'esp32-01',
  zone: 'front_door',
  sensorType: 'pir',
  triggered: true,
  rssi: -58,
}

describe('telemetry endpoint', () => {
  it('GET /health returns ok', async () => {
    const { app } = makeTestApp()
    const res = await app.handle(new Request('http://localhost/health'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('rejects invalid x-device-key', async () => {
    const { app, written } = makeTestApp()
    const res = await app.handle(telemetryRequest(motionEvent, 'wrong'))
    expect(res.status).toBe(401)
    expect(written).toHaveLength(0)
  })

  it('rejects invalid payload schema', async () => {
    const { app, written } = makeTestApp()
    const res = await app.handle(
      telemetryRequest({ ...motionEvent, deviceId: 'bad id with space', sensorType: 'camera' }),
    )
    expect(res.status).toBe(422)
    expect(written).toHaveLength(0)
  })

  it('accepts valid event and writes point', async () => {
    const { app, written } = makeTestApp()
    const res = await app.handle(telemetryRequest(motionEvent))
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ accepted: true })
    expect(written).toEqual([motionEvent])
  })

  it('returns 503 without leaking internal error when storage fails', async () => {
    const { app } = makeTestApp({ failWrite: true })
    const res = await app.handle(telemetryRequest(motionEvent))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'Telemetry storage unavailable' })
  })
})

describe('system mode', () => {
  it('defaults to DISARMED when no initial mode given', async () => {
    const { app } = makeTestApp()
    const res = await app.handle(
      new Request('http://localhost/api/system/mode', {
        headers: { 'x-device-key': 'test-secret-key' },
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ mode: 'DISARMED' })
  })

  it('rejects mode read and write without valid key', async () => {
    const { app, modeChanges } = makeTestApp()
    const read = await app.handle(
      new Request('http://localhost/api/system/mode', { headers: { 'x-device-key': 'nope' } }),
    )
    const write = await app.handle(
      new Request('http://localhost/api/system/mode', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-device-key': 'nope' },
        body: JSON.stringify({ mode: 'ARMED' }),
      }),
    )
    expect(read.status).toBe(401)
    expect(write.status).toBe(401)
    expect(modeChanges).toHaveLength(0)
  })

  it('rejects unknown mode value', async () => {
    const { app, modeChanges } = makeTestApp()
    const res = await app.handle(
      new Request('http://localhost/api/system/mode', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-device-key': 'test-secret-key' },
        body: JSON.stringify({ mode: 'SLEEP' }),
      }),
    )
    expect(res.status).toBe(422)
    expect(modeChanges).toHaveLength(0)
  })

  it('switches mode and reports it on read', async () => {
    const { app, modeChanges } = makeTestApp()
    const write = await app.handle(
      new Request('http://localhost/api/system/mode', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-device-key': 'test-secret-key' },
        body: JSON.stringify({ mode: 'ARMED' }),
      }),
    )
    expect(write.status).toBe(200)

    const read = await app.handle(
      new Request('http://localhost/api/system/mode', {
        headers: { 'x-device-key': 'test-secret-key' },
      }),
    )
    expect(await read.json()).toEqual({ mode: 'ARMED' })
    expect(modeChanges).toEqual(['ARMED'])
  })
})

describe('alerting', () => {
  it('does not alert while DISARMED but still stores telemetry', async () => {
    const { app, written, alerts } = makeTestApp({ mode: 'DISARMED' })
    const res = await app.handle(telemetryRequest(motionEvent))
    expect(res.status).toBe(201)
    expect(written).toHaveLength(1)
    expect(alerts).toHaveLength(0)
  })

  it('does not alert when ARMED but sensor is clear', async () => {
    const { app, alerts } = makeTestApp({ mode: 'ARMED' })
    await app.handle(telemetryRequest({ ...motionEvent, triggered: false }))
    expect(alerts).toHaveLength(0)
  })

  it('alerts once when ARMED and sensor triggered', async () => {
    const { app, alerts } = makeTestApp({ mode: 'ARMED' })
    const res = await app.handle(telemetryRequest(motionEvent))
    expect(res.status).toBe(201)
    expect(alerts).toEqual([motionEvent])
  })

  it('suppresses repeated alerts within cooldown, then allows again', async () => {
    const { app, alerts, advance } = makeTestApp({ mode: 'ARMED', cooldownMs: 30_000 })

    await app.handle(telemetryRequest(motionEvent))
    advance(10_000)
    await app.handle(telemetryRequest(motionEvent))
    expect(alerts).toHaveLength(1)

    advance(25_000)
    await app.handle(telemetryRequest(motionEvent))
    expect(alerts).toHaveLength(2)
  })

  it('keeps separate cooldown per device and sensor type', async () => {
    const { app, alerts } = makeTestApp({ mode: 'ARMED', cooldownMs: 30_000 })

    await app.handle(telemetryRequest(motionEvent))
    await app.handle(telemetryRequest({ ...motionEvent, sensorType: 'reed' }))
    await app.handle(telemetryRequest({ ...motionEvent, deviceId: 'esp32-02' }))

    expect(alerts).toHaveLength(3)
  })

  it('still returns 201 when webhook delivery fails', async () => {
    const { app, written } = makeTestApp({ mode: 'ARMED', failAlert: true })
    const res = await app.handle(telemetryRequest(motionEvent))
    expect(res.status).toBe(201)
    expect(written).toHaveLength(1)
  })

  it('does not alert when ARMED is set back to DISARMED', async () => {
    const { app, alerts } = makeTestApp({ mode: 'ARMED' })

    await app.handle(
      new Request('http://localhost/api/system/mode', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-device-key': 'test-secret-key' },
        body: JSON.stringify({ mode: 'DISARMED' }),
      }),
    )
    await app.handle(telemetryRequest(motionEvent))

    expect(alerts).toHaveLength(0)
  })
})
