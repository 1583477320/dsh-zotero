/**
 * Unit tests for the DSH gateway adapter the BridgeServer drives panel RPCs
 * with (Task P2).
 *
 * host-api.ts deliberately imports NO `@deepseek-ai/*` gateway package: its
 * contract with `typertGateway`/`connection` is structural so the plugin can
 * load on hosts whose composition omits the gateway. Every double below is
 * therefore a hand-built plain object with a fully typed `vi.fn` spy — the
 * same duck-typed shape production code passes in.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { PANEL_RPC_METHODS } from './protocol.ts'
import type { RespondResult } from './protocol.ts'
import {
  createHostApi,
  createLoopbackPrincipal,
  extractDetails,
  isRecordLike,
  normalizeEvent,
  withAbort,
} from './host-api.ts'
import type {
  GatewayInvokeRequest,
  HostApiOptions,
  HostConnection,
  HostGateway,
  HostLogger,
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

/** A peer factory spy. */
type CreatePeerMock = Mock<(options: HostPeerOptions) => unknown>

/** A peer close spy. */
type CloseMock = Mock<() => Promise<void>>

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

/** An async iterable whose `next()` never settles (a stalled gateway stream). */
function hangingStream(): AsyncIterable<unknown> {
  const never = (): Promise<IteratorResult<unknown>> => new Promise<IteratorResult<unknown>>(() => {})
  return {
    [Symbol.asyncIterator]() {
      return { next: vi.fn(never), return: vi.fn(never) }
    },
  }
}

/** Connection double: structural connection, peer factory spy, and the peer it returns. */
interface ConnectionDouble {
  connection: HostConnection
  createPeer: CreatePeerMock
  peer: { close: CloseMock }
  close: CloseMock
}

/** Build a connection whose `createPeer` always returns the same closable peer. */
function fakeConnection(): ConnectionDouble {
  const close = vi.fn(async () => {}) as CloseMock
  const peer = { close }
  const createPeer = vi.fn((_options: HostPeerOptions): unknown => peer)
  return { connection: { createPeer }, createPeer, peer, close }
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

/** Yield for a macrotask so a just-started generator reaches its first `next()`. */
function tick(ms = 5): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/** A panel call shape used across the call() suite. */
const SIGNAL = new AbortController().signal

/** One panel-originated RPC call. */
function panelCall(method: string, payload: unknown = {}): HostRpcCall {
  return { rpcId: 'req-1', method, payload, signal: SIGNAL }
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
})

describe('call', () => {
  it('invokes the gateway once for a whitelisted method with payload under BOTH params and payload', async () => {
    const payload = { sessionId: 's1', text: 'hello' }
    const { gateway, invoke } = fakeGateway(async () => 'raw-value')
    const api = createHostApi({ gateway })

    const call = {
      rpcId: 'r1',
      method: 'session.prompt',
      payload,
      signal: SIGNAL,
    }
    const result = await api.call(call)

    expect(invoke).toHaveBeenCalledOnce()
    // rc.1's InvokeRemoteRequest spelling is uncertain (`params` vs `payload`);
    // the adapter sends the same value under both keys.
    expect(invoke).toHaveBeenCalledWith({
      method: 'session.prompt',
      params: payload,
      payload,
      signal: SIGNAL,
    })
    expect(result).toEqual({ ok: true, value: 'raw-value' })
  })

  it('wraps a raw gateway result as { ok: true, value }', async () => {
    const { gateway } = fakeGateway(async () => 42)
    const api = createHostApi({ gateway })
    await expect(api.call(panelCall('session.list'))).resolves.toEqual({ ok: true, value: 42 })
  })

  it('passes an { ok: true, value } gateway result through unchanged', async () => {
    const shaped = { ok: true, value: 42 }
    const { gateway } = fakeGateway(async () => shaped)
    const api = createHostApi({ gateway })
    await expect(api.call(panelCall('session.state'))).resolves.toEqual({ ok: true, value: 42 })
  })

  it('passes an { ok: false, error } gateway result through, defaulting missing details to {}', async () => {
    const { gateway } = fakeGateway(async () => ({ ok: false, error: { code: 'denied', message: 'nope' } }))
    const api = createHostApi({ gateway })
    // HostRpcFailure.details is required, so a gateway error that omits it is
    // normalized to an empty details object rather than rejected.
    await expect(api.call(panelCall('session.cancel')))
      .resolves.toEqual({ ok: false, error: { code: 'denied', message: 'nope', details: {} } })
  })

  it('preserves details on an { ok: false, error } gateway result', async () => {
    const { gateway } = fakeGateway(async () => ({
      ok: false,
      error: { code: 'denied', message: 'nope', details: { field: 'sessionId' } },
    }))
    const api = createHostApi({ gateway })
    await expect(api.call(panelCall('session.create')))
      .resolves.toEqual({ ok: false, error: { code: 'denied', message: 'nope', details: { field: 'sessionId' } } })
  })

  it('normalizes a thrown RPC-shaped error, keeping its details', async () => {
    const { gateway } = fakeGateway((): Promise<unknown> => {
      throw { code: 'denied', message: 'no', details: { x: 1 } }
    })
    const api = createHostApi({ gateway })
    await expect(api.call(panelCall('session.prompt')))
      .resolves.toEqual({ ok: false, error: { code: 'denied', message: 'no', details: { x: 1 } } })
  })

  it('defaults details to {} for a thrown RPC-shaped error without details', async () => {
    const { gateway } = fakeGateway((): Promise<unknown> => {
      throw { code: 'denied', message: 'no' }
    })
    const api = createHostApi({ gateway })
    await expect(api.call(panelCall('session.prompt')))
      .resolves.toEqual({ ok: false, error: { code: 'denied', message: 'no', details: {} } })
  })

  it('maps a thrown Error to an internal failure', async () => {
    const { gateway } = fakeGateway((): Promise<unknown> => { throw new Error('boom') })
    const api = createHostApi({ gateway })
    await expect(api.call(panelCall('web.advertisedUrl')))
      .resolves.toEqual({ ok: false, error: { code: 'internal', message: 'boom', details: {} } })
  })

  it('maps a thrown primitive to an internal failure with String(error)', async () => {
    const { gateway } = fakeGateway((): Promise<unknown> => { throw 'kaboom' })
    const api = createHostApi({ gateway })
    await expect(api.call(panelCall('session.history')))
      .resolves.toEqual({ ok: false, error: { code: 'internal', message: 'kaboom', details: {} } })
  })

  it('rejects a non-whitelisted method without touching the gateway', async () => {
    const { gateway, invoke } = fakeGateway(async () => 'should-not-run')
    const api = createHostApi({ gateway })

    const result = await api.call(panelCall('session.delete'))

    expect(invoke).not.toHaveBeenCalled()
    expect(result).toEqual({
      ok: false,
      error: {
        code: 'not-found',
        message: 'session.delete is unavailable',
        details: { method: 'session.delete' },
      },
    })
  })

  it('admits every method in the panel whitelist', async () => {
    const { gateway, invoke } = fakeGateway(async () => 'ok')
    const api = createHostApi({ gateway })
    const payload = { marker: true }

    for (const method of PANEL_RPC_METHODS) {
      const result = await api.call(panelCall(method, payload))
      expect(result).toEqual({ ok: true, value: 'ok' })
    }

    expect(invoke).toHaveBeenCalledTimes(PANEL_RPC_METHODS.length)
    // `mock.calls` holds one argument array per call; the request is arg 0.
    const invokedMethods = invoke.mock.calls.map((args) => args[0]?.method)
    expect(invokedMethods).toEqual([...PANEL_RPC_METHODS])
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
      // Pass the whole double (it is a valid HostApiOptions): unwrapping
      // `.gateway` would drop the gateway entirely and a `toBeDefined()`
      // assertion would pass vacuously without exercising the fake.
      const double = fakeGateway(impl)
      const api = createHostApi(double)
      await expect(api.call(panelCall('session.list'))).resolves.toMatchObject({ ok: false })
      expect(double.invoke).toHaveBeenCalledOnce()
    }
    // A gateway missing `invoke` entirely must degrade to an internal failure,
    // not a TypeError escaping to the BridgeServer.
    await expect(createHostApi({ gateway: {} as HostGateway }).call(panelCall('session.list')))
      .resolves.toEqual({ ok: false, error: { code: 'internal', message: expect.any(String), details: {} } })
  })
})

describe('events', () => {
  it('yields an empty stream when the gateway has no wireStream', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const { logger, info } = fakeLogger()
    const api = createHostApi({ gateway, logger })

    await expect(collect(api.events(SIGNAL))).resolves.toEqual([])
    expect(info).toHaveBeenCalledOnce()
  })

  it('yields an empty stream when there is no connection', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([{ rpcId: 'r', method: 'm', payload: null }]))
    const { logger, info } = fakeLogger()
    const api = createHostApi({ gateway: { ...gateway, wireStream: wire.stream }, logger })

    await expect(collect(api.events(SIGNAL))).resolves.toEqual([])
    expect(wire.open).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledOnce()
  })

  it('returns an empty stream when createPeer throws, logging a warning', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([]))
    const conn = fakeConnection()
    conn.createPeer.mockImplementationOnce(() => { throw new Error('no peer') })
    const { logger, warn } = fakeLogger()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: conn.connection,
      logger,
    })

    await expect(collect(api.events(SIGNAL))).resolves.toEqual([])
    expect(warn).toHaveBeenCalledOnce()
    expect(wire.open).not.toHaveBeenCalled()
  })

  it('passes a loopback principal and answer interactions to createPeer', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([]))
    const conn = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: conn.connection,
    })

    await collect(api.events(SIGNAL))

    expect(conn.createPeer).toHaveBeenCalledOnce()
    expect(conn.createPeer).toHaveBeenCalledWith({
      principal: createLoopbackPrincipal(),
      interactions: 'answer',
    })
  })

  it('uses a caller-supplied principal when one is provided', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([]))
    const conn = fakeConnection()
    const principal = { subject: 'custom' }
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: conn.connection,
      principal,
    })

    await collect(api.events(SIGNAL))

    expect(conn.createPeer).toHaveBeenCalledWith({ principal, interactions: 'answer' })
  })

  it('subscribes on /panel with the method whitelist and yields nothing on open failure', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([]))
    wire.open.mockImplementationOnce(() => { throw new Error('subscribe failed') })
    const conn = fakeConnection()
    const { logger, warn } = fakeLogger()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: conn.connection,
      logger,
    })

    await expect(collect(api.events(SIGNAL))).resolves.toEqual([])
    expect(warn).toHaveBeenCalledOnce()
    // The failed subscription still tears the peer down.
    expect(conn.close).toHaveBeenCalledOnce()
  })

  it('opens the stream with the endpoint, advertised methods, undefined uplink, peer, and signal', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([]))
    const conn = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: conn.connection,
    })

    await collect(api.events(SIGNAL))

    expect(wire.open).toHaveBeenCalledOnce()
    expect(wire.open).toHaveBeenCalledWith(
      '/panel',
      { methods: PANEL_RPC_METHODS },
      undefined,
      conn.peer,
      SIGNAL,
    )
  })

  it('normalizes direct, { frame }, and { event } source shapes in order', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([
      { rpcId: 'r1', method: 'session.prompt', payload: { delta: 'a' } },
      { frame: { rpcId: 'r2', method: 'session.prompt', payload: { delta: 'b' } } },
      { event: { rpcId: 'r3', method: 'approval.requested', payload: { id: 1 } } },
    ]))
    const conn = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: conn.connection,
    })

    await expect(collect(api.events(SIGNAL))).resolves.toEqual([
      { rpcId: 'r1', method: 'session.prompt', payload: { delta: 'a' } },
      { rpcId: 'r2', method: 'session.prompt', payload: { delta: 'b' } },
      { rpcId: 'r3', method: 'approval.requested', payload: { id: 1 } },
    ])
  })

  it('closes the peer when the source finishes normally', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([{ rpcId: 'r1', method: 'm', payload: 0 }]))
    const conn = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: conn.connection,
    })

    await collect(api.events(SIGNAL))

    expect(conn.close).toHaveBeenCalledOnce()
  })

  it('subscribes nothing and still closes the peer when already aborted', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => streamOf([{ rpcId: 'r1', method: 'm', payload: 0 }]))
    const conn = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: conn.connection,
    })
    const controller = new AbortController()
    controller.abort()

    await expect(collect(api.events(controller.signal))).resolves.toEqual([])
    expect(wire.open).not.toHaveBeenCalled()
    expect(conn.close).toHaveBeenCalledOnce()
  })

  it('terminates promptly on a mid-stream abort even when the source never yields', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const wire = fakeWire(() => hangingStream())
    const conn = fakeConnection()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: conn.connection,
    })
    const controller = new AbortController()

    const collecting = collect(api.events(controller.signal))
    // Let the pump reach its first (permanently pending) next().
    await tick()
    const started = Date.now()
    controller.abort()

    await expect(collecting).resolves.toEqual([])
    expect(Date.now() - started).toBeLessThan(2_000)
    // Teardown must not wait on the stalled source.
    expect(conn.close).toHaveBeenCalledOnce()
  })

  it('skips malformed items and warns once after 101 consecutive invalid frames', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const invalid = [null, undefined, 'text', 7, [], {}, { rpcId: 'only' }, { method: 'only' }]
    const items: unknown[] = []
    while (items.length < 101) items.push(invalid[items.length % invalid.length] as unknown)
    const wire = fakeWire(() => streamOf(items))
    const conn = fakeConnection()
    const { logger, warn } = fakeLogger()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: conn.connection,
      logger,
    })

    await expect(collect(api.events(SIGNAL))).resolves.toEqual([])
    // Exactly one warning despite 101 bad frames: the streak counter resets so
    // a hostile source cannot flood the log.
    expect(warn).toHaveBeenCalledOnce()
  })

  it('resets the invalid-streak counter after a valid frame', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const valid = { rpcId: 'r1', method: 'm', payload: 1 }
    const items = [null, valid, 'bad', valid, ...Array.from({ length: 101 }, () => 'bad')]
    const wire = fakeWire(() => streamOf(items))
    const conn = fakeConnection()
    const { logger, warn } = fakeLogger()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: conn.connection,
      logger,
    })

    const frames = await collect(api.events(SIGNAL))

    expect(frames).toEqual([
      { rpcId: 'r1', method: 'm', payload: 1 },
      { rpcId: 'r1', method: 'm', payload: 1 },
    ])
    expect(warn).toHaveBeenCalledOnce()
  })

  it('ends the stream with a warning when the source rejects', async () => {
    const { gateway } = fakeGateway(async () => undefined)
    const failing: AsyncIterable<unknown> = {
      async *[Symbol.asyncIterator]() {
        yield { rpcId: 'r1', method: 'm', payload: 0 }
        throw new Error('source broke')
      },
    }
    const wire = fakeWire(() => failing)
    const conn = fakeConnection()
    const { logger, warn } = fakeLogger()
    const api = createHostApi({
      gateway: { ...gateway, wireStream: wire.stream },
      connection: conn.connection,
      logger,
    })

    await expect(collect(api.events(SIGNAL))).resolves.toEqual([
      { rpcId: 'r1', method: 'm', payload: 0 },
    ])
    expect(warn).toHaveBeenCalledOnce()
    expect(conn.close).toHaveBeenCalledOnce()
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

  it('routes the answer through the gateway with rpcId and result under both params and payload', async () => {
    const body = { rpcId: 'evt-1', result: RESULT }
    const { gateway, invoke } = fakeGateway(async () => ({ delivered: true }))
    const api = createHostApi({ gateway })

    await expect(api.respond('evt-1', RESULT, SIGNAL)).resolves.toEqual({ delivered: true })

    expect(invoke).toHaveBeenCalledOnce()
    expect(invoke).toHaveBeenCalledWith({
      method: 'session/respond',
      params: body,
      payload: body,
      signal: SIGNAL,
    })
  })

  it('returns an unavailable fallback when the gateway reports not-found, logging a warning', async () => {
    const { gateway, invoke } = fakeGateway((): Promise<unknown> => {
      throw { code: 'not-found', message: 'no such method' }
    })
    const { logger, warn } = fakeLogger()
    const api = createHostApi({ gateway, logger })

    await expect(api.respond('evt-1', RESULT, SIGNAL))
      .resolves.toEqual({ accepted: false, reason: 'unavailable' })
    expect(warn).toHaveBeenCalledOnce()
    expect(invoke).toHaveBeenCalledOnce()
  })

  it('returns the gateway message for any other failure', async () => {
    const { gateway } = fakeGateway((): Promise<unknown> => { throw new Error('gateway down') })
    const { logger, warn } = fakeLogger()
    const api = createHostApi({ gateway, logger })

    await expect(api.respond('evt-1', RESULT, SIGNAL))
      .resolves.toEqual({ accepted: false, reason: 'gateway down' })
    expect(warn).toHaveBeenCalledOnce()
  })

  it('never rejects, whatever the gateway does', async () => {
    const failure: RespondResult = {
      ok: false,
      error: { code: 'rejected', message: 'user said no', details: {} },
    }
    const fakes: Array<(request: GatewayInvokeRequest) => Promise<unknown>> = [
      (): Promise<unknown> => { throw new Error('sync') },
      (): Promise<unknown> => Promise.reject('nope'),
      (): Promise<unknown> => { throw { code: 'timeout', message: 'slow' } },
      (): Promise<unknown> => { throw 0 },
    ]
    for (const impl of fakes) {
      const double = fakeGateway(impl)
      const api = createHostApi(double)
      await expect(api.respond('evt-1', failure, SIGNAL)).resolves.toMatchObject({ accepted: false })
      expect(double.invoke).toHaveBeenCalledOnce()
    }
    // Missing `invoke` degrades to a fallback rather than a TypeError.
    await expect(createHostApi({ gateway: {} as HostGateway }).respond('evt-1', RESULT, SIGNAL))
      .resolves.toEqual({ accepted: false, reason: expect.any(String) })
  })
})

describe('createLoopbackPrincipal', () => {
  it('returns the documented duck-typed placeholder shape', () => {
    const principal = createLoopbackPrincipal()
    expect(principal).toEqual({
      type: 'loopback',
      authority: '127.0.0.1',
      kind: 'local',
      isLoopback: true,
    })
    // Each call returns an independent object so a host may freely decorate it.
    expect(principal).not.toBe(createLoopbackPrincipal())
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

describe('normalizeEvent', () => {
  const direct = { rpcId: 'r1', method: 'm', payload: { a: 1 } }

  it('accepts the direct host event shape', () => {
    expect(normalizeEvent(direct)).toEqual(direct)
  })

  it('unwraps { frame } and { event } envelopes', () => {
    expect(normalizeEvent({ frame: direct })).toEqual(direct)
    expect(normalizeEvent({ event: direct })).toEqual(direct)
  })

  it('prefers frame over event and falls back to event when frame is malformed', () => {
    const other = { rpcId: 'r2', method: 'n', payload: null }
    expect(normalizeEvent({ frame: direct, event: other })).toEqual(direct)
    expect(normalizeEvent({ frame: 'bad', event: other })).toEqual(other)
  })

  it('rejects malformed and non-object items', () => {
    expect(normalizeEvent(undefined)).toBeUndefined()
    expect(normalizeEvent(null)).toBeUndefined()
    expect(normalizeEvent('frame')).toBeUndefined()
    expect(normalizeEvent(5)).toBeUndefined()
    expect(normalizeEvent({})).toBeUndefined()
    expect(normalizeEvent({ rpcId: 'r1' })).toBeUndefined()
    expect(normalizeEvent({ rpcId: 'r1', method: 'm' })).toBeUndefined() // no payload key
    expect(normalizeEvent({ rpcId: 1, method: 'm', payload: null })).toBeUndefined()
    expect(normalizeEvent({ rpcId: 'r1', method: 2, payload: null })).toBeUndefined()
    expect(normalizeEvent({ frame: { rpcId: 'r1' } })).toBeUndefined()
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
