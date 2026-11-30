/**
 * Contract tests for {@link BridgeServer}: hello-first token authentication,
 * origin gating (DNS-rebinding defense), the single-active-slot rule, tool
 * dispatch/cancellation, and ping/pong liveness.
 *
 * Every case drives a real `ws` client through an ephemeral HTTP server whose
 * `upgrade` listener is the same wiring the Cordis plugin will mount in
 * Task 7. Small timing overrides keep the whole suite sub-second.
 *
 * @module
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  BRIDGE_PATH,
  isServerFrame,
  parseFrame,
  type BridgeCaps,
  type ClientFrame,
  type ServerFrame,
  type ToolErrorCode,
} from './protocol.ts'
import { BridgeServer, BridgeToolError, isLoopbackOrigin, messageToText } from './server.ts'

/** The configured bearer token every hello must present. */
const TOKEN = 'deadbeefdeadbeefdeadbeefdeadbeef'

/** Capabilities the SERVER echoes in `hello.ok`. */
const SERVER_CAPS: BridgeCaps = { zoteroVersion: '10.0.8', readOnly: false, supportsReaderText: true }

/**
 * Capabilities the extension advertises. Deliberately differs from
 * {@link SERVER_CAPS} so the tests can prove `hello.ok` echoes the server's
 * caps instead of parroting the client's.
 */
const CLIENT_CAPS: BridgeCaps = { zoteroVersion: '10.0.7', readOnly: false, supportsReaderText: true }

/** The write tools Task 6 registers; a read-only client may not call these. */
const WRITE_TOOLS: ReadonlySet<string> = new Set([
  'zotero_create_item',
  'zotero_update_item',
  'zotero_add_tag',
  'zotero_create_note',
  'zotero_append_note',
])

interface Harness {
  bridge: BridgeServer
  server: Server
  /** TCP port the ephemeral HTTP server bound. */
  port: number
  /** WebSocket URL of {@link BRIDGE_PATH} on that port. */
  url: string
}

/**
 * Build a bridge + ephemeral HTTP server pair, wired exactly as the plugin
 * will wire it: every `upgrade` request is handed to `bridge.handleUpgrade`.
 * @param overrides - constructor deps to replace (e.g. timing, caps, sets).
 * @returns the harness; the caller must register it in `harnesses` for cleanup.
 */
async function startBridge(
  overrides: Partial<ConstructorParameters<typeof BridgeServer>[0]> = {},
): Promise<Harness> {
  const bridge = new BridgeServer({
    token: TOKEN,
    toolTimeoutMs: 1_000,
    caps: SERVER_CAPS,
    // Small defaults so an accidental un-awaited hello cannot stall a test.
    helloTimeoutMs: 300,
    pingIntervalMs: 150,
    ...overrides,
  })
  const server = createServer()
  server.on('upgrade', (req, socket, head) => { bridge.handleUpgrade(req, socket, head) })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as AddressInfo).port
  return { bridge, server, port, url: `ws://127.0.0.1:${String(port)}${BRIDGE_PATH}` }
}

interface Client {
  ws: WebSocket
  /** Server frames received so far; the same array instance grows after resolve. */
  frames: ServerFrame[]
  /** Resolves on `close`, or on a pre-open `error` when no `close` follows. */
  done: Promise<void>
  /** Whether the WebSocket handshake completed. */
  opened: boolean
  /** Errors the client socket emitted (handshake failures, resets). */
  errors: Error[]
}

interface ConnectOptions {
  /** Value for the Origin request header; omitted by default. */
  origin?: string
  /** Answer every server `ping` with a `pong`. */
  pongOnPing?: boolean
}

/**
 * Open a client socket. The outer promise resolves as soon as the handshake
 * succeeds OR fails, so hostile-upgrade cases (foreign origin) can be
 * asserted without a hanging test; `done` later reports the socket's death.
 * @param url - bridge WebSocket URL.
 * @param options - Origin header and auto-pong behavior.
 * @returns the client handle with its frame log.
 */
function connect(url: string, options: ConnectOptions = {}): Promise<Client> {
  return new Promise<Client>((resolve) => {
    const ws = new WebSocket(url, options.origin === undefined ? undefined : { headers: { origin: options.origin } })
    const frames: ServerFrame[] = []
    const errors: Error[] = []
    let opened = false
    let resolveOpen!: () => void
    const openGate = new Promise<void>((r) => { resolveOpen = r })
    let resolveDone!: () => void
    const done = new Promise<void>((r) => { resolveDone = r })

    ws.on('message', (data) => {
      const frame = parseFrame(messageToText(data))
      if (frame === undefined || !isServerFrame(frame)) return
      frames.push(frame)
      // The server only pings after a successful hello, so an auto-pong here
      // can never be mistaken for a premature pre-auth frame.
      if (options.pongOnPing === true && frame.t === 'ping' && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ t: 'pong' } satisfies ClientFrame))
      }
    })
    ws.on('error', (error) => {
      errors.push(error)
      if (!opened) resolveOpen()
      resolveDone()
    })
    ws.on('close', () => {
      if (!opened) resolveOpen()
      resolveDone()
    })
    ws.on('open', () => {
      opened = true
      resolveOpen()
    })

    void openGate.then(() => {
      resolve({ ws, frames, done, opened, errors })
    })
  })
}

/** Send one client frame as JSON text. */
function send(ws: WebSocket, frame: ClientFrame): void {
  ws.send(JSON.stringify(frame))
}

/** Close a socket that is still open; no-op for already-dead sockets. */
function closeQuietly(ws: WebSocket): void {
  if (ws.readyState === WebSocket.OPEN) ws.close()
}

/** Poll until the predicate is true, or fail after `timeoutMs`. */
async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms`)
    await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
  }
}

const delay = (ms: number): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, ms) })

/** Present a valid hello and wait for the server's `hello.ok`. */
async function authenticate(client: Client, caps: BridgeCaps = CLIENT_CAPS, token: string = TOKEN): Promise<void> {
  send(client.ws, { t: 'hello', token, caps })
  await waitFor(() => client.frames.some((frame) => frame.t === 'hello.ok'))
}

/**
 * Assert that `fn` throws a {@link BridgeToolError} with `code`; returns it.
 * @param fn - call under test (requestTool may throw synchronously).
 * @param code - expected error code.
 * @returns the thrown error, so tests can also assert its message.
 */
function expectSyncThrow(fn: () => unknown, code: ToolErrorCode): BridgeToolError {
  try {
    fn()
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(BridgeToolError)
    const bridgeError = error as BridgeToolError
    expect(bridgeError.code).toBe(code)
    return bridgeError
  }
  throw new Error(`expected BridgeToolError(${code}) but nothing was thrown`)
}

const toolCalls = (frames: ServerFrame[]): Extract<ServerFrame, { t: 'tool.call' }>[] =>
  frames.filter((frame): frame is Extract<ServerFrame, { t: 'tool.call' }> => frame.t === 'tool.call')

const errorFrames = (frames: ServerFrame[]): Extract<ServerFrame, { t: 'error' }>[] =>
  frames.filter((frame): frame is Extract<ServerFrame, { t: 'error' }> => frame.t === 'error')

const cancelFrames = (frames: ServerFrame[]): Extract<ServerFrame, { t: 'tool.cancel' }>[] =>
  frames.filter((frame): frame is Extract<ServerFrame, { t: 'tool.cancel' }> => frame.t === 'tool.cancel')

/** The first tool.call frame, or throw — the assertion sites read better. */
function firstToolCall(frames: ServerFrame[]): Extract<ServerFrame, { t: 'tool.call' }> {
  const call = toolCalls(frames)[0]
  if (call === undefined) throw new Error('expected a tool.call frame')
  return call
}

const harnesses: Harness[] = []
const openedClients: Client[] = []

afterEach(async () => {
  // Tear down from the outside in: kill live client sockets first so the
  // HTTP server's `close` callback is not blocked by an upgraded socket.
  for (const client of openedClients.splice(0)) {
    if (client.ws.readyState === WebSocket.OPEN || client.ws.readyState === WebSocket.CONNECTING) {
      client.ws.terminate()
    }
  }
  for (const harness of harnesses.splice(0)) {
    await harness.bridge.close()
    await new Promise<void>((resolve) => { harness.server.close(() => { resolve() }) })
  }
})

describe('messageToText', () => {
  it('decodes every ws message delivery shape', () => {
    expect(messageToText([Buffer.from('a'), Buffer.from('b')])).toBe('ab')
    expect(messageToText(Buffer.from('hi'))).toBe('hi')
    expect(messageToText(new TextEncoder().encode('x').buffer)).toBe('x')
  })
})

describe('isLoopbackOrigin', () => {
  it('allows no Origin (the Zotero bootstrap extension sends none) and loopback hosts', () => {
    expect(isLoopbackOrigin(undefined)).toBe(true)
    expect(isLoopbackOrigin('http://127.0.0.1:1234')).toBe(true)
    expect(isLoopbackOrigin('http://localhost:1234')).toBe(true)
    expect(isLoopbackOrigin('http://[::1]:1234')).toBe(true)
    expect(isLoopbackOrigin('https://127.0.0.1')).toBe(true)
  })

  it('rejects foreign hosts and malformed origins', () => {
    expect(isLoopbackOrigin('https://evil.example')).toBe(false)
    expect(isLoopbackOrigin('http://localhost.evil.example:1234')).toBe(false)
    expect(isLoopbackOrigin('null')).toBe(false)
    expect(isLoopbackOrigin('file://')).toBe(false)
    expect(isLoopbackOrigin('')).toBe(false)
  })

  it('accepts the opaque origin Zotero 10 reports only from a loopback Host', () => {
    // Without a Host header there is nothing to scope the opaque origin to.
    expect(isLoopbackOrigin('null')).toBe(false)
    expect(isLoopbackOrigin('null', '127.0.0.1:59025')).toBe(true)
    expect(isLoopbackOrigin('null', 'localhost:59025')).toBe(true)
    expect(isLoopbackOrigin('null', '[::1]:59025')).toBe(true)
    expect(isLoopbackOrigin('null', 'evil.example:59025')).toBe(false)
    expect(isLoopbackOrigin('null', 'localhost.evil.example:59025')).toBe(false)
    expect(isLoopbackOrigin('null', '127.0.0.1.evil.example:59025')).toBe(false)
  })

  it('accepts privileged Gecko origins a web page cannot forge', () => {
    expect(isLoopbackOrigin('chrome://zotero/content/zotero.xhtml')).toBe(true)
    expect(isLoopbackOrigin('resource://zotero/')).toBe(true)
    expect(isLoopbackOrigin('jar:file:///C:/Zotero/omni.ja!/')).toBe(true)
    // file: is reachable by local web content and stays rejected.
    expect(isLoopbackOrigin('file://')).toBe(false)
  })
})

describe('BridgeServer authentication', () => {
  it('closes a socket that never presents hello, answering auth-failed first', async () => {
    const harness = await startBridge({ helloTimeoutMs: 100 })
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)

    const closedInTime = await Promise.race([
      client.done.then(() => true),
      delay(1_000).then(() => false),
    ])
    expect(closedInTime).toBe(true)
    expect(client.ws.readyState).toBe(WebSocket.CLOSED)
    expect(client.frames).toContainEqual(expect.objectContaining({ t: 'error', code: 'auth-failed' }))
    expect(harness.bridge.clientCaps()).toBeUndefined()
  })

  it('rejects a wrong token with an auth-failed frame, then closes', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)

    send(client.ws, { t: 'hello', token: `${TOKEN.slice(0, -2)}00`, caps: CLIENT_CAPS })
    await waitFor(() => client.ws.readyState === WebSocket.CLOSED, 1_000)
    expect(client.frames).toContainEqual(expect.objectContaining({ t: 'error', code: 'auth-failed' }))
    expect(harness.bridge.clientCaps()).toBeUndefined()
  })

  it('echoes the SERVER caps in hello.ok and records the client caps', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)

    await authenticate(client, CLIENT_CAPS)
    expect(client.frames).toContainEqual({ t: 'hello.ok', caps: SERVER_CAPS })
    // The server must NOT parrot the client's (deliberately different) caps.
    expect(client.frames).not.toContainEqual({ t: 'hello.ok', caps: CLIENT_CAPS })
    expect(harness.bridge.clientCaps()).toEqual(CLIENT_CAPS)
    expect(harness.bridge.readerTextSupported()).toBe(true)
    closeQuietly(client.ws)
  })

  it('accepts an upgrade whose Origin is a loopback address', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const client = await connect(harness.url, { origin: `http://127.0.0.1:${String(harness.port)}` })
    openedClients.push(client)

    expect(client.opened).toBe(true)
    await authenticate(client)
    closeQuietly(client.ws)
  })

  it('accepts Origin: null from a loopback Host (the Zotero 10 bootstrap WebSocket)', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    // The ws client derives Host from the loopback URL, which is exactly what
    // the bootstrap extension sends when it connects to the discovered wsUrl.
    const client = await connect(harness.url, { origin: 'null' })
    openedClients.push(client)

    expect(client.opened).toBe(true)
    await authenticate(client)
    expect(harness.bridge.hasConnection()).toBe(true)
    closeQuietly(client.ws)
  })

  it('destroys a foreign-origin upgrade while an origin-less socket is accepted', async () => {
    const harness = await startBridge()
    harnesses.push(harness)

    const evil = await connect(harness.url, { origin: 'https://evil.example' })
    openedClients.push(evil)
    expect(evil.opened).toBe(false)
    await waitFor(() => evil.ws.readyState === WebSocket.CLOSED, 1_000)
    expect(evil.frames.some((frame) => frame.t === 'hello.ok')).toBe(false)
    expect(harness.bridge.hasConnection()).toBe(false)

    // The Zotero bootstrap extension sends no Origin header; absence must pass.
    const plain = await connect(harness.url)
    openedClients.push(plain)
    expect(plain.opened).toBe(true)
    await authenticate(plain)
    expect(harness.bridge.hasConnection()).toBe(true)
    closeQuietly(plain.ws)
  })

  it('replaces the active connection on a new hello and settles the old pending tool', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const first = await connect(harness.url)
    openedClients.push(first)
    await authenticate(first)

    const pending = harness.bridge.requestTool('zotero_get_selected', {}, new AbortController().signal)
    // Attach the assertion eagerly: the replacement below settles it before
    // the final await.
    const pendingAssertion = expect(pending).rejects.toMatchObject({ code: 'bridge-closed' })
    await waitFor(() => toolCalls(first.frames).length === 1)

    const second = await connect(harness.url)
    openedClients.push(second)
    await authenticate(second)

    await waitFor(() => first.ws.readyState === WebSocket.CLOSED, 1_000)
    await pendingAssertion
    expect(harness.bridge.clientCaps()).toEqual(CLIENT_CAPS)

    // The replacement owns the slot: a fresh call now reaches the new socket.
    const followUp = harness.bridge.requestTool('zotero_get_selected', {}, new AbortController().signal)
    await waitFor(() => toolCalls(second.frames).length === 1)
    const secondCall = firstToolCall(second.frames)
    send(second.ws, { t: 'tool.result', id: secondCall.id, ok: true, result: { text: 'from second' } })
    await expect(followUp).resolves.toEqual({ text: 'from second' })
    expect(toolCalls(first.frames).length).toBe(1)

    closeQuietly(first.ws)
    closeQuietly(second.ws)
  })

  it('settles pending tools when the active socket drops', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)
    await authenticate(client)

    const pending = harness.bridge.requestTool('zotero_get_selected', {}, new AbortController().signal)
    const assertion = expect(pending).rejects.toMatchObject({ code: 'bridge-closed' })
    await waitFor(() => toolCalls(client.frames).length === 1)

    client.ws.terminate()
    await assertion
    await waitFor(() => harness.bridge.hasConnection() === false, 1_000)
    expect(harness.bridge.clientCaps()).toBeUndefined()
  })
})

describe('BridgeServer requestTool', () => {
  it('throws zotero-not-running with the documented message when no client is connected', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    expect(harness.bridge.clientCaps()).toBeUndefined()
    expect(harness.bridge.readerTextSupported()).toBe(false)

    const error = expectSyncThrow(
      () => harness.bridge.requestTool('zotero_get_selected', {}, new AbortController().signal),
      'zotero-not-running',
    )
    expect(error.message).toBe('no Zotero is connected to the bridge')
  })

  it('round-trips a tool call with a UUID id and future expiresAt', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)
    await authenticate(client)

    const controller = new AbortController()
    const pending = harness.bridge.requestTool('zotero_get_selected', {}, controller.signal)
    await waitFor(() => toolCalls(client.frames).length === 1)
    const call = firstToolCall(client.frames)
    expect(call.name).toBe('zotero_get_selected')
    expect(call.args).toEqual({})
    expect(call.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    expect(call.expiresAt).toBeGreaterThan(Date.now())
    expect(call.sessionId).toBeUndefined()

    send(client.ws, { t: 'tool.result', id: call.id, ok: true, result: { text: 'Title' } })
    await expect(pending).resolves.toEqual({ text: 'Title' })
    closeQuietly(client.ws)
  })

  it('propagates a client-reported failure as a BridgeToolError', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)
    await authenticate(client)

    const pending = harness.bridge.requestTool('zotero_update_item', { key: 'ABCD2345' }, new AbortController().signal)
    await waitFor(() => toolCalls(client.frames).length === 1)
    const call = firstToolCall(client.frames)
    send(client.ws, {
      t: 'tool.result',
      id: call.id,
      ok: false,
      error: { code: 'action-failed', message: 'boom' },
    })

    await expect(pending).rejects.toBeInstanceOf(BridgeToolError)
    await expect(pending).rejects.toMatchObject({ code: 'action-failed', message: 'boom' })
    closeQuietly(client.ws)
  })

  it('times out a tool call the client never answers and withdraws it with tool.cancel', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)
    await authenticate(client)

    const pending = harness.bridge.requestTool('zotero_get_selected', {}, new AbortController().signal, 80)
    await waitFor(() => toolCalls(client.frames).length === 1, 1_000)
    const call = firstToolCall(client.frames)

    await expect(pending).rejects.toMatchObject({ code: 'timeout' })
    await waitFor(() => cancelFrames(client.frames).length === 1, 1_000)
    expect(cancelFrames(client.frames)).toContainEqual({ t: 'tool.cancel', id: call.id })
    closeQuietly(client.ws)
  })

  it('sends tool.cancel and settles bridge-closed when the caller aborts', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)
    await authenticate(client)

    const controller = new AbortController()
    const pending = harness.bridge.requestTool('zotero_get_selected', {}, controller.signal)
    await waitFor(() => toolCalls(client.frames).length === 1)
    const call = firstToolCall(client.frames)

    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'bridge-closed' })
    await waitFor(() => cancelFrames(client.frames).length === 1, 1_000)
    expect(cancelFrames(client.frames)).toContainEqual({ t: 'tool.cancel', id: call.id })
    closeQuietly(client.ws)
  })

  it('does not dispatch when the signal is already aborted', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)
    await authenticate(client)

    const controller = new AbortController()
    controller.abort()
    expectSyncThrow(
      () => harness.bridge.requestTool('zotero_get_selected', {}, controller.signal),
      'bridge-closed',
    )
    await delay(80)
    // No tool.call ever reached the extension, and the socket stays healthy.
    expect(toolCalls(client.frames)).toEqual([])
    expect(client.ws.readyState).toBe(WebSocket.OPEN)
    closeQuietly(client.ws)
  })

  it('rejects mutating tools with bad-args for a read-only client but still dispatches reads', async () => {
    const harness = await startBridge({ readOnlyToolNames: WRITE_TOOLS })
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)
    await authenticate(client, { ...CLIENT_CAPS, readOnly: true })

    const error = expectSyncThrow(
      () => harness.bridge.requestTool('zotero_create_item', { itemType: 'book' }, new AbortController().signal),
      'bad-args',
    )
    expect(error.message).toContain('zotero_create_item')
    await delay(50)
    expect(toolCalls(client.frames)).toEqual([])

    const pending = harness.bridge.requestTool('zotero_get_selected', {}, new AbortController().signal)
    await waitFor(() => toolCalls(client.frames).length === 1)
    send(client.ws, { t: 'tool.result', id: firstToolCall(client.frames).id, ok: true, result: { text: 'ok' } })
    await expect(pending).resolves.toEqual({ text: 'ok' })
    closeQuietly(client.ws)
  })

  it('forwards the owning session id on tool.call', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)
    await authenticate(client)

    const pending = harness.bridge.requestTool(
      'zotero_get_selected',
      {},
      new AbortController().signal,
      1_000,
      'session-zotero',
    )
    await waitFor(() => toolCalls(client.frames).length === 1)
    const call = firstToolCall(client.frames)
    expect(call.sessionId).toBe('session-zotero')

    send(client.ws, { t: 'tool.result', id: call.id, ok: true, result: { text: 'done' } })
    await expect(pending).resolves.toEqual({ text: 'done' })
    closeQuietly(client.ws)
  })
})

describe('BridgeServer liveness and teardown', () => {
  it('keeps a client connected when it answers every ping with pong', async () => {
    const harness = await startBridge({ pingIntervalMs: 100 })
    harnesses.push(harness)
    const client = await connect(harness.url, { pongOnPing: true })
    openedClients.push(client)
    await authenticate(client)

    await delay(450)
    expect(client.frames.filter((frame) => frame.t === 'ping').length).toBeGreaterThanOrEqual(2)
    expect(client.ws.readyState).toBe(WebSocket.OPEN)
    expect(harness.bridge.hasConnection()).toBe(true)
    closeQuietly(client.ws)
  })

  it('terminates a client that never pongs within 2x the ping interval', async () => {
    const harness = await startBridge({ pingIntervalMs: 100 })
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)
    await authenticate(client)

    const startedAt = Date.now()
    await waitFor(() => client.ws.readyState === WebSocket.CLOSED, 1_500)
    expect(Date.now() - startedAt).toBeLessThan(700)
  })

  it('close() settles every pending tool as bridge-closed ("bridge closed") and is idempotent', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)
    await authenticate(client)

    const pending = harness.bridge.requestTool('zotero_get_selected', {}, new AbortController().signal)
    const assertion = expect(pending).rejects.toMatchObject({ code: 'bridge-closed', message: 'bridge closed' })
    await waitFor(() => toolCalls(client.frames).length === 1)

    await harness.bridge.close()
    await harness.bridge.close() // second call is a no-op
    await assertion
    await waitFor(() => client.ws.readyState === WebSocket.CLOSED, 1_000)
    expect(harness.bridge.hasConnection()).toBe(false)
    expectSyncThrow(
      () => harness.bridge.requestTool('zotero_get_selected', {}, new AbortController().signal),
      'zotero-not-running',
    )
  })

  it('closes the socket when the client sends a frame outside the post-auth vocabulary', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)
    await authenticate(client)

    // A second hello after auth is a protocol violation, not a re-auth.
    send(client.ws, { t: 'hello', token: TOKEN, caps: CLIENT_CAPS })
    await waitFor(() => errorFrames(client.frames).some((frame) => frame.code === 'protocol-error'), 1_000)
    await waitFor(() => client.ws.readyState === WebSocket.CLOSED, 1_000)
    await waitFor(() => harness.bridge.hasConnection() === false, 1_000)
    expect(harness.bridge.clientCaps()).toBeUndefined()
  })

  it('ignores tool results with unknown ids without disturbing the connection', async () => {
    const harness = await startBridge()
    harnesses.push(harness)
    const client = await connect(harness.url)
    openedClients.push(client)
    await authenticate(client)

    send(client.ws, { t: 'tool.result', id: 'unknown-id', ok: true, result: {} })
    await delay(50)
    expect(client.ws.readyState).toBe(WebSocket.OPEN)
    expect(harness.bridge.hasConnection()).toBe(true)
    closeQuietly(client.ws)
  })
})
