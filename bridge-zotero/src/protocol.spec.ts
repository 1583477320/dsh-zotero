import { describe, expect, it } from 'vitest'
import {
  BEACON_PORTS,
  BRIDGE_CONFIG_PATH,
  BRIDGE_PATH,
  DEFAULT_BRIDGE_CAPS,
  DEFAULT_ZOTERO_READ_MAX_CHARS,
  HELLO_TIMEOUT_MS,
  LEGACY_BRIDGE_PORTS,
  MIN_ZOTERO_READ_MAX_CHARS,
  PING_INTERVAL_MS,
  bridgeConfigPayload,
  isLoopbackBridgeUrl,
  isServerFrame,
  parseBridgeConfigPayload,
  parseFrame,
} from './protocol.ts'

/** Caps an extension sends when it knows its own Zotero build. */
const CAPS = { zoteroVersion: '10.0.8', readOnly: false, supportsReaderText: true }

describe('constants', () => {
  it('uses Zotero-specific paths distinct from the browser bridge', () => {
    expect(BRIDGE_PATH).toBe('/zotero/bridge')
    expect(BRIDGE_CONFIG_PATH).toBe('/zotero/bridge-config')
    expect(BRIDGE_PATH).not.toBe('/ext/bridge')
  })

  it('reserves beacon ports outside the live browser range 43189-43198', () => {
    expect(BEACON_PORTS).toEqual([43199, 43200, 43201, 43202, 43203, 43204, 43205, 43206, 43207, 43208])
    for (const port of BEACON_PORTS) {
      expect(port).toBeGreaterThanOrEqual(43199)
      expect(port).toBeLessThanOrEqual(43208)
      expect(port).toBeGreaterThan(43198) // no overlap with the live browser beacon 43189-43198
    }
  })

  it('exposes the documented timing and output caps', () => {
    expect(HELLO_TIMEOUT_MS).toBe(5_000)
    expect(PING_INTERVAL_MS).toBe(30_000)
    expect(DEFAULT_ZOTERO_READ_MAX_CHARS).toBe(32_000)
    expect(MIN_ZOTERO_READ_MAX_CHARS).toBe(500)
    expect(LEGACY_BRIDGE_PORTS).toEqual([3080, 3081, 3090, 14389])
  })
})

describe('parseFrame', () => {
  it('parses a hello frame carrying caps', () => {
    expect(parseFrame(JSON.stringify({ t: 'hello', token: 'x', caps: CAPS })))
      .toEqual({ t: 'hello', token: 'x', caps: CAPS })
  })

  it('parses a hello without caps by filling conservative defaults', () => {
    // An older extension omits caps; the token still authenticates and the
    // parser normalizes the frame so consumers never see a missing field.
    expect(parseFrame('{"t":"hello","token":"x"}'))
      .toEqual({ t: 'hello', token: 'x', caps: DEFAULT_BRIDGE_CAPS })
  })

  it('rejects hello with a missing or non-string token', () => {
    expect(parseFrame('{"t":"hello"}')).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'hello', token: 5 }))).toBeUndefined()
  })

  it('rejects hello with a malformed caps object', () => {
    expect(parseFrame(JSON.stringify({ t: 'hello', token: 'x', caps: { zoteroVersion: 1, readOnly: false, supportsReaderText: false } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'hello', token: 'x', caps: { zoteroVersion: '10', readOnly: 'no', supportsReaderText: false } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'hello', token: 'x', caps: { zoteroVersion: '10' } }))).toBeUndefined()
  })

  it('parses tool.result success and failure forms', () => {
    expect(parseFrame('{"t":"tool.result","id":"1","ok":true,"result":{"text":"hi"}}'))
      .toEqual({ t: 'tool.result', id: '1', ok: true, result: { text: 'hi' } })
    expect(parseFrame(JSON.stringify({ t: 'tool.result', id: '2', ok: false, error: { code: 'timeout', message: 'too slow' } })))
      .toEqual({ t: 'tool.result', id: '2', ok: false, error: { code: 'timeout', message: 'too slow' } })
    // An unknown code is still a valid ToolError (open set).
    expect(parseFrame(JSON.stringify({ t: 'tool.result', id: '3', ok: false, error: { code: 'zotero-not-running', message: 'Zotero is closed' } }))).toBeDefined()
    expect(parseFrame(JSON.stringify({ t: 'tool.result', id: '4', ok: false, error: { code: 'future-code', message: 'x' } }))).toBeDefined()
  })

  it('rejects malformed tool.result payloads', () => {
    expect(parseFrame(JSON.stringify({ t: 'tool.result', id: '1', ok: true }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'tool.result', id: 5, ok: true, result: {} }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'tool.result', id: '1', ok: false }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'tool.result', id: '1', ok: false, error: { code: 1, message: 'x' } }))).toBeUndefined()
  })

  it('parses every server-side frame', () => {
    expect(parseFrame(JSON.stringify({ t: 'hello.ok', caps: CAPS })))
      .toEqual({ t: 'hello.ok', caps: CAPS })
    expect(parseFrame(JSON.stringify({ t: 'tool.call', id: 'c1', name: 'zotero_get_selected', args: {}, expiresAt: 1_700_000_000_000 })))
      .toEqual({ t: 'tool.call', id: 'c1', name: 'zotero_get_selected', args: {}, expiresAt: 1_700_000_000_000 })
    expect(parseFrame(JSON.stringify({ t: 'tool.call', id: 'c2', name: 'zotero_get_item', args: { itemKey: 'ABCD1234' }, expiresAt: 1_700_000_000_000, sessionId: 'sess-1' })))
      .toEqual({ t: 'tool.call', id: 'c2', name: 'zotero_get_item', args: { itemKey: 'ABCD1234' }, expiresAt: 1_700_000_000_000, sessionId: 'sess-1' })
    expect(parseFrame(JSON.stringify({ t: 'tool.cancel', id: 'c1' })))
      .toEqual({ t: 'tool.cancel', id: 'c1' })
    expect(parseFrame(JSON.stringify({ t: 'ping' }))).toEqual({ t: 'ping' })
    expect(parseFrame(JSON.stringify({ t: 'error', code: 'bad-token', message: 'rejected' })))
      .toEqual({ t: 'error', code: 'bad-token', message: 'rejected' })
    expect(parseFrame(JSON.stringify({ t: 'pong' }))).toEqual({ t: 'pong' })
  })

  it('rejects malformed server-side payloads', () => {
    expect(parseFrame(JSON.stringify({ t: 'hello.ok', caps: { zoteroVersion: '10' } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'tool.call', id: '1', name: 'x' }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'tool.call', id: '1', name: 'x', args: [], expiresAt: 1 }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'tool.call', id: '1', name: 'x', args: {}, expiresAt: Number.POSITIVE_INFINITY }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'tool.call', id: '1', name: 'x', args: {}, expiresAt: 1, sessionId: '' }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'tool.cancel', id: 1 }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'error', code: 1, message: 'x' }))).toBeUndefined()
  })

  it('rejects non-frames', () => {
    expect(parseFrame('not json')).toBeUndefined()
    expect(parseFrame(JSON.stringify(null))).toBeUndefined()
    expect(parseFrame(JSON.stringify([1, 2]))).toBeUndefined()
    expect(parseFrame(JSON.stringify('{"t":"ping"}'))).toBeUndefined()
    expect(parseFrame(JSON.stringify({}))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'nope' }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 42 }))).toBeUndefined()
  })
})

describe('isServerFrame', () => {
  it('classifies frames by sender side', () => {
    const hello = parseFrame('{"t":"hello","token":"x"}')!
    const result = parseFrame('{"t":"tool.result","id":"1","ok":true,"result":{}}')!
    const call = parseFrame(JSON.stringify({ t: 'tool.call', id: '1', name: 'zotero_get_selected', args: {}, expiresAt: 1 }))!
    const ping = parseFrame(JSON.stringify({ t: 'ping' }))!

    expect(isServerFrame(hello)).toBe(false)
    expect(isServerFrame(result)).toBe(false)
    expect(isServerFrame(call)).toBe(true)
    expect(isServerFrame(ping)).toBe(true)
  })

  it('marks every server vocabulary frame true and every client frame false', () => {
    const serverShapes: string[] = [
      JSON.stringify({ t: 'hello.ok', caps: CAPS }),
      JSON.stringify({ t: 'tool.call', id: '1', name: 'x', args: {}, expiresAt: 1 }),
      JSON.stringify({ t: 'tool.cancel', id: '1' }),
      JSON.stringify({ t: 'ping' }),
      JSON.stringify({ t: 'error', code: 'x', message: 'm' }),
    ]
    for (const text of serverShapes) expect(isServerFrame(parseFrame(text)!)).toBe(true)

    const clientShapes: string[] = [
      '{"t":"hello","token":"x"}',
      '{"t":"tool.result","id":"1","ok":true,"result":{}}',
      JSON.stringify({ t: 'tool.result', id: '1', ok: false, error: { code: 'internal', message: 'm' } }),
      JSON.stringify({ t: 'pong' }),
    ]
    for (const text of clientShapes) expect(isServerFrame(parseFrame(text)!)).toBe(false)
  })
})

describe('discovery payload', () => {
  it('builds a loopback bridge URL for the host port', () => {
    expect(bridgeConfigPayload(45678)).toEqual({
      wsUrl: 'ws://127.0.0.1:45678/zotero/bridge',
      beacon: false,
    })
    expect(bridgeConfigPayload(45678, { pid: 42, startedAt: '2026-11-30T08:00:00.000Z' }, true)).toEqual({
      wsUrl: 'ws://127.0.0.1:45678/zotero/bridge',
      beacon: true,
      pid: 42,
      startedAt: '2026-11-30T08:00:00.000Z',
    })
  })

  it('parses a well-formed discovery answer', () => {
    const text = JSON.stringify({ wsUrl: 'ws://127.0.0.1:45678/zotero/bridge', beacon: true, pid: 7, startedAt: '2026-11-30T08:00:00.000Z' })
    expect(parseBridgeConfigPayload(text)).toEqual({
      wsUrl: 'ws://127.0.0.1:45678/zotero/bridge',
      beacon: true,
      pid: 7,
      startedAt: '2026-11-30T08:00:00.000Z',
    })
    // Missing optional metadata is omitted, and beacon defaults to false.
    expect(parseBridgeConfigPayload(JSON.stringify({ wsUrl: 'ws://127.0.0.1:1/zotero/bridge' })))
      .toEqual({ wsUrl: 'ws://127.0.0.1:1/zotero/bridge', beacon: false })
  })

  it('rejects unusable discovery answers', () => {
    expect(parseBridgeConfigPayload('not json')).toBeUndefined()
    expect(parseBridgeConfigPayload(JSON.stringify({ wsUrl: 'http://127.0.0.1:1/zotero/bridge' }))).toBeUndefined()
    expect(parseBridgeConfigPayload(JSON.stringify({ wsUrl: 'ws://example.com:1/zotero/bridge' }))).toBeUndefined()
    expect(parseBridgeConfigPayload(JSON.stringify({ wsUrl: 'ws://127.0.0.1:1/ext/bridge' }))).toBeUndefined()
    expect(parseBridgeConfigPayload(JSON.stringify({}))).toBeUndefined()
    expect(parseBridgeConfigPayload(JSON.stringify(null))).toBeUndefined()
  })

  it('accepts only loopback ws URLs on the Zotero bridge path', () => {
    expect(isLoopbackBridgeUrl('ws://127.0.0.1:1/zotero/bridge')).toBe(true)
    expect(isLoopbackBridgeUrl('ws://localhost:1/zotero/bridge')).toBe(true)
    expect(isLoopbackBridgeUrl('ws://[::1]:1/zotero/bridge')).toBe(true)
    expect(isLoopbackBridgeUrl('ws://example.com:1/zotero/bridge')).toBe(false)
    expect(isLoopbackBridgeUrl('http://127.0.0.1:1/zotero/bridge')).toBe(false)
    expect(isLoopbackBridgeUrl('ws://127.0.0.1:1/ext/bridge')).toBe(false)
    expect(isLoopbackBridgeUrl('nonsense')).toBe(false)
  })
})
