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
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import WebSocket from 'ws'
import type { HostApi, HostEventFrame } from './host-api.ts'
import {
  BRIDGE_PATH,
  isServerFrame,
  parseFrame,
  type BridgeCaps,
  type ClientFrame,
  type ServerFrame,
  type ToolErrorCode,
} from './protocol.ts'
import {
  BridgeServer,
  BridgeToolError,
  isLoopbackOrigin,
  messageToText,
  type ContextInjectorLike,
} from './server.ts'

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

/**
 * Send one frame as JSON text. The parameter is widened beyond
 * {@link ClientFrame} because one regression case deliberately makes the
 * client speak a SERVER vocabulary frame (`tool.call`) at the server.
 */
function send(ws: WebSocket, frame: ClientFrame | ServerFrame): void {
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

const eventFrames = (frames: ServerFrame[]): Extract<ServerFrame, { t: 'event' }>[] =>
  frames.filter((frame): frame is Extract<ServerFrame, { t: 'event' }> => frame.t === 'event')

const rpcResults = (frames: ServerFrame[]): Extract<ServerFrame, { t: 'rpc.result' }>[] =>
  frames.filter((frame): frame is Extract<ServerFrame, { t: 'rpc.result' }> => frame.t === 'rpc.result')

const respondResults = (frames: ServerFrame[]): Extract<ServerFrame, { t: 'respond.result' }>[] =>
  frames.filter((frame): frame is Extract<ServerFrame, { t: 'respond.result' }> => frame.t === 'respond.result')

/** The reply for one client rpc id, or throw — keeps the assertion sites short. */
function rpcResultFor(frames: ServerFrame[], id: string): Extract<ServerFrame, { t: 'rpc.result' }> {
  const reply = rpcResults(frames).find((frame) => frame.id === id)
  if (reply === undefined) throw new Error(`expected rpc.result for id ${id}`)
  return reply
}

/** The reply for one client respond id, or throw. */
function respondResultFor(frames: ServerFrame[], id: string): Extract<ServerFrame, { t: 'respond.result' }> {
  const reply = respondResults(frames).find((frame) => frame.id === id)
  if (reply === undefined) throw new Error(`expected respond.result for id ${id}`)
  return reply
}

/**
 * Default host behavior for {@link makeApi}: succeed with `undefined`, accept
 * every answer, and yield no events. Each is annotated with the real
 * {@link HostApi} signature so object literals inside get contextual typing
 * (`ok: true` stays a literal instead of widening to `boolean`).
 */
const DEFAULT_CALL: HostApi['call'] = async () => ({ ok: true, value: undefined })
const DEFAULT_RESPOND: HostApi['respond'] = async () => ({ accepted: true })
const NO_EVENTS: HostApi['events'] = async function* () {}

/** A vi.fn-backed {@link HostApi} double plus direct handles on its spies. */
interface FakeApi {
  readonly api: HostApi
  readonly call: Mock<HostApi['call']>
  readonly respond: Mock<HostApi['respond']>
  readonly events: Mock<HostApi['events']>
}

/**
 * Build a fake host api. Every collaborator is a `vi.fn`, so tests can both
 * stub a behavior (`events` yielding, `call` throwing) and assert what the
 * server forwarded (ids, payloads, abort signals).
 * @param overrides - per-method implementations to install.
 * @returns the fake and its spies.
 */
function makeApi(
  overrides: Partial<Pick<HostApi, 'call' | 'respond' | 'events'>> = {},
): FakeApi {
  const call = vi.fn<HostApi['call']>(overrides.call ?? DEFAULT_CALL)
  const respond = vi.fn<HostApi['respond']>(overrides.respond ?? DEFAULT_RESPOND)
  const events = vi.fn<HostApi['events']>(overrides.events ?? NO_EVENTS)
  return { api: { call, respond, events }, call, respond, events }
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

/**
 * Task P3: the session channel layered on top of tool dispatch — panel
 * `rpc`/`respond` round trips through a fake {@link HostApi}, the server-push
 * event pump, bounded teardown, and the server-local `context.share` RPC.
 *
 * Every case authenticates with the small default timings from
 * {@link startBridge} (hello 300ms / ping 150ms) and auto-answers ping, so
 * the liveness cadence can never race a slower assertion.
 */
describe('BridgeServer session channel', () => {
  describe('panel rpc', () => {
    it('round-trips a panel rpc through the host api and echoes the client id', async () => {
      const fake = makeApi({
        call: async (_call) => ({ ok: true, value: { sessions: [{ id: 's1' }] } }),
      })
      const harness = await startBridge({ api: fake.api })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const id = 'rpc-client-1'
      send(client.ws, { t: 'rpc', id, method: 'session.list', payload: { limit: 3 } })
      await waitFor(() => rpcResults(client.frames).length === 1)

      // Correlation: the reply carries the CLIENT's id, not a minted uuid.
      expect(rpcResultFor(client.frames, id)).toEqual({
        t: 'rpc.result',
        id,
        ok: true,
        result: { sessions: [{ id: 's1' }] },
      })
      expect(fake.call).toHaveBeenCalledOnce()
      const forwarded = fake.call.mock.calls[0]![0]
      expect(forwarded.rpcId).toBe(id)
      expect(forwarded.method).toBe('session.list')
      expect(forwarded.payload).toEqual({ limit: 3 })
      expect(forwarded.signal).toBeInstanceOf(AbortSignal)
      expect(forwarded.signal.aborted).toBe(false)
      closeQuietly(client.ws)
    })

    it('forwards a host rpc failure as rpc.result error without closing the socket', async () => {
      const fake = makeApi({
        call: async (_call) => ({ ok: false, error: { code: 'denied', message: 'no', details: {} } }),
      })
      const harness = await startBridge({ api: fake.api })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const id = 'rpc-denied'
      send(client.ws, { t: 'rpc', id, method: 'session.create', payload: {} })
      await waitFor(() => rpcResults(client.frames).length === 1)

      expect(rpcResultFor(client.frames, id)).toEqual({
        t: 'rpc.result',
        id,
        ok: false,
        error: { code: 'denied', message: 'no' },
      })
      // A rejected call is a value, never a protocol violation.
      expect(client.ws.readyState).toBe(WebSocket.OPEN)
      expect(harness.bridge.hasConnection()).toBe(true)
      closeQuietly(client.ws)
    })

    it('answers internal when api.call throws, keeping the socket open', async () => {
      const fake = makeApi({
        call: () => { throw new Error('gateway exploded') },
      })
      const harness = await startBridge({ api: fake.api })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const id = 'rpc-throw'
      send(client.ws, { t: 'rpc', id, method: 'session.list', payload: {} })
      await waitFor(() => rpcResults(client.frames).length === 1)

      expect(rpcResultFor(client.frames, id)).toEqual({
        t: 'rpc.result',
        id,
        ok: false,
        error: { code: 'internal', message: 'gateway exploded' },
      })
      // The throw was contained: no error frame, no close.
      expect(errorFrames(client.frames)).toEqual([])
      expect(client.ws.readyState).toBe(WebSocket.OPEN)
      expect(harness.bridge.hasConnection()).toBe(true)
      closeQuietly(client.ws)
    })

    it('degrades rpc to not-found when the server was built without an api', async () => {
      const harness = await startBridge()
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const id = 'rpc-no-api'
      send(client.ws, { t: 'rpc', id, method: 'session.create', payload: { title: 'x' } })
      await waitFor(() => rpcResults(client.frames).length === 1)

      expect(rpcResultFor(client.frames, id)).toEqual({
        t: 'rpc.result',
        id,
        ok: false,
        error: { code: 'not-found', message: 'session RPC is unavailable on this host (no adapter)' },
      })
      expect(client.ws.readyState).toBe(WebSocket.OPEN)
      expect(harness.bridge.hasConnection()).toBe(true)
      closeQuietly(client.ws)
    })

    it('forwards a non-whitelisted method exactly as the host api reports it', async () => {
      // The server does NOT re-validate the whitelist: the fake api is the
      // authority, and its answer (however unusual) must reach the client.
      const fake = makeApi({
        call: async (_call) => ({
          ok: false,
          error: { code: 'not-found', message: 'evil.doThings is unavailable', details: { method: 'evil.doThings' } },
        }),
      })
      const harness = await startBridge({ api: fake.api })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const id = 'rpc-unknown-method'
      send(client.ws, { t: 'rpc', id, method: 'evil.doThings', payload: { a: 1 } })
      await waitFor(() => rpcResults(client.frames).length === 1)

      expect(rpcResultFor(client.frames, id)).toEqual({
        t: 'rpc.result',
        id,
        ok: false,
        error: { code: 'not-found', message: 'evil.doThings is unavailable' },
      })
      expect(fake.call.mock.calls[0]![0].method).toBe('evil.doThings')
      expect(client.ws.readyState).toBe(WebSocket.OPEN)
      closeQuietly(client.ws)
    })
  })

  describe('panel respond', () => {
    it('delivers a panel answer through the host api and echoes the client id', async () => {
      const fake = makeApi({ respond: async () => ({ accepted: true }) })
      const harness = await startBridge({ api: fake.api })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const id = 'resp-1'
      const answer = { ok: true, value: { choice: 'approve' } } as const
      send(client.ws, { t: 'respond', id, rpcId: 'evt-9', result: answer })
      await waitFor(() => respondResults(client.frames).length === 1)

      expect(respondResultFor(client.frames, id)).toEqual({
        t: 'respond.result',
        id,
        ok: true,
        result: { accepted: true },
      })
      expect(fake.respond).toHaveBeenCalledOnce()
      const [rpcId, result, signal] = fake.respond.mock.calls[0]!
      expect(rpcId).toBe('evt-9')
      expect(result).toEqual(answer)
      expect(signal).toBeInstanceOf(AbortSignal)
      closeQuietly(client.ws)
    })

    it('degrades respond to not-found when the server was built without an api', async () => {
      const harness = await startBridge()
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const id = 'resp-no-api'
      send(client.ws, { t: 'respond', id, rpcId: 'evt-1', result: { ok: true } })
      await waitFor(() => respondResults(client.frames).length === 1)

      expect(respondResultFor(client.frames, id)).toEqual({
        t: 'respond.result',
        id,
        ok: false,
        error: { code: 'not-found', message: 'session respond is unavailable on this host' },
      })
      expect(client.ws.readyState).toBe(WebSocket.OPEN)
      closeQuietly(client.ws)
    })

    it('answers internal when api.respond throws, keeping the socket open', async () => {
      const fake = makeApi({
        respond: async () => { throw new Error('peer gone') },
      })
      const harness = await startBridge({ api: fake.api })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const id = 'resp-throw'
      send(client.ws, { t: 'respond', id, rpcId: 'evt-2', result: { ok: true } })
      await waitFor(() => respondResults(client.frames).length === 1)

      expect(respondResultFor(client.frames, id)).toEqual({
        t: 'respond.result',
        id,
        ok: false,
        error: { code: 'internal', message: 'peer gone' },
      })
      expect(client.ws.readyState).toBe(WebSocket.OPEN)
      expect(harness.bridge.hasConnection()).toBe(true)
      closeQuietly(client.ws)
    })

    it('accepts a client ok:false answer and forwards the failure result unchanged', async () => {
      const fake = makeApi()
      const harness = await startBridge({ api: fake.api })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      // A rejection of an approval card is a legitimate answer, not a
      // protocol error: the server must hand the failure to the host as-is.
      const failure = {
        ok: false as const,
        error: { code: 'rejected', message: 'user said no', details: { reason: 'nope' } },
      }
      const id = 'resp-failure'
      send(client.ws, { t: 'respond', id, rpcId: 'evt-7', result: failure })
      await waitFor(() => respondResults(client.frames).length === 1)

      expect(respondResultFor(client.frames, id)).toEqual({
        t: 'respond.result',
        id,
        ok: true,
        result: { accepted: true },
      })
      expect(fake.respond.mock.calls[0]![1]).toEqual(failure)
      expect(client.ws.readyState).toBe(WebSocket.OPEN)
      closeQuietly(client.ws)
    })
  })

  describe('event pump', () => {
    it('forwards every host event in order with the exact rpcId/method/payload', async () => {
      const fake = makeApi({
        events: async function* (): AsyncGenerator<HostEventFrame> {
          yield { rpcId: 'e1', method: 'session.prompt', payload: { delta: 'Hel' } }
          yield { rpcId: 'e1', method: 'session.prompt', payload: { delta: 'lo' } }
        },
      })
      const harness = await startBridge({ api: fake.api })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      await waitFor(() => eventFrames(client.frames).length === 2, 1_000)
      expect(eventFrames(client.frames)).toEqual([
        { t: 'event', frame: { rpcId: 'e1', method: 'session.prompt', payload: { delta: 'Hel' } } },
        { t: 'event', frame: { rpcId: 'e1', method: 'session.prompt', payload: { delta: 'lo' } } },
      ])
      expect(client.ws.readyState).toBe(WebSocket.OPEN)
      closeQuietly(client.ws)
    })

    it('emits no events and no crash when the server has no api', async () => {
      const harness = await startBridge()
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      await delay(150)
      expect(eventFrames(client.frames)).toEqual([])
      expect(errorFrames(client.frames)).toEqual([])
      expect(client.ws.readyState).toBe(WebSocket.OPEN)
      expect(harness.bridge.hasConnection()).toBe(true)
      closeQuietly(client.ws)
    })

    it('retires a pump whose event source throws, warning once without killing the connection', async () => {
      const onWarn = vi.fn()
      const rejections: unknown[] = []
      const onUnhandled = (reason: unknown): void => { rejections.push(reason) }
      process.on('unhandledRejection', onUnhandled)
      try {
        const fake = makeApi({
          events: async function* (): AsyncGenerator<HostEventFrame> {
            throw new Error('stream broke')
          },
        })
        const harness = await startBridge({ api: fake.api, onWarn })
        harnesses.push(harness)
        const client = await connect(harness.url, { pongOnPing: true })
        openedClients.push(client)
        await authenticate(client)

        await waitFor(() => onWarn.mock.calls.length === 1, 1_000)
        expect(String(onWarn.mock.calls[0]?.[0])).toContain('stream broke')
        // One macrotask later: nothing escaped the pump's catch.
        await delay(50)
        expect(rejections).toEqual([])
        expect(errorFrames(client.frames)).toEqual([])
        expect(client.ws.readyState).toBe(WebSocket.OPEN)
        expect(harness.bridge.hasConnection()).toBe(true)
        closeQuietly(client.ws)
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })

    it('stops the event pump when the socket closes on its own', async () => {
      let stopped = false
      const fake = makeApi({
        events: async function* (signal: AbortSignal): AsyncGenerator<HostEventFrame> {
          try {
            while (true) {
              await delay(10)
              if (signal.aborted) return
              yield { rpcId: 'e', method: 'session.prompt', payload: { n: 1 } }
            }
          } finally {
            stopped = true
          }
        },
      })
      const harness = await startBridge({ api: fake.api })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)
      await waitFor(() => eventFrames(client.frames).length >= 1)

      client.ws.close()
      await waitFor(() => stopped === true, 1_000)
      await waitFor(() => harness.bridge.hasConnection() === false, 1_000)
    })

    it('aborts and retires the replaced connection before the newcomer receives events', async () => {
      let firstStopped = false
      let generation = 0
      const fake = makeApi({
        events: async function* (signal: AbortSignal): AsyncGenerator<HostEventFrame> {
          const slot = generation
          generation += 1
          if (slot === 0) {
            // Connection A: a repeating source that honours its abort signal.
            try {
              while (true) {
                await delay(10)
                if (signal.aborted) return
                yield { rpcId: 'a-1', method: 'session.prompt', payload: { from: 'A' } }
              }
            } finally {
              firstStopped = true
            }
          }
          // Connection B: a single frame after a tick.
          await delay(5)
          yield { rpcId: 'b-1', method: 'session.prompt', payload: { from: 'B' } }
        },
      })
      const harness = await startBridge({ api: fake.api })
      harnesses.push(harness)
      const first = await connect(harness.url, { pongOnPing: true })
      openedClients.push(first)
      await authenticate(first)
      await waitFor(() => fake.events.mock.calls.length === 1)
      const signalA = fake.events.mock.calls[0]![0]
      expect(signalA.aborted).toBe(false)
      await waitFor(() => eventFrames(first.frames).length >= 1)

      const second = await connect(harness.url, { pongOnPing: true })
      openedClients.push(second)
      await authenticate(second)

      // Handover contract: abort first, pump ends, THEN the old socket closes.
      await waitFor(() => signalA.aborted === true, 1_000)
      await waitFor(() => firstStopped === true, 1_000)
      await waitFor(() => first.ws.readyState === WebSocket.CLOSED, 1_000)
      await waitFor(() => eventFrames(second.frames).length >= 1, 1_000)

      const countAfterHandover = eventFrames(first.frames).length
      await delay(60)
      expect(eventFrames(first.frames).length).toBe(countAfterHandover)
      expect(eventFrames(second.frames).map((frame) => frame.frame.rpcId)).toEqual(['b-1'])
      expect(harness.bridge.hasConnection()).toBe(true)
      closeQuietly(second.ws)
    })

    it('close() returns within the bounded pump wait when the event source never stops', async () => {
      const onWarn = vi.fn()
      const fake = makeApi({
        events: async function* (): AsyncGenerator<HostEventFrame> {
          // Parked in next() forever: ignores the abort signal entirely.
          await new Promise<void>(() => {})
        },
      })
      const harness = await startBridge({ api: fake.api, onWarn })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)
      // Without this the test would pass vacuously on a server that never
      // started a pump at all.
      expect(fake.events).toHaveBeenCalledOnce()

      const startedAt = Date.now()
      await harness.bridge.close()
      const elapsed = Date.now() - startedAt

      expect(elapsed).toBeLessThan(1_500)
      expect(harness.bridge.hasConnection()).toBe(false)
      await waitFor(() => client.ws.readyState === WebSocket.CLOSED, 500)
    })
  })

  describe('context.share', () => {
    it('handles context.share server-side, mapping only {kind,title,text} to the injector', async () => {
      const inject = vi.fn<ContextInjectorLike['inject']>(() => 'queued')
      const fake = makeApi()
      const harness = await startBridge({ api: fake.api, contextInjector: { inject } })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const id = 'cs-1'
      send(client.ws, {
        t: 'rpc',
        id,
        method: 'context.share',
        payload: {
          sessionId: 'session-42',
          context: {
            kind: 'selection',
            title: 'Attention Is All You Need',
            text: 'Abstract: We propose the Transformer.',
            // P5 flagged this: excess fields must never reach the injector.
            items: ['should', 'be', 'dropped'],
            nested: { keep: false },
          },
          extraTopLevel: 'also dropped',
        },
      })
      await waitFor(() => rpcResults(client.frames).length === 1)

      expect(rpcResultFor(client.frames, id)).toEqual({
        t: 'rpc.result',
        id,
        ok: true,
        result: { outcome: 'queued' },
      })
      expect(inject).toHaveBeenCalledOnce()
      expect(inject).toHaveBeenCalledWith('session-42', {
        kind: 'selection',
        title: 'Attention Is All You Need',
        text: 'Abstract: We propose the Transformer.',
      })
      closeQuietly(client.ws)
    })

    it('rejects malformed context.share payloads with bad-args before calling the injector', async () => {
      const inject = vi.fn<ContextInjectorLike['inject']>(() => 'queued')
      const harness = await startBridge({ contextInjector: { inject } })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const malformed: { id: string; payload: unknown }[] = [
        { id: 'cs-bad-1', payload: { context: { kind: 'reader', title: 'T', text: 'body' } } },
        { id: 'cs-bad-2', payload: { sessionId: 's', context: { kind: 'image', title: 'T', text: 'body' } } },
        { id: 'cs-bad-3', payload: { sessionId: 's', context: { kind: 'manual', title: 'T', text: '   ' } } },
      ]
      for (const entry of malformed) {
        send(client.ws, { t: 'rpc', id: entry.id, method: 'context.share', payload: entry.payload })
      }
      await waitFor(() => malformed.every(
        (entry) => rpcResults(client.frames).some((reply) => reply.id === entry.id),
      ))

      for (const entry of malformed) {
        expect(rpcResultFor(client.frames, entry.id)).toEqual({
          t: 'rpc.result',
          id: entry.id,
          ok: false,
          error: {
            code: 'bad-args',
            message: 'context.share requires {sessionId, context:{kind,title,text}}',
          },
        })
      }
      expect(inject).not.toHaveBeenCalled()
      expect(client.ws.readyState).toBe(WebSocket.OPEN)
      closeQuietly(client.ws)
    })

    it('answers context.share not-found when the host has no context injector', async () => {
      const fake = makeApi({ call: async () => ({ ok: true, value: { unexpected: true } }) })
      const harness = await startBridge({ api: fake.api })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const id = 'cs-no-injector'
      send(client.ws, {
        t: 'rpc',
        id,
        method: 'context.share',
        payload: { sessionId: 's', context: { kind: 'manual', title: 'T', text: 'body' } },
      })
      await waitFor(() => rpcResults(client.frames).length === 1)

      expect(rpcResultFor(client.frames, id)).toEqual({
        t: 'rpc.result',
        id,
        ok: false,
        error: { code: 'not-found', message: 'context injection is unavailable on this host' },
      })
      closeQuietly(client.ws)
    })

    it('answers internal when the context injector throws, keeping the socket open', async () => {
      const inject = vi.fn<ContextInjectorLike['inject']>(() => {
        throw new Error('agent registry down')
      })
      const harness = await startBridge({ contextInjector: { inject } })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const id = 'cs-throw'
      send(client.ws, {
        t: 'rpc',
        id,
        method: 'context.share',
        payload: { sessionId: 's', context: { kind: 'reader', title: 'T', text: 'body' } },
      })
      await waitFor(() => rpcResults(client.frames).length === 1)

      expect(rpcResultFor(client.frames, id)).toEqual({
        t: 'rpc.result',
        id,
        ok: false,
        error: { code: 'internal', message: 'agent registry down' },
      })
      expect(errorFrames(client.frames)).toEqual([])
      expect(client.ws.readyState).toBe(WebSocket.OPEN)
      expect(harness.bridge.hasConnection()).toBe(true)
      closeQuietly(client.ws)
    })

    it('never forwards context.share to the gateway api', async () => {
      const fake = makeApi({ call: async () => ({ ok: true, value: 'gateway-should-not-run' }) })
      const inject = vi.fn<ContextInjectorLike['inject']>(() => 'injected')
      const harness = await startBridge({ api: fake.api, contextInjector: { inject } })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const id = 'cs-local-only'
      send(client.ws, {
        t: 'rpc',
        id,
        method: 'context.share',
        payload: { sessionId: 's', context: { kind: 'manual', title: 'T', text: 'body' } },
      })
      await waitFor(() => rpcResults(client.frames).length === 1)

      expect(rpcResultFor(client.frames, id)).toEqual({
        t: 'rpc.result',
        id,
        ok: true,
        result: { outcome: 'injected' },
      })
      expect(fake.call).not.toHaveBeenCalled()
      closeQuietly(client.ws)
    })
  })

  describe('regression isolation', () => {
    it('still protocol-errors and closes on a client-sent tool.call', async () => {
      const harness = await startBridge()
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      send(client.ws, {
        t: 'tool.call',
        id: 'sneaky',
        name: 'zotero_get_selected',
        args: {},
        expiresAt: Date.now() + 1_000,
      } satisfies ServerFrame)
      await waitFor(() => errorFrames(client.frames).some((frame) => frame.code === 'protocol-error'), 1_000)
      await waitFor(() => client.ws.readyState === WebSocket.CLOSED, 1_000)
      await waitFor(() => harness.bridge.hasConnection() === false, 1_000)
      expect(harness.bridge.clientCaps()).toBeUndefined()
    })

    it('isolates an in-flight rpc from a concurrent tool call', async () => {
      const fake = makeApi({
        call: async () => {
          await delay(30)
          return { ok: true, value: { sessions: [] } }
        },
      })
      const harness = await startBridge({ api: fake.api })
      harnesses.push(harness)
      const client = await connect(harness.url, { pongOnPing: true })
      openedClients.push(client)
      await authenticate(client)

      const rpcId = 'rpc-concurrent'
      send(client.ws, { t: 'rpc', id: rpcId, method: 'session.list', payload: {} })

      const pending = harness.bridge.requestTool('zotero_get_selected', {}, new AbortController().signal)
      await waitFor(() => toolCalls(client.frames).length === 1)
      const tool = firstToolCall(client.frames)
      expect(tool.id).not.toBe(rpcId)

      send(client.ws, { t: 'tool.result', id: tool.id, ok: true, result: { text: 'Title' } })
      await expect(pending).resolves.toEqual({ text: 'Title' })

      await waitFor(() => rpcResults(client.frames).length === 1, 1_000)
      expect(rpcResultFor(client.frames, rpcId)).toEqual({
        t: 'rpc.result',
        id: rpcId,
        ok: true,
        result: { sessions: [] },
      })
      expect(fake.call.mock.calls[0]![0].rpcId).toBe(rpcId)
      expect(fake.call.mock.calls[0]![0].signal.aborted).toBe(false)
      closeQuietly(client.ws)
    })
  })
})
