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
  PANEL_RPC_METHODS,
  PING_INTERVAL_MS,
  bridgeConfigPayload,
  isLoopbackBridgeUrl,
  isPanelRpcMethod,
  isRespondResult,
  isServerFrame,
  parseBridgeConfigPayload,
  parseFrame,
} from './protocol.ts'
import type { PanelRpcMethod } from './protocol.ts'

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

/** A v1 panel RPC method, used as a type-level check of the exported alias. */
const PANEL_METHOD: PanelRpcMethod = 'session.list'

describe('parseFrame: panel rpc frame', () => {
  it('parses a rpc call carrying an object payload', () => {
    expect(parseFrame(JSON.stringify({ t: 'rpc', id: 'r1', method: 'session.list', payload: {} })))
      .toEqual({ t: 'rpc', id: 'r1', method: 'session.list', payload: {} })
    expect(parseFrame(JSON.stringify({ t: 'rpc', id: 'r2', method: 'session.prompt', payload: { sessionId: 's1', prompt: 'hi' } })))
      .toEqual({ t: 'rpc', id: 'r2', method: 'session.prompt', payload: { sessionId: 's1', prompt: 'hi' } })
  })

  it('accepts any JSON value as the rpc payload, including null and scalars', () => {
    expect(parseFrame(JSON.stringify({ t: 'rpc', id: 'r3', method: 'context.share', payload: null })))
      .toEqual({ t: 'rpc', id: 'r3', method: 'context.share', payload: null })
    expect(parseFrame(JSON.stringify({ t: 'rpc', id: 'r4', method: 'session.cancel', payload: 'sess-1' })))
      .toEqual({ t: 'rpc', id: 'r4', method: 'session.cancel', payload: 'sess-1' })
    expect(parseFrame(JSON.stringify({ t: 'rpc', id: 'r5', method: 'web.advertisedUrl', payload: [1, 'a'] })))
      .toEqual({ t: 'rpc', id: 'r5', method: 'web.advertisedUrl', payload: [1, 'a'] })
  })

  it('rejects rpc frames with a missing or mistyped id, method, or payload key', () => {
    expect(parseFrame('{"t":"rpc","method":"session.list","payload":{}}')).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'rpc', id: 1, method: 'session.list', payload: {} }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'rpc', id: 'r1', payload: {} }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'rpc', id: 'r1', method: 1, payload: {} }))).toBeUndefined()
    // The payload KEY must exist even though its value may be anything.
    expect(parseFrame(JSON.stringify({ t: 'rpc', id: 'r1', method: 'session.list' }))).toBeUndefined()
  })
})

describe('parseFrame: panel respond frame', () => {
  it('parses a successful respond with and without a value', () => {
    expect(parseFrame(JSON.stringify({ t: 'respond', id: 'p1', rpcId: 'e1', result: { ok: true } })))
      .toEqual({ t: 'respond', id: 'p1', rpcId: 'e1', result: { ok: true } })
    expect(parseFrame(JSON.stringify({ t: 'respond', id: 'p2', rpcId: 'e1', result: { ok: true, value: 'approved' } })))
      .toEqual({ t: 'respond', id: 'p2', rpcId: 'e1', result: { ok: true, value: 'approved' } })
    expect(parseFrame(JSON.stringify({ t: 'respond', id: 'p3', rpcId: 'e1', result: { ok: true, value: null } })))
      .toEqual({ t: 'respond', id: 'p3', rpcId: 'e1', result: { ok: true, value: null } })
  })

  it('parses a rejected respond carrying structured error details', () => {
    expect(parseFrame(JSON.stringify({ t: 'respond', id: 'p4', rpcId: 'e1', result: { ok: false, error: { code: 'rejected', message: 'user declined', details: {} } } })))
      .toEqual({ t: 'respond', id: 'p4', rpcId: 'e1', result: { ok: false, error: { code: 'rejected', message: 'user declined', details: {} } } })
    expect(parseFrame(JSON.stringify({ t: 'respond', id: 'p5', rpcId: 'e1', result: { ok: false, error: { code: 'timeout', message: 'late', details: { waitedMs: 30000 } } } })))
      .toEqual({ t: 'respond', id: 'p5', rpcId: 'e1', result: { ok: false, error: { code: 'timeout', message: 'late', details: { waitedMs: 30000 } } } })
  })

  it('rejects respond frames with missing ids or a non-boolean ok', () => {
    expect(parseFrame('{"t":"respond","rpcId":"e1","result":{"ok":true}}')).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond', id: 1, rpcId: 'e1', result: { ok: true } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond', id: 'p1', result: { ok: true } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond', id: 'p1', rpcId: 2, result: { ok: true } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond', id: 'p1', rpcId: 'e1' }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond', id: 'p1', rpcId: 'e1', result: { ok: 'yes' } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond', id: 'p1', rpcId: 'e1', result: { ok: 1 } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond', id: 'p1', rpcId: 'e1', result: { ok: null } }))).toBeUndefined()
  })

  it('rejects a rejected respond whose error omits or mistypes details', () => {
    const base = { t: 'respond', id: 'p1', rpcId: 'e1' }
    // details is mandatory: the parser must NOT default a missing object to {}.
    expect(parseFrame(JSON.stringify({ ...base, result: { ok: false, error: { code: 'rejected', message: 'no' } } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ ...base, result: { ok: false, error: { code: 'rejected', message: 'no', details: null } } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ ...base, result: { ok: false, error: { code: 'rejected', message: 'no', details: [] } } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ ...base, result: { ok: false, error: { code: 'rejected', message: 'no', details: 'none' } } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ ...base, result: { ok: false, error: { code: 1, message: 'no', details: {} } } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ ...base, result: { ok: false, error: { code: 'rejected', message: 1, details: {} } } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ ...base, result: { ok: false, error: null } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ ...base, result: { ok: false, error: 'no' } }))).toBeUndefined()
  })
})

describe('parseFrame: rpc.result and respond.result frames', () => {
  it('parses rpc.result success and failure forms', () => {
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r1', ok: true, result: { sessions: [] } })))
      .toEqual({ t: 'rpc.result', id: 'r1', ok: true, result: { sessions: [] } })
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r2', ok: true, result: null })))
      .toEqual({ t: 'rpc.result', id: 'r2', ok: true, result: null })
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r3', ok: false, error: { code: 'not-found', message: 'unknown method' } })))
      .toEqual({ t: 'rpc.result', id: 'r3', ok: false, error: { code: 'not-found', message: 'unknown method' } })
  })

  it('parses respond.result success and failure forms', () => {
    expect(parseFrame(JSON.stringify({ t: 'respond.result', id: 'p1', ok: true, result: 'queued' })))
      .toEqual({ t: 'respond.result', id: 'p1', ok: true, result: 'queued' })
    expect(parseFrame(JSON.stringify({ t: 'respond.result', id: 'p2', ok: false, error: { code: 'late', message: 'approval already settled' } })))
      .toEqual({ t: 'respond.result', id: 'p2', ok: false, error: { code: 'late', message: 'approval already settled' } })
    // An empty message is still a string and therefore valid.
    expect(parseFrame(JSON.stringify({ t: 'respond.result', id: 'p3', ok: false, error: { code: 'x', message: '' } }))).toBeDefined()
  })

  it('rejects rpc.result frames with a missing id, bad ok, missing result, or bad error', () => {
    expect(parseFrame('{"t":"rpc.result","ok":true,"result":{}}')).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 1, ok: true, result: {} }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r1', result: {} }))).toBeUndefined() // ok absent
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r1', ok: 'true', result: {} }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r1', ok: 1, result: {} }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r1', ok: null, result: {} }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r1', ok: true }))).toBeUndefined()
    // ok:true with only an error and no result key is still malformed.
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r1', ok: true, error: { code: 'x', message: 'm' } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r1', ok: false }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r1', ok: false, error: { code: 1, message: 'm' } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r1', ok: false, error: { code: 'x', message: 1 } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r1', ok: false, error: [] }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'rpc.result', id: 'r1', ok: false, error: null }))).toBeUndefined()
  })

  it('rejects respond.result frames with a missing id, bad ok, missing result, or bad error', () => {
    expect(parseFrame('{"t":"respond.result","ok":true,"result":{}}')).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond.result', id: 1, ok: true, result: {} }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond.result', id: 'p1', ok: 'yes', result: {} }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond.result', id: 'p1', ok: true }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond.result', id: 'p1', ok: false }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond.result', id: 'p1', ok: false, error: { code: 'x' } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond.result', id: 'p1', ok: false, error: {} }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'respond.result', id: 'p1', ok: false, error: 'no' }))).toBeUndefined()
  })
})

describe('parseFrame: event frame', () => {
  it('parses a server-push event frame', () => {
    expect(parseFrame(JSON.stringify({ t: 'event', frame: { rpcId: 'e1', method: 'session.prompt', payload: { delta: 'hello' } } })))
      .toEqual({ t: 'event', frame: { rpcId: 'e1', method: 'session.prompt', payload: { delta: 'hello' } } })
    // The payload key is mandatory, but its value may be any JSON value.
    expect(parseFrame(JSON.stringify({ t: 'event', frame: { rpcId: 'e2', method: 'approval.requested', payload: null } })))
      .toEqual({ t: 'event', frame: { rpcId: 'e2', method: 'approval.requested', payload: null } })
  })

  it('rejects event frames with a missing or mistyped body', () => {
    expect(parseFrame('{"t":"event"}')).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'event', frame: null }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'event', frame: [] }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'event', frame: 'x' }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'event', frame: { method: 'session.prompt', payload: {} } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'event', frame: { rpcId: 1, method: 'session.prompt', payload: {} } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'event', frame: { rpcId: 'e1', payload: {} } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'event', frame: { rpcId: 'e1', method: 1, payload: {} } }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ t: 'event', frame: { rpcId: 'e1', method: 'session.prompt' } }))).toBeUndefined()
  })
})

describe('isServerFrame vocabulary matrix', () => {
  // Every ServerFrame union member: 5 original shapes plus rpc.result
  // (ok true/false), respond.result (ok true/false), and event.
  const serverShapes: string[] = [
    JSON.stringify({ t: 'hello.ok', caps: CAPS }),
    JSON.stringify({ t: 'tool.call', id: '1', name: 'x', args: {}, expiresAt: 1 }),
    JSON.stringify({ t: 'tool.cancel', id: '1' }),
    JSON.stringify({ t: 'ping' }),
    JSON.stringify({ t: 'error', code: 'x', message: 'm' }),
    JSON.stringify({ t: 'rpc.result', id: 'r1', ok: true, result: {} }),
    JSON.stringify({ t: 'rpc.result', id: 'r2', ok: false, error: { code: 'not-found', message: 'm' } }),
    JSON.stringify({ t: 'respond.result', id: 'p1', ok: true, result: null }),
    JSON.stringify({ t: 'respond.result', id: 'p2', ok: false, error: { code: 'late', message: 'm' } }),
    JSON.stringify({ t: 'event', frame: { rpcId: 'e1', method: 'session.prompt', payload: {} } }),
  ]

  // Every ClientFrame union member: hello, tool.result (ok true/false),
  // pong, rpc, and respond.
  const clientShapes: string[] = [
    '{"t":"hello","token":"x"}',
    '{"t":"tool.result","id":"1","ok":true,"result":{}}',
    JSON.stringify({ t: 'tool.result', id: '1', ok: false, error: { code: 'internal', message: 'm' } }),
    JSON.stringify({ t: 'pong' }),
    JSON.stringify({ t: 'rpc', id: 'r1', method: 'session.list', payload: {} }),
    JSON.stringify({ t: 'respond', id: 'p1', rpcId: 'e1', result: { ok: true } }),
  ]

  it('marks every server-frame union member true', () => {
    expect(serverShapes).toHaveLength(10)
    for (const text of serverShapes) {
      const frame = parseFrame(text)
      expect(frame, text).toBeDefined()
      expect(isServerFrame(frame!), text).toBe(true)
    }
  })

  it('marks every client-frame union member false, including rpc and respond', () => {
    expect(clientShapes).toHaveLength(6)
    for (const text of clientShapes) {
      const frame = parseFrame(text)
      expect(frame, text).toBeDefined()
      expect(isServerFrame(frame!), text).toBe(false)
    }
  })
})

describe('isRespondResult', () => {
  it('accepts ok:true with an optional value of any type', () => {
    expect(isRespondResult({ ok: true })).toBe(true)
    expect(isRespondResult({ ok: true, value: undefined })).toBe(true)
    expect(isRespondResult({ ok: true, value: null })).toBe(true)
    expect(isRespondResult({ ok: true, value: { a: 1 } })).toBe(true)
  })

  it('accepts ok:false only when code, message, and details are all present', () => {
    expect(isRespondResult({ ok: false, error: { code: 'rejected', message: 'no', details: {} } })).toBe(true)
    expect(isRespondResult({ ok: false, error: { code: 'rejected', message: 'no', details: { reason: 1 } } })).toBe(true)
  })

  it('rejects non-objects, a non-boolean ok, and incomplete errors', () => {
    expect(isRespondResult(undefined)).toBe(false)
    expect(isRespondResult(null)).toBe(false)
    expect(isRespondResult([])).toBe(false)
    expect(isRespondResult('ok')).toBe(false)
    expect(isRespondResult({})).toBe(false)
    expect(isRespondResult({ ok: 'yes' })).toBe(false)
    expect(isRespondResult({ ok: 1 })).toBe(false)
    expect(isRespondResult({ ok: false })).toBe(false)
    // details is never defaulted to {} by the guard.
    expect(isRespondResult({ ok: false, error: { code: 'x', message: 'm' } })).toBe(false)
    expect(isRespondResult({ ok: false, error: { code: 'x', message: 'm', details: null } })).toBe(false)
    expect(isRespondResult({ ok: false, error: { code: 'x', message: 'm', details: [] } })).toBe(false)
    expect(isRespondResult({ ok: false, error: { code: 'x', message: 'm', details: 'none' } })).toBe(false)
    expect(isRespondResult({ ok: false, error: { code: 1, message: 'm', details: {} } })).toBe(false)
    expect(isRespondResult({ ok: false, error: { code: 'x', message: 1, details: {} } })).toBe(false)
    expect(isRespondResult({ ok: false, error: null })).toBe(false)
    expect(isRespondResult({ ok: false, error: [] })).toBe(false)
  })
})

describe('PANEL_RPC_METHODS', () => {
  it('lists the fourteen panel RPC methods in order with no duplicates', () => {
    expect(PANEL_RPC_METHODS).toEqual([
      'session.list',
      'session.create',
      'session.prompt',
      'session.cancel',
      'session.history',
      'session.modelCatalog',
      'session.selectModel',
      'session.projections',
      'context.share',
      'permissionPresets.catalog',
      'commands.execute',
      'workspace.archiveSession',
      'settings.describe',
      'fileUploads.upload',
    ])
    expect(PANEL_RPC_METHODS).toHaveLength(PANEL_RPC_METHODS.length)
    expect(PANEL_RPC_METHODS.length).toBe(14)
    expect(new Set<string>(PANEL_RPC_METHODS).size).toBe(PANEL_RPC_METHODS.length)
  })

  it('accepts exactly the whitelisted method names', () => {
    for (const method of [
      'session.list', 'session.create', 'session.prompt', 'session.cancel',
      'session.history', 'session.modelCatalog',
      'session.selectModel', 'session.projections', 'context.share',
      'permissionPresets.catalog', 'commands.execute',
      'workspace.archiveSession',
      'settings.describe', 'fileUploads.upload',
    ] as const) {
      expect(isPanelRpcMethod(method)).toBe(true)
    }
    expect(isPanelRpcMethod(PANEL_METHOD)).toBe(true)
    expect(isPanelRpcMethod('session.delete')).toBe(false)
    expect(isPanelRpcMethod('')).toBe(false)
    expect(isPanelRpcMethod('rpc')).toBe(false)
    expect(isPanelRpcMethod('Session.list')).toBe(false)
  })
})
