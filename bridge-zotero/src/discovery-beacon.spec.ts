/**
 * Tests for the Zotero discovery beacon: port sanitization, loopback bind
 * detection, DNS-rebinding `Host` validation, ordered port fallback, and the
 * hardened config answer (no CORS, no secret material).
 */
import { request, type IncomingHttpHeaders } from 'node:http'
import { connect as netConnect, createServer as createNetServer, type Server as NetServer } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BRIDGE_CONFIG_PATH } from './protocol.ts'
import {
  isLoopbackBindAddress,
  sanitizeBeaconPorts,
  startDiscoveryBeacon,
  type DiscoveryBeacon,
} from './discovery-beacon.ts'

/** Occupying servers grabbed for the port-fallback tests. */
const netServers: NetServer[] = []
/** Beacons still open; closed after every test. */
const beacons: DiscoveryBeacon[] = []

/** Bind a throwaway net server on a free loopback port and report it. */
async function occupy(): Promise<number> {
  const server = createNetServer()
  netServers.push(server)
  return await listenNet(server, 0)
}

/** A loopback port that no test server holds right now. */
async function freePort(): Promise<number> {
  const server = createNetServer()
  const port = await listenNet(server, 0)
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  return port
}

/** Subscribe, bind, and settle with the port the OS assigned. */
function listenNet(server: NetServer, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      const address = server.address()
      resolve(typeof address === 'object' && address !== null ? address.port : 0)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

/** One HTTP request against a beacon, with full control over `Host`. */
function send(
  port: number,
  path: string,
  options: { method?: string; host?: string } = {},
): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {}
    if (options.host !== undefined) headers.host = options.host
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      method: options.method ?? 'GET',
      headers,
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => { body += chunk })
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, body, headers: res.headers }) })
    })
    req.on('error', reject)
    req.end()
  })
}

/**
 * One raw-socket HTTP request, for cases the `http` client cannot express: it
 * always sends a `Host` header, so a genuinely Host-less probe must be written
 * by hand. HTTP/1.0 reaches the beacon handler; Node's llhttp rejects HTTP/1.1
 * requests with no `Host` at the parser level (400) before dispatch.
 */
function sendRaw(port: number, raw: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port })
    let data = ''
    socket.setEncoding('utf8')
    socket.setTimeout(2_000, () => { socket.destroy(new Error('raw request timed out')) })
    socket.on('connect', () => { socket.write(raw) })
    socket.on('data', (chunk: string) => { data += chunk })
    socket.on('end', () => {
      const headerEnd = data.indexOf('\r\n\r\n')
      const head = headerEnd === -1 ? data : data.slice(0, headerEnd)
      const body = headerEnd === -1 ? '' : data.slice(headerEnd + 4)
      const firstLine = head.split('\r\n')[0] ?? ''
      resolve({ status: Number(firstLine.split(' ')[1] ?? ''), body })
    })
    socket.on('error', reject)
  })
}

/** Response header names that would let a web page read the answer. */
function corsHeaderNames(headers: IncomingHttpHeaders): string[] {
  return Object.keys(headers).filter((name) => /^access-control-/iu.test(name))
}

afterEach(async () => {
  for (const beacon of beacons.splice(0)) await beacon.close()
  for (const server of netServers.splice(0)) {
    if (server.listening) await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  }
})

describe('sanitizeBeaconPorts', () => {
  it('drops unusable ports and duplicates while preserving order', () => {
    const mixed = [43199, 0, 65536, Number.NaN, -1, '43200', 43199, 43200, 1.5] as unknown as readonly number[]
    expect(sanitizeBeaconPorts(mixed)).toEqual([43199, 43200])
    expect(sanitizeBeaconPorts([1, 65535])).toEqual([1, 65535])
  })
})

describe('isLoopbackBindAddress', () => {
  it('accepts loopback literals and unknown shapes', () => {
    expect(isLoopbackBindAddress('127.0.0.1')).toBe(true)
    expect(isLoopbackBindAddress('127.1.2.3')).toBe(true)
    expect(isLoopbackBindAddress('::1')).toBe(true)
    expect(isLoopbackBindAddress('0:0:0:0:0:0:0:1')).toBe(true)
    expect(isLoopbackBindAddress('::ffff:127.0.0.1')).toBe(true)
    expect(isLoopbackBindAddress(undefined)).toBe(true)
    expect(isLoopbackBindAddress(null)).toBe(true)
    expect(isLoopbackBindAddress(42)).toBe(true)
  })

  it('rejects wildcard, routable, and named binds', () => {
    expect(isLoopbackBindAddress('0.0.0.0')).toBe(false)
    expect(isLoopbackBindAddress('192.168.1.5')).toBe(false)
    expect(isLoopbackBindAddress('example.com')).toBe(false)
    expect(isLoopbackBindAddress('::')).toBe(false)
  })
})

describe('startDiscoveryBeacon', () => {
  it('answers the config path with the real bridge URL and no CORS headers', async () => {
    const port = await freePort()
    const beacon = await startDiscoveryBeacon({
      hostPort: 12345,
      ports: [port],
      info: { pid: 4242, startedAt: '2026-11-30T00:00:00.000Z' },
    })
    expect(beacon).toBeDefined()
    if (beacon === undefined) throw new Error('beacon did not bind')
    beacons.push(beacon)

    const response = await send(port, BRIDGE_CONFIG_PATH, { host: `127.0.0.1:${port}` })
    expect(response.status).toBe(200)
    expect(response.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.headers['x-content-type-options']).toBe('nosniff')
    expect(corsHeaderNames(response.headers)).toEqual([])

    const payload = JSON.parse(response.body) as Record<string, unknown>
    expect(payload.wsUrl).toBe('ws://127.0.0.1:12345/zotero/bridge')
    expect(payload.beacon).toBe(true)
    expect(payload.pid).toBe(4242)
    expect(payload.startedAt).toBe('2026-11-30T00:00:00.000Z')
    expect(Object.keys(payload)).not.toContain('token')
    expect(response.body.toLowerCase()).not.toContain('token')
  })

  it('accepts localhost authorities case-insensitively', async () => {
    const port = await freePort()
    const beacon = await startDiscoveryBeacon({ hostPort: 12345, ports: [port] })
    if (beacon === undefined) throw new Error('beacon did not bind')
    beacons.push(beacon)

    expect((await send(port, BRIDGE_CONFIG_PATH, { host: `localhost:${port}` })).status).toBe(200)
    expect((await send(port, BRIDGE_CONFIG_PATH, { host: `LOCALHOST:${port}` })).status).toBe(200)
  })

  it('rejects a rebound, portless, mismatched, IPv6, or missing Host header', async () => {
    const port = await freePort()
    const beacon = await startDiscoveryBeacon({ hostPort: 12345, ports: [port] })
    if (beacon === undefined) throw new Error('beacon did not bind')
    beacons.push(beacon)

    const wrongPort = port === 65535 ? 65534 : port + 1
    expect((await send(port, BRIDGE_CONFIG_PATH, { host: `evil.example:${port}` })).status).toBe(403)
    expect((await send(port, BRIDGE_CONFIG_PATH, { host: '127.0.0.1' })).status).toBe(403)
    expect((await send(port, BRIDGE_CONFIG_PATH, { host: `localhost:${wrongPort}` })).status).toBe(403)
    expect((await send(port, BRIDGE_CONFIG_PATH, { host: `[::1]:${port}` })).status).toBe(403)
    // HTTP/1.0 reaches the handler with no Host at all; it must still be refused.
    expect((await sendRaw(port, 'GET /zotero/bridge-config HTTP/1.0\r\n\r\n')).status).toBe(403)
    // HTTP/1.1 without Host never reaches the handler (Node answers 400 first);
    // either way a Host-less request can never read the config answer.
    const noHostHttp11 = await sendRaw(port, 'GET /zotero/bridge-config HTTP/1.1\r\nConnection: close\r\n\r\n')
    expect(noHostHttp11.status).not.toBe(200)
    expect(noHostHttp11.body).not.toContain('wsUrl')
  })

  it('serves only GET and HEAD on the config path', async () => {
    const port = await freePort()
    const beacon = await startDiscoveryBeacon({ hostPort: 3080, ports: [port] })
    if (beacon === undefined) throw new Error('beacon did not bind')
    beacons.push(beacon)

    const post = await send(port, BRIDGE_CONFIG_PATH, { method: 'POST' })
    expect(post.status).toBe(405)
    expect(post.headers.allow).toBe('GET, HEAD')
    expect((await send(port, '/other')).status).toBe(404)
  })

  it('reports 503 with an empty body until the host reports its port', async () => {
    const port = await freePort()
    const beacon = await startDiscoveryBeacon({ hostPort: () => undefined, ports: [port] })
    if (beacon === undefined) throw new Error('beacon did not bind')
    beacons.push(beacon)

    const response = await send(port, BRIDGE_CONFIG_PATH)
    expect(response.status).toBe(503)
    expect(response.body).toBe('')
  })

  it('reports 503 while the host port is outside the valid range', async () => {
    const port = await freePort()
    const beacon = await startDiscoveryBeacon({ hostPort: () => 70000, ports: [port] })
    if (beacon === undefined) throw new Error('beacon did not bind')
    beacons.push(beacon)

    const response = await send(port, BRIDGE_CONFIG_PATH)
    expect(response.status).toBe(503)
    expect(response.body).toBe('')
  })

  it('moves to the next candidate when the first port is taken', async () => {
    const taken = await occupy()
    const free = await freePort()
    const beacon = await startDiscoveryBeacon({ hostPort: 12345, ports: [taken, free] })
    if (beacon === undefined) throw new Error('beacon did not bind')
    beacons.push(beacon)

    expect(beacon.port).toBe(free)
    const response = await send(free, BRIDGE_CONFIG_PATH)
    expect(response.status).toBe(200)
    expect((JSON.parse(response.body) as Record<string, unknown>).wsUrl).toBe('ws://127.0.0.1:12345/zotero/bridge')
  })

  it('gives up quietly (with one warning) when every candidate is taken', async () => {
    const warn = vi.fn()
    const beacon = await startDiscoveryBeacon({
      hostPort: 3080,
      ports: [await occupy(), await occupy()],
      warn,
    })

    expect(beacon).toBeUndefined()
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]?.[0]).toMatch(/every discovery beacon port is busy/)
  })

  it('releases the port on close, and close is idempotent', async () => {
    const port = await freePort()
    const beacon = await startDiscoveryBeacon({ hostPort: 3080, ports: [port] })
    if (beacon === undefined) throw new Error('beacon did not bind')

    await beacon.close()

    await expect(send(port, BRIDGE_CONFIG_PATH)).rejects.toThrow()
    await expect(beacon.close()).resolves.toBeUndefined()
  })

  it('answers HEAD with headers and an empty body', async () => {
    const port = await freePort()
    const beacon = await startDiscoveryBeacon({ hostPort: 12345, ports: [port] })
    if (beacon === undefined) throw new Error('beacon did not bind')
    beacons.push(beacon)

    const response = await send(port, BRIDGE_CONFIG_PATH, { method: 'HEAD' })
    expect(response.status).toBe(200)
    expect(response.body).toBe('')
    expect(response.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.headers['x-content-type-options']).toBe('nosniff')
    expect(Number(response.headers['content-length'])).toBeGreaterThan(0)
    expect(corsHeaderNames(response.headers)).toEqual([])
  })
})
