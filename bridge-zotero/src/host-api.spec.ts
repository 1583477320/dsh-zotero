/**
 * Unit tests for the DSH gateway adapter the BridgeServer drives panel RPCs
 * with (Task P2, corrected in P10).
 *
 * host-api.ts deliberately imports NO `@deepseek-ai/*` gateway package: its
 * contract with `typertGateway`/`connection` is structural so the plugin can
 * load on hosts whose composition omits the gateway. Every double below is
 * therefore a hand-built plain object with a fully typed `vi.fn` spy — the
 * same duck-typed shape production code passes in.
 *
 * P10 contract encoded by this file (see the host-api.ts module header):
 *   - `gateway.invoke({namespace, method, args, peer, signal})` — the old flat
 *     `{method, params, payload, signal}` request is gone.
 *   - ONE owner Peer, created once by `createHostApi`, reused on every invoke
 *     and every wire-stream open; the adapter never closes/disposes it (the
 *     Context that read `connection` owns it).
 *   - Server-push subscribes to the gateway-owned `$events` stream with
 *     `{args:{}}` and answers through
 *     `connection.createSharedFetchHandler('/api')` (the `$events/result` HTTP
 *     RPC), never through `gateway.invoke`.
 *
 * The `invoke-target` test is the Step-2 probe kept as a permanent regression
 * guard: it records the REAL produced requests and asserts them against
 * dsh-browser's authoritative `remote-host-api.ts` invokeTarget (L920-941).
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { PANEL_RPC_METHODS } from './protocol.ts'
import type { RespondResult } from './protocol.ts'
import {
  createHostApi,
  createOwnerPrincipal,
  extractDetails,
  isAbortSignalLike,
  isRecordLike,
  withAbort,
} from './host-api.ts'
import type {
  GatewayInvokeRequest,
  HostApi,
  HostApiOptions,
  HostConnection,
  HostFetchHandler,
  HostGateway,
  HostLogger,
  HostPeerLike,
  HostPeerOptions,
  HostRpcCall,
  HostWireStream,
} from './host-api.ts'

/** A gateway `invoke` spy with a typed request and call history. */
type InvokeMock = Mock<(request: GatewayInvokeRequest) => Promise<unknown>>

/** A `wireStream.open` spy; rc.1 may return the iterable directly or a promise of it. */
type OpenMock = Mock<(
  endpoint: unknown,
  payload: unknown,
  uplink: unknown,
  peer: unknown,
  signal: AbortSignal,
) => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>>

/** A peer factory spy returning the structural Peer the adapter requires. */
type CreatePeerMock = Mock<(options: HostPeerOptions) => HostPeerLike>

/** A `createSharedFetchHandler` spy. */
type CreateFetchMock = Mock<(channel: '/api') => HostFetchHandler>

/** A shared-channel fetch spy. */
type FetchMock = Mock<(request: Request, peer: HostPeerLike) => Promise<Response>>

/** A logger warn spy. */
type WarnMock = Mock<(message: string) => void>

/** A logger info spy. */
type InfoMock = Mock<(message: string) => void>

/** Gateway double: typed invoke spy plus the structural object under test. */
interface GatewayDouble {
  gateway: HostGateway
  invoke: InvokeMock
}

/** Build a gateway around one typed invoke spy. */
function fakeGateway(impl: (request: GatewayInvokeRequest) => Promise<unknown>): GatewayDouble {
  const invoke = vi.fn(impl)
  return { gateway: { invoke }, invoke }
}

/** Wire-stream double: structural stream object plus its spies. */
interface WireDouble {
  stream: HostWireStream
  open: OpenMock
  failure: Mock<(error: unknown) => unknown>
}

/** Build a wire stream whose `open` materializes a source for the given peer. */
function fakeWire(makeSource: (peer: unknown, signal: AbortSignal) => AsyncIterable<unknown>): WireDouble {
  const open = vi.fn((
    _endpoint: unknown,
    _payload: unknown,
    _uplink: unknown,
    peer: unknown,
    signal: AbortSignal,
  // The union return keeps the spy's type identical to OpenMock: rc.1 may
  // hand back the iterable directly or a promise of it.
  ): AsyncIterable<unknown> | Promise<AsyncIterable<unknown>> => makeSource(peer, signal))
  const failure = vi.fn((error: unknown): unknown => error)
  return { stream: { open, failure }, open, failure }
}

/** An async iterable that simply yields the given items, in order. */
function streamOf(items: readonly unknown[]): AsyncIterable<unknown> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) yield item
    },
  }
}

/** An async iterable that yields `items` and then parks in `next()` forever. */
function streamOfThenHang(items: readonly unknown[]): AsyncIterable<unknown> {
  let index = 0
  return {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<unknown>> {
          if (index < items.length) {
            const value = items[index]
            index += 1
            return { done: false, value }
          }
          return new Promise<IteratorResult<unknown>>(() => {})
        },
        async return(): Promise<IteratorResult<unknown>> {
          return { done: true, value: undefined }
        },
      }
    },
  }
}

/** An async iterable whose `next()` never settles (a stalled gateway stream). */
function hangingStream(): AsyncIterable<unknown> {
  const never = (): Promise<IteratorResult<unknown>> => new Promise<IteratorResult<unknown>>(() => {})
  return {
    [Symbol.asyncIterator]() {
      return { next: vi.fn(never), return: vi.fn(never) }
    },
  }
}

/** One structural Peer plus the spies that prove the adapter never tears it down. */
interface PeerDouble {
  readonly signal: AbortSignal
  readonly principal: { readonly kind: 'owner' }
  readonly interactions: 'answer'
  readonly dispose: Mock<() => Promise<void>>
  readonly controller: AbortController
}

/** Build the owner Peer `connection.createPeer` must return. */
function fakePeer(): PeerDouble {
  const controller = new AbortController()
  const disposeImpl = async (): Promise<void> => {}
  const dispose = vi.fn(disposeImpl)
  return {
    controller,
    dispose,
    signal: controller.signal,
    principal: { kind: 'owner' },
    interactions: 'answer',
  }
}

/** Connection double: structural connection, Peer factory spy, and the Peer it returns. */
interface ConnectionDouble {
  connection: HostConnection
  createPeer: CreatePeerMock
  createSharedFetchHandler: CreateFetchMock | undefined
  peer: PeerDouble
}

/**
 * Build a connection that always returns one valid owner Peer.
 * @param options - `withoutFetch` omits `createSharedFetchHandler` (rc.1
 *   degrades `$events`); `fetchHandler` installs a specific handler double.
 */
function fakeConnection(options: {
  readonly withoutFetch?: boolean
  readonly fetchHandler?: HostFetchHandler
} = {}): ConnectionDouble {
  const peer = fakePeer()
  const createPeerImpl = (_peerOptions: HostPeerOptions): HostPeerLike => peer
  const createPeer = vi.fn(createPeerImpl)
  const fetchHandler = options.fetchHandler
    ?? (options.withoutFetch === true ? undefined : scriptedFetch().handler)
  const createSharedFetchHandler = fetchHandler === undefined
    ? undefined
    : vi.fn(((_channel: '/api'): HostFetchHandler => fetchHandler) satisfies (channel: '/api') => HostFetchHandler)
  const connection: HostConnection = createSharedFetchHandler === undefined
    ? { createPeer }
    : { createPeer, createSharedFetchHandler }
  return { connection, createPeer, createSharedFetchHandler, peer }
}

/** One scripted `$events/result` delivery. */
type FetchScript = () => unknown

/** Fetch-handler double: structural handler plus the spy that recorded the POST. */
interface FetchDouble {
  handler: HostFetchHandler
  fetch: FetchMock
}

/**
 * Build a `/api` handler that answers `server-response` envelopes.
 * @param script - per-call result factories; after they are exhausted every
 *   further call succeeds with `{ok:true}`.
 */
function scriptedFetch(script: readonly FetchScript[] = []): FetchDouble {
  const remaining = [...script]
  const impl = async (request: Request, _peer: HostPeerLike): Promise<Response> => {
    const body = await request.clone().json() as { readonly rpcId?: unknown }
    const step = remaining.shift()
    return new Response(JSON.stringify({
      type: 'server-response',
      rpcId: body.rpcId,
      result: step === undefined ? { ok: true } : step(),
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const fetch = vi.fn(impl)
  return { handler: { fetch }, fetch }
}

/** Logger double: structural logger plus warn/info spies. */
interface LoggerDouble {
  logger: HostLogger
  warn: WarnMock
  info: InfoMock
}

/** Build a logger that records both levels. */
function fakeLogger(): LoggerDouble {
  const warn = vi.fn((_message: string) => {}) as WarnMock
  const info = vi.fn((_message: string) => {}) as InfoMock
  return { logger: { warn, info }, warn, info }
}

/** Drain an async iterable into an array. */
async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of source) out.push(item)
  return out
}

/** Take at most `count` frames, then stop the source (disposes the generation). */
async function take<T>(source: AsyncIterable<T>, count: number): Promise<T[]> {
  const out: T[] = []
  for await (const item of source) {
    out.push(item)
    if (out.length >= count) break
  }
  return out
}

/** Yield for a macrotask so a just-started generator reaches its first `next()`. */
function tick(ms = 5): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/** Poll until `predicate` holds, or fail after `timeoutMs`. */
async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out')
    await tick(5)
  }
}

/** A panel call shape used across the call() suite. */
const SIGNAL = new AbortController().signal

/** One panel-originated RPC call. */
function panelCall(method: string, payload: unknown = {}): HostRpcCall {
  return { rpcId: 'req-1', method, payload, signal: SIGNAL }
}

/**
 * Build an api wired to a recording gateway and a host that can create a Peer.
 * @param impl - gateway `invoke` implementation.
 */
function callHarness(
  impl: (request: GatewayInvokeRequest) => Promise<unknown> = async () => 'ok',
): {
  readonly api: HostApi
  readonly gateway: HostGateway
  readonly invoke: InvokeMock
  readonly connection: ConnectionDouble
  readonly peer: PeerDouble
} {
  const double = fakeGateway(impl)
  const connection = fakeConnection()
  const api = createHostApi({ gateway: double.gateway, connection: connection.connection })
  return {
    api,
    gateway: double.gateway,
    invoke: double.invoke,
    connection,
    peer: connection.peer,
  }
}

/** The `$events` ready frame every subscription must begin with. */
const READY = { type: 'ready', clientId: 'c1' }

/** Build an api with a question waterfall pending for `agentId`. */
async function pendingQuestionHarness(
  fetchDouble: FetchDouble = scriptedFetch(),
): Promise<{
  readonly api: HostApi
  readonly invoke: InvokeMock
  readonly fetch: FetchDouble
  readonly connection: ConnectionDouble
  readonly warn: WarnMock
  readonly iterator: AsyncIterator<import('./host-api.ts').HostEventFrame>
  readonly first: IteratorResult<import('./host-api.ts').HostEventFrame>
}> {
  const double = fakeGateway(async () => 's1')
  const wire = fakeWire(() => streamOfThenHang([
    READY,
    {
      type: 'waterfall',
      event: 'user-questions/request',
      eventId: 'evt-1',
      agentId: 's1',
      request: { questions: [{ id: 'q1', prompt: 'Which item?' }] },
    },
  ]))
  const connection = fakeConnection({ fetchHandler: fetchDouble.handler })
  const { logger, warn } = fakeLogger()
  const api = createHostApi({
    gateway: { ...double.gateway, wireStream: wire.stream },
    connection: connection.connection,
    logger,
  })
  // A session becomes panel-owned only after the extension drove it through
  // the bridge; that is what makes the waterfall a card instead of a defer.
  await api.call(panelCall('session.create', {}))
  const controller = new AbortController()
  const iterator = api.events(controller.signal)[Symbol.asyncIterator]()
  const first = await iterator.next()
  return { api, invoke: double.invoke, fetch: fetchDouble, connection, warn, iterator, first }
}

describe('createHostApi', () => {
  it('accepts the documented options shape with only a gateway', () => {
    // A host whose composition has no `connection` must still build an api;
    // the panel then simply gets an empty event stream.
    const options: HostApiOptions = { gateway: { invoke: vi.fn(async () => 1) } }
    const api = createHostApi(options)
    expect(typeof api.call).toBe('function')
    expect(typeof api.events).toBe('function')
    expect(typeof api.respond).toBe('function')
  })

  it('creates exactly one owner Peer when the adapter is built', () => {
    const double = fakeGateway(async () => undefined)
    const connection = fakeConnection()
    createHostApi({ gateway: double.gateway, connection: connection.connection })

    // The Peer exists before any call or stream: the gateway's
    // `assertPeerLive(request.peer)` and `$events` both need it, and every
    // dispatch speaks for this same identity.
    expect(connection.createPeer).toHaveBeenCalledOnce()
    expect(connection.createPeer).toHaveBeenCalledWith({
      principal: { kind: 'owner' },
      interactions: 'answer',
    })
  })

  it('calls createPeer ON the Connection service (receiver must survive)', () => {
    // Live rc.1: extracting connection.createPeer and calling it detached
    // threw "Cannot read properties of undefined (reading 'ctx')" and left
    // peer undefined, so every session RPC answered not-found. The real
    // implementation reads this.ctx; model that here.
    const { gateway } = fakeGateway(async () => undefined)
    const peer = fakePeer()
    const marker = {}
    const connection = {
      createPeer(options: HostPeerOptions): HostPeerLike {
        if ((this as unknown as { marker?: unknown }).marker !== marker) {
          throw new TypeError("Cannot read properties of undefined (reading 'ctx')")
        }
        void options
        return peer
      },
      marker,
    }
    const { logger, warn } = fakeLogger()
    const api = createHostApi({ gateway, connection: connection as unknown as HostConnection, logger })

    expect(warn).not.toHaveBeenCalled()
    expect(typeof api.call).toBe('function')
  })

  it('calls createSharedFetchHandler ON the Connection service', () => {
    // Same receiver contract for the waterfall answer path: a detached call
    // would silently drop $events answering and break approval cards.
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([READY]))
    const marker = {}
    const handler = scriptedFetch().handler
    const connection = {
      createPeer: vi.fn((_o: HostPeerOptions) => fakePeer()),
      createSharedFetchHandler(channel: '/api'): HostFetchHandler {
        if ((this as unknown as { marker?: unknown }).marker !== marker) {
          throw new TypeError("Cannot read properties of undefined (reading 'ctx')")
        }
        expect(channel).toBe('/api')
        return handler
      },
      marker,
    }
    const { logger, warn } = fakeLogger()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection as unknown as HostConnection,
      logger,
    })

    expect(warn).not.toHaveBeenCalled()
    expect(typeof api.respond).toBe('function')
  })
})

describe('call', () => {
  it('invokes the gateway once with { namespace, method, args, peer, signal }', async () => {
    const payload = { limit: 2 }
    const { api, invoke, peer } = callHarness(async () => 'raw-value')

    const result = await api.call(panelCall('session.list', payload))

    expect(invoke).toHaveBeenCalledOnce()
    expect(invoke).toHaveBeenCalledWith({
      namespace: 'session',
      method: 'list',
      args: { _request: payload },
      peer,
      signal: SIGNAL,
    })
    expect(result).toEqual({ ok: true, value: 'raw-value' })
  })

  it('wraps a raw gateway result as { ok: true, value }', async () => {
    const { api } = callHarness(async () => 42)
    await expect(api.call(panelCall('session.list'))).resolves.toEqual({ ok: true, value: 42 })
  })

  it('treats an envelope-shaped gateway result as a raw business value, not a HostRpcResult', async () => {
    // In-process `invoke` is NOT envelope-wrapped (the HostGateway contract):
    // whatever the Remote returns is the business value, even when it happens
    // to look like an { ok: true, value } HostRpcResult. The old flat contract
    // passed such envelopes through; rc.1 wraps them as a value.
    const { api } = callHarness(async () => ({ ok: true, value: 42 }))
    await expect(api.call(panelCall('session.projections', { sessionId: 's1' })))
      .resolves.toEqual({ ok: true, value: { ok: true, value: 42 } })
  })

  it('does not reinterpret a returned { ok: false, error } value as a failure', async () => {
    // The flat contract defaulted `details` on returned failures. rc.1 only
    // normalizes THROWN errors: a value returned by invoke passes through
    // untouched — the missing `details` field is NOT filled in.
    const returned = { ok: false, error: { code: 'denied', message: 'nope' } }
    const { api } = callHarness(async () => returned)
    await expect(api.call(panelCall('session.cancel')))
      .resolves.toEqual({ ok: true, value: returned })
  })

  it('translates commands.execute sessionId into the descriptor agentId wire name', async () => {
    // rc.1's `commands/execute` descriptor names its parameters `agentId`,
    // `line` and `submittedAttachments` — passing `sessionId` makes the
    // gateway reject the call with `arguments-invalid`. The panel speaks
    // `sessionId`, so the bridge owns the translation.
    const requests: GatewayInvokeRequest[] = []
    const double = fakeGateway(async (request) => {
      requests.push(request)
      return { commandId: 'c1', result: { kind: 'success', text: 'preset read-only' } }
    })
    const api = createHostApi({
      gateway: double.gateway,
      connection: fakeConnection().connection,
    })

    await api.call(panelCall('commands.execute', {
      sessionId: 's1',
      line: '/permission read-only',
    }))

    expect(requests).toHaveLength(1)
    expect(requests[0]?.namespace).toBe('commands')
    expect(requests[0]?.method).toBe('execute')
    expect(requests[0]?.args).toEqual({
      agentId: 's1',
      line: '/permission read-only',
      submittedAttachments: [],
    })
  })

  it('translates fileUploads.upload sessionId into the descriptor agentId + request', async () => {
    // `fileUploads/upload` declares `scope: { context: 'agent', wire: 'agentId' }`
    // plus a `request` parameter. Sending a bare `{request}` makes the gateway
    // reject the call with `arguments-invalid`, which surfaced in the panel as
    // "attaching a file does nothing".
    const requests: GatewayInvokeRequest[] = []
    const double = fakeGateway(async (request) => {
      requests.push(request)
      return { receiptId: 'r1', file: { attachmentId: 'a1', name: 'notes.md', bytes: 3 } }
    })
    const api = createHostApi({
      gateway: double.gateway,
      connection: fakeConnection().connection,
    })

    await api.call(panelCall('fileUploads.upload', {
      sessionId: 's1',
      data: 'YWJj',
      name: 'notes.md',
    }))

    expect(requests).toHaveLength(1)
    expect(requests[0]?.namespace).toBe('fileUploads')
    expect(requests[0]?.method).toBe('upload')
    expect(requests[0]?.args).toEqual({
      agentId: 's1',
      request: { data: 'YWJj', name: 'notes.md' },
    })
  })

  it('omits an absent upload name instead of sending undefined', async () => {
    const requests: GatewayInvokeRequest[] = []
    const double = fakeGateway(async (request) => {
      requests.push(request)
      return { receiptId: 'r1' }
    })
    const api = createHostApi({
      gateway: double.gateway,
      connection: fakeConnection().connection,
    })
    await api.call(panelCall('fileUploads.upload', { sessionId: 's1', data: 'YWJj' }))
    expect(requests[0]?.args).toEqual({ agentId: 's1', request: { data: 'YWJj' } })
  })

  it('prefers the gateway wire failure classifier and preserves its details', async () => {
    // A thrown failure is classified by `gateway.wireStream.failure` (the
    // canonical `rpcError` normalizer) whenever the host exposes that seam;
    // its code/message/details win over the local normalizer.
    const failure = vi.fn((error: unknown) => ({
      code: 'gateway',
      message: 'remote denied',
      details: { remote: (error as { readonly id?: unknown }).id },
    }))
    const open = vi.fn((
      _endpoint: unknown,
      _payload: unknown,
      _uplink: unknown,
      _peer: unknown,
      _signal: AbortSignal,
    ): AsyncIterable<unknown> => streamOf([]))
    const connection = fakeConnection()
    const api = createHostApi({
      gateway: {
        invoke: vi.fn(async (): Promise<unknown> => { throw { id: 'r1' } }),
        wireStream: { open, failure },
      },
      connection: connection.connection,
    })

    await expect(api.call(panelCall('session.list'))).resolves.toEqual({
      ok: false,
      error: { code: 'gateway', message: 'remote denied', details: { remote: 'r1' } },
    })
    expect(failure).toHaveBeenCalledOnce()
  })

  it('normalizes a thrown RPC-shaped error, keeping its details', async () => {
    const { api } = callHarness((): Promise<unknown> => {
      throw { code: 'denied', message: 'no', details: { x: 1 } }
    })
    await expect(api.call(panelCall('session.prompt')))
      .resolves.toEqual({ ok: false, error: { code: 'denied', message: 'no', details: { x: 1 } } })
  })

  it('defaults details to {} for a thrown RPC-shaped error without details', async () => {
    const { api } = callHarness((): Promise<unknown> => {
      throw { code: 'denied', message: 'no' }
    })
    await expect(api.call(panelCall('session.prompt')))
      .resolves.toEqual({ ok: false, error: { code: 'denied', message: 'no', details: {} } })
  })

  it('maps a thrown Error to an internal failure', async () => {
    const { api } = callHarness((): Promise<unknown> => { throw new Error('boom') })
    await expect(api.call(panelCall('session.projections', { sessionId: 's1' })))
      .resolves.toEqual({ ok: false, error: { code: 'internal', message: 'boom', details: {} } })
  })

  it('maps a thrown primitive to an internal failure with String(error)', async () => {
    const { api } = callHarness((): Promise<unknown> => { throw 'kaboom' })
    await expect(api.call(panelCall('session.cancel')))
      .resolves.toEqual({ ok: false, error: { code: 'internal', message: 'kaboom', details: {} } })
  })

  it('rejects a non-whitelisted method without touching the gateway', async () => {
    const { api, invoke } = callHarness(async () => 'should-not-run')

    const result = await api.call(panelCall('session.delete'))

    expect(invoke).not.toHaveBeenCalled()
    expect(result).toEqual({
      ok: false,
      error: { code: 'not-found', message: 'session.delete is unavailable', details: {} },
    })
  })

  it('maps the original panel calls to the exact rc.1 target (Step-2 probe)', async () => {
    // PROBE: record the REAL requests the implementation produces. The
    // expected table below is cross-checked against the authoritative
    // dsh-browser `remote-host-api.ts` invokeTarget (L920-941); if these two
    // ever disagree the implementation is wrong, not the test.
    const requests: GatewayInvokeRequest[] = []
    const double = fakeGateway(async (request) => {
      requests.push(request)
      return request.method === 'events' ? { records: [], hasMore: false } : 'ok'
    })
    const connection = fakeConnection()
    const api = createHostApi({ gateway: double.gateway, connection: connection.connection })

    const calls: HostRpcCall[] = [
      panelCall('session.list', { limit: 2 }),
      panelCall('session.create', { title: 'paper' }),
      panelCall('session.prompt', { sessionId: 's1', text: 'summarize' }),
      panelCall('session.cancel', { sessionId: 's1' }),
      panelCall('session.history', { sessionId: 's1', beforeSeq: 5, maxMessages: 10 }),
    ]
    for (const call of calls) await expect(api.call(call)).resolves.toMatchObject({ ok: true })

    expect(requests.map(({ namespace, method, args }) => ({ namespace, method, args }))).toEqual([
      // session.list → @Remote('list') list(_request, signal)
      { namespace: 'session', method: 'list', args: { _request: { limit: 2 } } },
      // session.create → @Remote('create') create(request, signal?)
      { namespace: 'session', method: 'create', args: { request: { title: 'paper' } } },
      // session.prompt → @Remote('prompt') prompt(request, signal); the panel
      // never sends requestId, so the adapter injects its own rpcId.
      {
        namespace: 'session',
        method: 'prompt',
        args: { request: { requestId: 'req-1', sessionId: 's1', text: 'summarize' } },
      },
      // session.cancel → @Remote('cancel') cancel(request, signal?)
      { namespace: 'session', method: 'cancel', args: { request: { sessionId: 's1' } } },
      // session.history (paged) → session/events, NOT session/history
      {
        namespace: 'session',
        method: 'events',
        args: { request: { address: { kind: 'session', sessionId: 's1' }, beforeSeq: 5, maxMessages: 10 } },
      },
    ])
    expect(requests).toHaveLength(5)
    for (const request of requests) {
      expect(request.peer).toBe(connection.peer)
      expect(request.signal).toBe(SIGNAL)
    }
    // The paged history result is the panel's history page shape.
    await expect(api.call(panelCall('session.history', { sessionId: 's1', beforeSeq: 0 })))
      .resolves.toEqual({ ok: true, value: { events: [], hasMore: false } })

    // context.share is served locally by the BridgeServer, never as a Remote.
    await expect(api.call(panelCall('context.share', { text: 'x' }))).resolves.toEqual({
      ok: false,
      error: {
        code: 'not-found',
        message: 'zotero panel Host method "context.share" is unavailable',
        details: {},
      },
    })
    // Five panel calls plus the paged-history probe below.
    expect(requests).toHaveLength(6)
  })

  it('admits every method in the panel whitelist with its rc.1 target or documented degrade', async () => {
    const requests: GatewayInvokeRequest[] = []
    const double = fakeGateway(async (request) => {
      requests.push(request)
      return request.method === 'events' ? { records: [], hasMore: false } : 'ok'
    })
    const connection = fakeConnection()
    const api = createHostApi({ gateway: double.gateway, connection: connection.connection })
    const payloads: Record<string, unknown> = {
      'session.list': { limit: 1 },
      'session.create': {},
      'session.prompt': { sessionId: 's1', text: 'hi' },
      'session.cancel': { sessionId: 's1' },
      'session.history': { sessionId: 's1', beforeSeq: 0 },
      'session.modelCatalog': {},
      'session.selectModel': { sessionId: 's1', provider: 'ds', model: 'deepseek-chat' },
      'session.projections': { sessionId: 's1' },
      'context.share': { text: 'x' },
      'permissionPresets.catalog': {},
      'commands.execute': { sessionId: 's1', line: '/permission danger-full-access' },
      'workspace.archiveSession': { sessionId: 's1', stopActivity: true },
      'settings.describe': { ns: 'permission' },
    }

    for (const method of PANEL_RPC_METHODS) {
      const result = await api.call(panelCall(method, payloads[method]))
      if (method === 'context.share') {
        // Served locally by the BridgeServer: no Remote exists on this host.
        expect(result).toMatchObject({ ok: false, error: { code: 'not-found' } })
      } else {
        expect(result).toMatchObject({ ok: true })
      }
    }

    // Every whitelist member except context.share reaches a Remote;
    // context.share is served locally by the BridgeServer.
    expect(requests).toHaveLength(PANEL_RPC_METHODS.length - 1)
    expect(requests.map(({ namespace, method }) => `${namespace}/${method}`)).toEqual([
      'session/list',
      'session/create',
      'session/prompt',
      'session/cancel',
      'session/events',
      'session/modelCatalog',
      'session/selectModel',
      'session/projections',
      'permissionPresets/catalog',
      'commands/execute',
      'workspace/archiveSession',
      'settings/describe',
      'fileUploads/upload',
    ])
    for (const request of requests) {
      expect(request.peer).toBe(connection.peer)
      expect(request.signal).toBe(SIGNAL)
    }
  })

  it('maps the rc.1 control methods to their exact gateway target', async () => {
    const requests: GatewayInvokeRequest[] = []
    const double = fakeGateway(async (request) => {
      requests.push(request)
      return 'ok'
    })
    const connection = fakeConnection()
    const api = createHostApi({ gateway: double.gateway, connection: connection.connection })

    const calls: HostRpcCall[] = [
      panelCall('session.modelCatalog', {}),
      panelCall('session.selectModel', { sessionId: 's1', provider: 'ds', model: 'deepseek-chat' }),
      panelCall('session.projections', { sessionId: 's1' }),
      panelCall('permissionPresets.catalog', {}),
      panelCall('settings.describe', { ns: 'permission' }),
    ]
    for (const call of calls) {
      await expect(api.call(call)).resolves.toEqual({ ok: true, value: 'ok' })
    }

    expect(requests.map(({ namespace, method, args }) => ({ namespace, method, args }))).toEqual([
      // Zero-parameter Remote: args must be a real object (the gateway's
      // assertExactArguments validates by key name), never undefined.
      { namespace: 'session', method: 'modelCatalog', args: {} },
      // @Remote('selectModel') selectModel(request, signal?)
      {
        namespace: 'session',
        method: 'selectModel',
        args: { request: { sessionId: 's1', provider: 'ds', model: 'deepseek-chat' } },
      },
      // @Remote('projections') projections(request, signal?)
      { namespace: 'session', method: 'projections', args: { request: { sessionId: 's1' } } },
      // Zero-parameter Remote: args must be a real object, never undefined.
      { namespace: 'permissionPresets', method: 'catalog', args: {} },
      // Zero-parameter Remote: describe() returns EVERY namespace at once,
      // so the panel's `{ns}` payload is intentionally ignored — the client
      // picks namespaces[] entry with ns === 'permission' for its revision.
      { namespace: 'settings', method: 'describe', args: {} },
    ])
    expect(requests).toHaveLength(5)
    // The zero-parameter calls must never degrade to args: undefined.
    expect(requests[0]?.args).toEqual({})
    expect(requests[0]?.args).not.toBeUndefined()
    expect(requests[3]?.args).toEqual({})
    expect(requests[3]?.args).not.toBeUndefined()
  })

  it('keeps session.list on _request while session.selectModel uses request', async () => {
    const { api, invoke } = callHarness(async () => 'ok')

    await api.call(panelCall('session.list', { limit: 1 }))
    await api.call(panelCall('session.selectModel', { sessionId: 's1', provider: 'ds', model: 'm' }))

    expect(invoke.mock.calls.map(([request]) => request.args)).toEqual([
      { _request: { limit: 1 } },
      { request: { sessionId: 's1', provider: 'ds', model: 'm' } },
    ])
  })

  it('injects the panel rpcId as the required session.prompt requestId', async () => {
    const { api, invoke } = callHarness(async () => 'ok')
    await api.call({
      rpcId: 'prompt-7',
      method: 'session.prompt',
      payload: { sessionId: 's1', text: 'hi' },
      signal: SIGNAL,
    })

    expect(invoke).toHaveBeenCalledOnce()
    expect(invoke).toHaveBeenCalledWith({
      namespace: 'session',
      method: 'prompt',
      args: { request: { requestId: 'prompt-7', sessionId: 's1', text: 'hi' } },
      peer: expect.anything(),
      signal: SIGNAL,
    })
  })

  it('validates session.history pagination before dispatching anything', async () => {
    const { api, invoke } = callHarness(async () => 'ok')

    await expect(api.call(panelCall('session.history')))
      .resolves.toEqual({
        ok: false,
        error: { code: 'bad-request', message: 'session.history requires a non-empty sessionId', details: {} },
      })
    await expect(api.call(panelCall('session.history', { sessionId: 's1', beforeSeq: -1 })))
      .resolves.toEqual({
        ok: false,
        error: { code: 'bad-request', message: 'beforeSeq must be a non-negative safe integer', details: {} },
      })
    await expect(api.call(panelCall('session.history', { sessionId: 's1', maxMessages: 0 })))
      .resolves.toEqual({
        ok: false,
        error: { code: 'bad-request', message: 'maxMessages must be a positive safe integer', details: {} },
      })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('never rejects, whatever the gateway does', async () => {
    const fakes: Array<(request: GatewayInvokeRequest) => Promise<unknown>> = [
      (): Promise<unknown> => { throw new Error('sync boom') },
      (): Promise<unknown> => { throw { code: 'denied', message: 'no' } },
      (): Promise<unknown> => Promise.reject({ code: 'timeout', message: 'slow', details: { ms: 1 } }),
      (): Promise<unknown> => Promise.reject('rejected string'),
      (): Promise<unknown> => Promise.reject(42),
      (): Promise<unknown> => { throw 'thrown string' },
    ]
    for (const impl of fakes) {
      const { api, invoke } = callHarness(impl)
      await expect(api.call(panelCall('session.list'))).resolves.toMatchObject({ ok: false })
      expect(invoke).toHaveBeenCalledOnce()
    }
    // A gateway missing `invoke` entirely must degrade to an internal failure,
    // not a TypeError escaping to the BridgeServer.
    const connection = fakeConnection()
    await expect(createHostApi({ gateway: {} as HostGateway, connection: connection.connection })
      .call(panelCall('session.list')))
      .resolves.toEqual({ ok: false, error: { code: 'internal', message: expect.any(String), details: {} } })
  })

  it('degrades to not-found when the host provides no Peer', async () => {
    const { gateway, invoke } = fakeGateway(async () => 'ok')
    const api = createHostApi({ gateway })

    await expect(api.call(panelCall('session.list'))).resolves.toEqual({
      ok: false,
      error: { code: 'not-found', message: 'session RPC is unavailable on this host', details: {} },
    })
    expect(invoke).not.toHaveBeenCalled()
  })
})

describe('events', () => {
  it('yields an empty stream when the gateway has no wireStream', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const { logger, info } = fakeLogger()
    const connection = fakeConnection()
    const api = createHostApi({ gateway, connection: connection.connection, logger })

    await expect(collect(api.events(SIGNAL))).resolves.toEqual([])
    expect(info).toHaveBeenCalledOnce()
    expect(info.mock.calls[0]![0]).toContain('wireStream')
  })

  it('yields an empty stream when there is no connection', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([READY]))
    const { logger, info } = fakeLogger()
    const api = createHostApi({ gateway: { ...gateway, wireStream: wire.stream }, logger })

    await expect(collect(api.events(SIGNAL))).resolves.toEqual([])
    expect(wire.open).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledOnce()
    expect(info.mock.calls[0]![0]).toContain('Peer unavailable')
  })

  it('degrades to an empty stream when createPeer throws, warning once', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([READY]))
    const connection = fakeConnection()
    connection.createPeer.mockImplementationOnce(() => { throw new Error('no peer') })
    const { logger, warn, info } = fakeLogger()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
      logger,
    })

    // The Peer is created while the adapter is built, so the warning lands
    // before any call or stream; the stream itself simply degrades.
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]![0]).toContain('could not create panel Peer')
    await expect(collect(api.events(SIGNAL))).resolves.toEqual([])
    expect(wire.open).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledOnce()
  })

  it('rejects a malformed Peer from createPeer and disables the event stream', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([READY]))
    const connection = fakeConnection()
    // Legacy `{close}` handles carry no AbortSignal, so they can serve
    // neither `assertPeerLive` nor `AbortSignal.any` — treat as no Peer.
    connection.createPeer.mockImplementationOnce(
      () => ({ close: vi.fn() }) as unknown as HostPeerLike,
    )
    const { logger, warn } = fakeLogger()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
      logger,
    })

    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]![0]).toContain('malformed Peer')
    await expect(collect(api.events(SIGNAL))).resolves.toEqual([])
    expect(wire.open).not.toHaveBeenCalled()
  })

  it('accepts a Peer whose signal comes from a foreign realm (shape, not instanceof)', async () => {
    // The live failure this guards: `created.signal instanceof AbortSignal`
    // failed inside the Loader compartment even though the host's Peer was
    // perfect, so `peer` was undefined and EVERY session RPC answered
    // not-found. The gateway re-checks the brand in its own realm; this
    // layer checks only the observable surface.
    const { gateway, invoke } = fakeGateway(async () => ['s1'])
    const connection = fakeConnection()
    const foreignSignal = {
      aborted: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    // Deliberately not this realm's AbortSignal — the whole point of the fixture.
    expect(foreignSignal).not.toBeInstanceOf(AbortSignal)
    connection.createPeer.mockImplementationOnce(() => ({
      signal: foreignSignal,
      principal: { kind: 'owner' },
      interactions: 'answer',
    } as unknown as HostPeerLike))
    const { logger, warn } = fakeLogger()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: fakeWire(() => streamOf([READY])).stream },
      connection: connection.connection,
      logger,
    })

    expect(warn).not.toHaveBeenCalled()
    await expect(api.call(panelCall('session.list'))).resolves.toEqual({ ok: true, value: ['s1'] })
    expect(invoke).toHaveBeenCalledOnce()
    expect(invoke.mock.calls[0]![0]).toMatchObject({ peer: expect.objectContaining({ signal: foreignSignal }) })
  })

  it('still rejects a signal stub missing listener methods', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const connection = fakeConnection()
    connection.createPeer.mockImplementationOnce(() => ({
      // `aborted` alone is not enough: AbortSignal.any needs listeners.
      signal: { aborted: false },
      principal: { kind: 'owner' },
      interactions: 'answer',
    } as unknown as HostPeerLike))
    const { logger, warn } = fakeLogger()
    createHostApi({
      gateway: { ...gateway, wireStream: fakeWire(() => streamOf([READY])).stream },
      connection: connection.connection,
      logger,
    })
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]![0]).toContain('malformed Peer')
  })

  it('never subscribes to $events without the shared Fetch handler, logging info', async () => {
    // Without `createSharedFetchHandler` the adapter cannot settle a
    // waterfall, so it must not open `$events` at all: an unanswerable
    // question would wedge the host's waterfall queue.
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOfThenHang([READY]))
    const connection = fakeConnection({ withoutFetch: true })
    const { logger, info } = fakeLogger()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
      logger,
    })
    const controller = new AbortController()
    const collecting = collect(api.events(controller.signal))

    await waitFor(() => info.mock.calls.some((call) => String(call[0]).includes('question channel disabled')))
    expect(wire.open).not.toHaveBeenCalled()
    controller.abort()
    await expect(collecting).resolves.toEqual([])
  })

  it('opens the gateway-owned $events stream with {args:{}}, the shared Peer, and an empty uplink', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOfThenHang([READY]))
    const connection = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
    })
    const controller = new AbortController()
    const collecting = collect(api.events(controller.signal))

    await waitFor(() => wire.open.mock.calls.length === 1)
    const [endpoint, payload, uplink, peer, signal] = wire.open.mock.calls[0]!

    expect(endpoint).toBe('$events')
    expect(payload).toEqual({ args: {} })
    // NOTE (contract correction): the brief said the uplink is `undefined`,
    // but BOTH this implementation and the authoritative dsh-browser
    // `remote-host-api.ts` (L62-78) pass a REAL empty async iterable, because
    // gateway-owned endpoints call `source[Symbol.asyncIterator]()` on
    // teardown. That is what is asserted here.
    expect(uplink).toBeDefined()
    expect(typeof (uplink as AsyncIterable<unknown>)[Symbol.asyncIterator]).toBe('function')
    expect(peer).toBe(connection.peer)
    expect(signal).toBeInstanceOf(AbortSignal)

    controller.abort()
    await expect(collecting).resolves.toEqual([])
    // The Context that read `connection` owns the Peer; the adapter must not
    // close it by hand on any teardown path.
    expect(connection.createPeer).toHaveBeenCalledOnce()
    expect(connection.peer.dispose).not.toHaveBeenCalled()
    expect(connection.peer.controller.signal.aborted).toBe(false)
  })

  it('forwards a user-questions waterfall for an extension-owned session as a question card', async () => {
    const { gateway } = fakeGateway(async () => 's1')
    const questions = [{ id: 'q1', prompt: 'Which item?' }]
    const wire = fakeWire(() => streamOfThenHang([
      READY,
      {
        type: 'waterfall',
        event: 'user-questions/request',
        eventId: 'evt-1',
        agentId: 's1',
        request: { questions },
      },
    ]))
    const connection = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
    })
    // Drive the session through the bridge so the registry owns it; only
    // then does its waterfall become a panel card.
    await expect(api.call(panelCall('session.create', {}))).resolves.toEqual({ ok: true, value: 's1' })

    const frames = await take(api.events(new AbortController().signal), 1)

    expect(frames).toEqual([
      {
        rpcId: 'evt-1',
        method: 'question/requested',
        payload: { type: 'question/requested', sessionId: 's1', questions },
      },
    ])
    expect(connection.peer.dispose).not.toHaveBeenCalled()
  })

  it('ignores emit frames and turns a waterfall cancel into question/resolved', async () => {
    const { gateway } = fakeGateway(async () => 's1')
    const questions = [{ id: 'q1', prompt: 'Which item?' }]
    const wire = fakeWire(() => streamOfThenHang([
      READY,
      { type: 'emit', event: 'session/event', eventId: 'noise' },
      {
        type: 'waterfall',
        event: 'user-questions/request',
        eventId: 'evt-1',
        agentId: 's1',
        request: { questions },
      },
      { type: 'cancel', eventId: 'evt-1' },
    ]))
    const connection = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
    })
    await api.call(panelCall('session.create', {}))

    const frames = await take(api.events(new AbortController().signal), 2)

    expect(frames).toEqual([
      {
        rpcId: 'evt-1',
        method: 'question/requested',
        payload: { type: 'question/requested', sessionId: 's1', questions },
      },
      {
        rpcId: expect.stringMatching(/^evt-/),
        method: 'question/resolved',
        payload: { type: 'question/resolved', sessionId: 's1', questionRpcId: 'evt-1' },
      },
    ])
  })

  it('defers a waterfall the panel does not own through $events/result, emitting no frame', async () => {
    const { gateway } = fakeGateway(async () => 's1')
    const fetchDouble = scriptedFetch()
    const wire = fakeWire(() => streamOfThenHang([
      READY,
      // A Desktop-native session's question: the extension never drove it,
      // so the Desktop's own answerer keeps it (host answers {kind:'next'}).
      {
        type: 'waterfall',
        event: 'user-questions/request',
        eventId: 'evt-1',
        agentId: 'desktop-1',
        request: { questions: [{ id: 'q1', prompt: 'Pick' }] },
      },
    ]))
    const connection = fakeConnection({ fetchHandler: fetchDouble.handler })
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
    })
    await api.call(panelCall('session.create', {})) // owns 's1', not 'desktop-1'
    const controller = new AbortController()
    const collecting = collect(api.events(controller.signal))

    await waitFor(() => fetchDouble.fetch.mock.calls.length === 1)
    const [request, peer] = fetchDouble.fetch.mock.calls[0]!
    expect(peer).toBe(connection.peer)
    expect(request.method).toBe('POST')
    expect(request.url).toBe('http://dsh.internal/api/$events/result')
    const body = await request.clone().json() as {
      readonly type?: unknown
      readonly rpcId?: unknown
      readonly method?: unknown
      readonly payload?: unknown
    }
    expect(body.type).toBe('client-request')
    expect(body.method).toBe('$events/result')
    expect(typeof body.rpcId).toBe('string')
    expect(body.payload).toEqual({
      args: { clientId: 'c1', eventId: 'evt-1', outcome: { kind: 'next' } },
    })

    controller.abort()
    await expect(collecting).resolves.toEqual([])
    expect(connection.peer.dispose).not.toHaveBeenCalled()
  })

  it('propagates a first $events frame that is not a ready envelope', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([null]))
    const connection = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
    })

    // The BridgeServer's pump depends on this throw reaching its consumer.
    await expect(collect(api.events(SIGNAL))).rejects.toThrow('$events did not begin with ready')
    expect(connection.peer.dispose).not.toHaveBeenCalled()
  })

  it('propagates a malformed post-ready frame', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([READY, {}]))
    const connection = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
    })

    await expect(collect(api.events(SIGNAL))).rejects.toThrow('$events emitted an invalid frame')
  })

  it('propagates a malformed waterfall frame', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([READY, { type: 'waterfall', event: 'x' }]))
    const connection = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
    })

    await expect(collect(api.events(SIGNAL))).rejects.toThrow('$events emitted an invalid waterfall frame')
  })

  it('propagates a throw from the $events source to the consumer without swallowing it', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const failing: AsyncIterable<unknown> = {
      async *[Symbol.asyncIterator]() {
        yield READY
        throw new Error('source broke')
      },
    }
    const wire = fakeWire(() => failing)
    const connection = fakeConnection()
    const { logger, warn } = fakeLogger()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
      logger,
    })

    // BridgeServer's pump cannot keep running against a dead waterfall
    // subscription: the failure must surface (no warning-only swallow).
    await expect(collect(api.events(SIGNAL))).rejects.toThrow('source broke')
    expect(warn).not.toHaveBeenCalled()
    expect(connection.peer.dispose).not.toHaveBeenCalled()
  })

  it('propagates a $events open failure to the consumer', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOfThenHang([READY]))
    wire.open.mockImplementationOnce(() => { throw new Error('subscribe failed') })
    const connection = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
    })

    await expect(collect(api.events(SIGNAL))).rejects.toThrow('subscribe failed')
    expect(connection.peer.dispose).not.toHaveBeenCalled()
  })

  it('fails the consumer when $events ends without an abort, and never disposes the Peer', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([READY]))
    const connection = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
    })

    await expect(collect(api.events(SIGNAL))).rejects.toThrow('$events ended unexpectedly')
    expect(connection.peer.dispose).not.toHaveBeenCalled()
    expect(connection.peer.controller.signal.aborted).toBe(false)
  })

  it('terminates promptly on a mid-stream abort even when $events never yields', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => hangingStream())
    const connection = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
    })
    const controller = new AbortController()

    const collecting = collect(api.events(controller.signal))
    // Let the pump reach its first (permanently pending) next().
    await waitFor(() => wire.open.mock.calls.length === 1)
    const started = Date.now()
    controller.abort()

    await expect(collecting).resolves.toEqual([])
    expect(Date.now() - started).toBeLessThan(2_000)
    // Teardown must not wait on the stalled source, and must not hand-close
    // the Context-owned Peer.
    expect(connection.peer.dispose).not.toHaveBeenCalled()
  })

  it('yields nothing for an already-aborted caller signal and leaves the Peer alive', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOfThenHang([READY]))
    const connection = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: connection.connection,
    })
    const controller = new AbortController()
    controller.abort()

    await expect(collect(api.events(controller.signal))).resolves.toEqual([])
    // The adapter does not pre-check the signal before opening; the joined
    // signal handed to the gateway is already aborted, so it tears down.
    expect(wire.open).toHaveBeenCalledOnce()
    expect(wire.open.mock.calls[0]![4].aborted).toBe(true)
    expect(connection.createPeer).toHaveBeenCalledOnce()
    expect(connection.peer.dispose).not.toHaveBeenCalled()
  })

  it('never throws when the gateway itself is malformed', async () => {
    // A broken host composition must degrade to an empty stream, not a
    // rejected iteration that kills the BridgeServer event pump.
    const api = createHostApi({ gateway: undefined as unknown as HostGateway })
    await expect(collect(api.events(SIGNAL))).resolves.toEqual([])
  })
})

describe('respond', () => {
  /** A well-formed panel answer to a server event. */
  const RESULT: RespondResult = { ok: true, value: { approved: true } }

  it('returns not-pending when no event generation is running', async () => {
    const { gateway } = fakeGateway(async () => 'ok')
    const api = createHostApi({ gateway })

    await expect(api.respond('evt-1', RESULT, SIGNAL))
      .resolves.toEqual({ accepted: false, reason: 'not-pending' })
  })

  it('returns not-pending for an id no waterfall is waiting on, and again after it settles', async () => {
    const harness = await pendingQuestionHarness()
    expect(harness.first).toEqual({
      done: false,
      value: {
        rpcId: 'evt-1',
        method: 'question/requested',
        payload: {
          type: 'question/requested',
          sessionId: 's1',
          questions: [{ id: 'q1', prompt: 'Which item?' }],
        },
      },
    })

    await expect(harness.api.respond('nope', RESULT, SIGNAL))
      .resolves.toEqual({ accepted: false, reason: 'not-pending' })
    expect(harness.fetch.fetch).not.toHaveBeenCalled()

    await expect(harness.api.respond('evt-1', RESULT, SIGNAL)).resolves.toEqual({ accepted: true })
    await expect(harness.api.respond('evt-1', RESULT, SIGNAL))
      .resolves.toEqual({ accepted: false, reason: 'not-pending' })
    expect(harness.fetch.fetch).toHaveBeenCalledOnce()
    await harness.iterator.return?.()
  })

  it('delivers the answer through the shared Fetch handler to $events/result — never gateway.invoke', async () => {
    const harness = await pendingQuestionHarness()

    await expect(harness.api.respond('evt-1', RESULT, SIGNAL)).resolves.toEqual({ accepted: true })

    // The only gateway.invoke so far is the session.create that marked the
    // session panel-owned; responding is a Gateway-owned HTTP RPC.
    expect(harness.invoke).toHaveBeenCalledOnce()
    expect(harness.fetch.fetch).toHaveBeenCalledOnce()
    const [request, peer] = harness.fetch.fetch.mock.calls[0]!
    expect(peer).toBe(harness.connection.peer)
    expect(request.method).toBe('POST')
    expect(request.url).toBe('http://dsh.internal/api/$events/result')
    const body = await request.clone().json() as {
      readonly type?: unknown
      readonly rpcId?: unknown
      readonly method?: unknown
      readonly payload?: unknown
    }
    expect(body.type).toBe('client-request')
    expect(body.method).toBe('$events/result')
    expect(typeof body.rpcId).toBe('string')
    expect(body.payload).toEqual({
      args: { clientId: 'c1', eventId: 'evt-1', outcome: { kind: 'result', value: { approved: true } } },
    })
    expect(harness.warn).not.toHaveBeenCalled()
    await harness.iterator.return?.()
  })

  it('sends the inner `answer` object for an ask_user_question payload', async () => {
    const harness = await pendingQuestionHarness()
    const qa: RespondResult = {
      ok: true,
      value: { sessionId: 's1', answer: { answers: [{ id: 'q1', answer: 'Item A' }] } },
    }

    await expect(harness.api.respond('evt-1', qa, SIGNAL)).resolves.toEqual({ accepted: true })

    const request = harness.fetch.fetch.mock.calls[0]![0]
    const body = await request.clone().json() as { readonly payload?: unknown }
    expect(body.payload).toEqual({
      args: {
        clientId: 'c1',
        eventId: 'evt-1',
        outcome: { kind: 'result', value: { answers: [{ id: 'q1', answer: 'Item A' }] } },
      },
    })
    await harness.iterator.return?.()
  })

  it('serializes a rejected panel answer as a coded $events/result error', async () => {
    const harness = await pendingQuestionHarness()
    const failure: RespondResult = {
      ok: false,
      error: { code: 'rejected', message: 'user said no', details: { card: 1 } },
    }

    await expect(harness.api.respond('evt-1', failure, SIGNAL)).resolves.toEqual({ accepted: true })

    const request = harness.fetch.fetch.mock.calls[0]![0]
    const body = await request.clone().json() as { readonly payload?: unknown }
    expect(body.payload).toEqual({
      args: {
        clientId: 'c1',
        eventId: 'evt-1',
        outcome: {
          kind: 'rejected',
          error: { name: 'Error', message: 'user said no', code: 'rejected', details: { card: 1 } },
        },
      },
    })
    await harness.iterator.return?.()
  })

  it('rejects on a transport failure, warns, and un-settles so the panel can retry', async () => {
    const fetchDouble = scriptedFetch([
      () => ({ ok: false, error: { code: 'denied', message: 'host refused' } }),
    ])
    const harness = await pendingQuestionHarness(fetchDouble)

    // Unlike call()/events(), respond() MUST reject here: the BridgeServer
    // correlates the failure into respond.result so the panel keeps its card.
    await expect(harness.api.respond('evt-1', RESULT, SIGNAL)).rejects.toThrow('host refused')
    expect(harness.warn).toHaveBeenCalledOnce()
    expect(harness.warn.mock.calls[0]![0]).toContain('host refused')

    // The pending slot was released, so a retry re-sends instead of reading
    // as "settled elsewhere" and silently dropping the approval.
    await expect(harness.api.respond('evt-1', RESULT, SIGNAL)).resolves.toEqual({ accepted: true })
    expect(fetchDouble.fetch).toHaveBeenCalledTimes(2)
    await harness.iterator.return?.()
  })
})

describe('createOwnerPrincipal', () => {
  it('returns the owner principal every panel Peer speaks for, fresh each call', () => {
    const principal = createOwnerPrincipal()
    expect(principal).toEqual({ kind: 'owner' })
    // Each call returns an independent object so a host may freely decorate it.
    expect(principal).not.toBe(createOwnerPrincipal())
  })
})

describe('withAbort', () => {
  it('passes source values through in order', async () => {
    const controller = new AbortController()
    await expect(collect(withAbort(streamOf([1, 2, 3]), controller.signal))).resolves.toEqual([1, 2, 3])
  })

  it('finishes immediately when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const next = vi.fn((): Promise<IteratorResult<number>> =>
      // The explicit type argument keeps `done: false` from widening to
      // boolean, which would not satisfy IteratorYieldResult's `done?: false`.
      Promise.resolve<IteratorResult<number>>({ done: false, value: 1 }))
    const source: AsyncIterable<number> = { [Symbol.asyncIterator]: () => ({ next }) }

    await expect(collect(withAbort(source, controller.signal))).resolves.toEqual([])
    expect(next).not.toHaveBeenCalled()
  })

  it('abandons a pending next() when the signal aborts', async () => {
    const controller = new AbortController()
    const never = (): Promise<IteratorResult<number>> => new Promise<IteratorResult<number>>(() => {})
    const return_ = vi.fn(never)
    const source: AsyncIterable<number> = { [Symbol.asyncIterator]: () => ({ next: vi.fn(never), return: return_ }) }

    const collecting = collect(withAbort(source, controller.signal))
    await tick()
    controller.abort()

    await expect(collecting).resolves.toEqual([])
  })

  it('propagates a source rejection', async () => {
    const controller = new AbortController()
    const failing: AsyncIterable<number> = {
      async *[Symbol.asyncIterator]() {
        yield 1
        throw new Error('stream broke')
      },
    }
    await expect(collect(withAbort(failing, controller.signal))).rejects.toThrow('stream broke')
  })
})

describe('isRecordLike', () => {
  it('accepts plain objects and rejects null, arrays, and primitives', () => {
    expect(isRecordLike({})).toBe(true)
    expect(isRecordLike({ a: 1 })).toBe(true)
    expect(isRecordLike(null)).toBe(false)
    expect(isRecordLike(undefined)).toBe(false)
    expect(isRecordLike([])).toBe(false)
    expect(isRecordLike([1])).toBe(false)
    expect(isRecordLike('x')).toBe(false)
    expect(isRecordLike(3)).toBe(false)
    expect(isRecordLike(true)).toBe(false)
    expect(isRecordLike(() => 1)).toBe(false)
  })
})

describe('isAbortSignalLike', () => {
  it('accepts this realm AbortSignal and foreign-realm lookalikes', () => {
    expect(isAbortSignalLike(new AbortController().signal)).toBe(true)
    expect(isAbortSignalLike({
      aborted: false,
      addEventListener() {},
      removeEventListener() {},
    })).toBe(true)
  })

  it('rejects anything missing a listener surface or the aborted boolean', () => {
    expect(isAbortSignalLike(null)).toBe(false)
    expect(isAbortSignalLike(undefined)).toBe(false)
    expect(isAbortSignalLike({ aborted: false })).toBe(false)
    expect(isAbortSignalLike({ aborted: 0, addEventListener() {}, removeEventListener() {} })).toBe(false)
    expect(isAbortSignalLike({ aborted: false, addEventListener: 'x', removeEventListener() {} })).toBe(false)
    expect(isAbortSignalLike([])).toBe(false)
    expect(isAbortSignalLike('signal')).toBe(false)
  })
})

describe('extractDetails', () => {
  it('takes a non-null object details field', () => {
    const details = { x: 1 }
    expect(extractDetails({ details })).toBe(details)
  })

  it('falls back to {} for missing, null, array, or primitive details', () => {
    expect(extractDetails({})).toEqual({})
    expect(extractDetails({ details: null })).toEqual({})
    expect(extractDetails({ details: [1, 2] })).toEqual({})
    expect(extractDetails({ details: 'text' })).toEqual({})
    expect(extractDetails({ details: 0 })).toEqual({})
    expect(extractDetails(undefined)).toEqual({})
    expect(extractDetails('boom')).toEqual({})
  })
})
