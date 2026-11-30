/**
 * Structural adapter between the BridgeServer's side-panel RPC surface and the
 * DSH host's `typertGateway`/`connection` services (Task P2 of the chat side
 * panel plan).
 *
 * The module is deliberately dependency-free apart from
 * {@link RespondResult}, {@link PANEL_RPC_METHODS}, and
 * {@link isPanelRpcMethod} in {@link ./protocol}: it imports NO
 * `@deepseek-ai/dsh-api-gateway` package, so the plugin stays loadable on a
 * host whose composition omits the gateway (the tool-dispatch path keeps
 * working there). Every collaborator is therefore duck-typed through the
 * small interfaces below.
 *
 * No gateway interaction may throw into the BridgeServer: a rejected
 * `call()` would be answered with a protocol error and close the panel's
 * socket, and a rejected `events()` iteration would kill the server-push
 * pump. Both paths normalize failures into values; `respond()` degrades to
 * `{ accepted: false }` so the panel never sees a crash.
 *
 * DSH rc.1's gateway surface was verified live (`invoke`, `stream`,
 * `wireStream.open(endpoint, payload, uplink, peer, signal)`,
 * `connection.createPeer({ principal, interactions })`) but its TypeScript
 * spellings are not committed here, so three shapes are hedged:
 *
 * - `invoke` receives the same value under BOTH `params` (Cordis) and
 *   `payload` (browser-bridge spelling) — see {@link GatewayInvokeRequest}.
 * - The event subscription passes a literal `/panel` endpoint and probes the
 *   five-argument `wireStream.open` form, accepting the iterable directly or
 *   a promise of it.
 * - A panel answer routes through a single `session/respond` invoke; if rc
 *   names it differently the `not-found` degrade is logged once.
 *
 * @module
 */

import { PANEL_RPC_METHODS, isPanelRpcMethod } from './protocol.ts'
import type { RespondResult } from './protocol.ts'

/** One panel-originated RPC call the BridgeServer forwards to the host. */
export interface HostRpcCall {
  /** Correlation id minted by the panel; the BridgeServer echoes it. */
  readonly rpcId: string
  /** Gateway method name; must be in the panel whitelist. */
  readonly method: string
  /** Method arguments, passed through untouched. */
  readonly payload: unknown
  /** Aborted when the panel's connection or the call itself is cancelled. */
  readonly signal: AbortSignal
}

/** One host failure: stable machine code, human text, structured detail. */
export interface HostRpcFailure {
  /** Machine-readable kind (`not-found`, `internal`, or a host code). */
  readonly code: string
  /** Human text shown to the panel. */
  readonly message: string
  /** Structured payload; never `undefined` (defaults to `{}`). */
  readonly details: object
}

/** Outcome of a host RPC call: a value, or a machine-readable failure. */
export type HostRpcResult<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HostRpcFailure }

/** A server-push frame the panel must display or answer (approval card, delta). */
export interface HostEventFrame {
  /** Id the panel echoes in its `respond` frame. */
  readonly rpcId: string
  /** Event kind, mirroring the RPC vocabulary (`session.prompt`, ...). */
  readonly method: string
  /** Event body; any JSON value. */
  readonly payload: unknown
}

/**
 * Request handed to `typertGateway.invoke`.
 *
 * The payload is repeated under both `params` (Cordis `Service.invoke`
 * spelling) and `payload` (browser-bridge spelling). rc.1's
 * `InvokeRemoteRequest` type is not imported here and its exact field name
 * has differed between surfaces, so sending both is harmless insurance: a
 * host that reads only one ignores the other.
 */
export interface GatewayInvokeRequest {
  /** Gateway method name. */
  readonly method: string
  /** Method arguments (Cordis spelling). */
  readonly params?: unknown
  /** Method arguments (browser-bridge spelling). */
  readonly payload?: unknown
  /** Caller's abort signal. */
  readonly signal?: AbortSignal
}

/** Structural subset of `typertGateway` the adapter uses. */
export interface HostGateway {
  /**
   * Invoke one remote method.
   * @param request - method plus arguments.
   * @returns the host's answer, in any shape; the adapter normalizes it.
   */
  invoke(request: GatewayInvokeRequest): Promise<unknown>
  /**
   * Optional raw stream handle; present on rc.1 but unused by the panel
   * adapter (server-push uses {@link HostWireStream}).
   */
  stream?(request: GatewayInvokeRequest): Promise<AsyncIterable<unknown>>
  /** Wire-level subscription used for server-push event frames. */
  readonly wireStream?: HostWireStream
}

/**
 * Structural subset of `gateway.wireStream`.
 *
 * `open` returns the iterable directly in the verified rc.1 surface; a
 * promise of it is also accepted because intermediate builds wrapped it.
 */
export interface HostWireStream {
  /**
   * Subscribe to host events.
   * @param endpoint - subscription endpoint (the adapter uses `'/panel'`).
   * @param payload - subscription body (advertised method names).
   * @param uplink - optional uplink stream; the adapter passes `undefined`.
   * @param peer - peer scope created by `connection.createPeer`.
   * @param signal - aborted to tear the subscription down.
   * @returns the event source, or a promise of it.
   */
  open(
    endpoint: unknown,
    payload: unknown,
    uplink: unknown,
    peer: unknown,
    signal: AbortSignal,
  ): AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>
  /**
   * Ask the gateway to describe a stream failure as a wire value.
   * @param error - failure to classify.
   * @returns the gateway's representation; unused but part of the surface.
   */
  failure(error: unknown): unknown
}

/** Arguments passed to `connection.createPeer`. */
export interface HostPeerOptions {
  /** Caller identity; a duck-typed placeholder on rc.1. */
  readonly principal: unknown
  /** Whether the peer may answer host interaction requests. */
  readonly interactions: 'answer' | 'none'
}

/** Structural subset of the `connection` service. */
export interface HostConnection {
  /**
   * Create the peer scope handed to `wireStream.open`.
   *
   * Optional because a host composition may expose `connection` without a
   * factory; the adapter then yields an empty event stream.
   * @param options - principal and interaction mode.
   * @returns the peer (opaque; cleanup probes `close`/`dispose`).
   */
  readonly createPeer?: (options: HostPeerOptions) => unknown
}

/** Minimal logger surface; quieter than the Cordis logger on purpose. */
export interface HostLogger {
  /**
   * Log a recoverable failure (peer/subscribe/respond errors).
   * @param message - one-line description.
   */
  warn(message: string): void
  /**
   * Optional informational line (e.g. event stream unavailable).
   * @param message - one-line description.
   */
  info?(message: string): void
}

/** Dependencies {@link createHostApi} binds into a {@link HostApi}. */
export interface HostApiOptions {
  /** The host gateway; may be structurally incomplete on reduced hosts. */
  readonly gateway: HostGateway
  /** Connection service used to create the event peer; may be absent. */
  readonly connection?: HostConnection
  /** Optional logger; without one the adapter stays silent. */
  readonly logger?: HostLogger
  /**
   * Optional pre-built principal. When absent (or `null`) a minimal
   * {@link createLoopbackPrincipal} placeholder is used; because rc.1's
   * `Principal` type is unknown this is a duck-typed best effort and the
   * `createPeer` call is wrapped so a wrong shape degrades gracefully.
   */
  readonly principal?: unknown
}

/** The BridgeServer's handle on the host for panel RPCs. */
export interface HostApi {
  /**
   * Run one whitelisted panel RPC against the host.
   *
   * Never rejects: unknown methods become `not-found`, gateway throws become
   * `internal` (or their own code), and a malformed host degrades the same
   * way.
   * @param call - method, payload, correlation id, and abort signal.
   * @returns the normalized outcome.
   */
  call(call: HostRpcCall): Promise<HostRpcResult>
  /**
   * Server-push event stream for the panel.
   *
   * Empty when the host has no `wireStream` or `connection.createPeer`.
   * Terminates on abort even if the gateway source never yields, and always
   * disposes the peer it created.
   * @param signal - aborted to stop the pump.
   * @returns normalized host event frames.
   */
  events(signal: AbortSignal): AsyncIterable<HostEventFrame>
  /**
   * Deliver the panel's answer to a host `event` frame.
   *
   * Never rejects: any gateway failure becomes `{ accepted: false }` so the
   * panel never observes a crash while acknowledging an approval card.
   * @param rpcId - id of the event being answered.
   * @param result - the panel's answer.
   * @param signal - aborted if the connection drops mid-delivery.
   * @returns the gateway's answer, or a fallback object.
   */
  respond(rpcId: string, result: RespondResult, signal: AbortSignal): Promise<unknown>
}

/**
 * Gateway method used to route a panel event answer back to the host.
 *
 * The exact name is rc-dependent (`session/respond` in the verified surface);
 * a `not-found` from any other spelling degrades to `{ accepted: false }`
 * rather than propagating.
 */
const RESPOND_METHOD = 'session/respond'

/**
 * Number of consecutive malformed stream items before a single warning.
 *
 * The streak counter resets on every valid frame, so a hostile or chatty
 * source cannot flood the log: one warning per streak of bad items.
 */
const INVALID_EVENT_WARN_THRESHOLD = 101

/** Sentinel: an iterator step was abandoned because its signal aborted. */
const ABORTED = Symbol('host-api.aborted')

/**
 * Type guard for the adapter's duck-typing unit: a non-null, non-array
 * object record. Arrays are excluded so `Array.isArray` checks downstream
 * are never needed.
 * @param value - candidate value.
 * @returns true for plain object records.
 */
export function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Extract a thrown error's `details` object.
 *
 * Only a non-null, non-array object counts; a missing, `null`, array, or
 * primitive `details` field yields `{}` so {@link HostRpcFailure.details} is
 * always a usable object.
 * @param error - thrown value (record or otherwise).
 * @returns the details object, or `{}`.
 */
export function extractDetails(error: unknown): object {
  if (!isRecordLike(error)) return {}
  const details = error.details
  return isRecordLike(details) ? details : {}
}

/**
 * Build the duck-typed principal placeholder used for the event peer.
 *
 * rc.1's `Principal` type is unknown, so this is a plausible local shape
 * (`type`/`authority`/`kind`/`isLoopback`) rather than a typed value. The
 * `connection.createPeer` call that consumes it is wrapped in try/catch, so
 * a stricter host rejects the shape once and the adapter logs a warning and
 * yields an empty stream instead of crashing.
 * @returns a fresh loopback principal placeholder.
 */
export function createLoopbackPrincipal(): {
  readonly type: 'loopback'
  readonly authority: '127.0.0.1'
  readonly kind: 'local'
  readonly isLoopback: true
} {
  return { type: 'loopback', authority: '127.0.0.1', kind: 'local', isLoopback: true }
}

/**
 * Normalize one gateway stream item into a panel event frame.
 *
 * rc.1 may deliver the frame directly or wrapped in a `{ frame }` or
 * `{ event }` envelope; `frame` is preferred over `event`. Anything else —
 * primitives, arrays, partial frames missing the `payload` key — returns
 * `undefined` so the BridgeServer never forwards a malformed `event` frame.
 * @param item - raw item from the gateway stream.
 * @returns the normalized frame, or `undefined` when the item is unusable.
 */
export function normalizeEvent(item: unknown): HostEventFrame | undefined {
  if (!isRecordLike(item)) return undefined
  const direct = asEventFrame(item)
  if (direct !== undefined) return direct
  return asEventFrame(item.frame) ?? asEventFrame(item.event)
}

/**
 * Race an async iterable's iteration against an abort signal.
 *
 * Every pending `next()` is raced against the signal, so a source parked in
 * a `next()` that never settles still lets the consumer stop. When the race
 * aborts, the pending step is abandoned and the source iterator is asked to
 * wind down without waiting (a `return()` queued behind a stalled `next()`
 * would otherwise hang teardown).
 * @param iterable - source to read.
 * @param signal - abort signal.
 * @returns an iterable with the same values and abort racing.
 */
export async function* withAbort<T>(iterable: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T> {
  const iterator = iterable[Symbol.asyncIterator]()
  try {
    while (!signal.aborted) {
      const step = await raceAbort(iterator.next(), signal)
      if (step === ABORTED) break
      if (step.done === true) break
      yield step.value
    }
  } finally {
    disposeIterator(iterator)
  }
}

/**
 * Build the host adapter the BridgeServer drives panel RPCs with.
 *
 * Options are read once at construction, so later mutation of the options
 * object cannot change an in-flight event pump. The returned object is a
 * plain structural `HostApi`; no gateway package is required to call it.
 * @param options - gateway, optional connection/logger/principal.
 * @returns the bound adapter.
 */
export function createHostApi(options: HostApiOptions): HostApi {
  const gateway = options.gateway
  const connection = options.connection
  const logger = options.logger
  const principal = options.principal ?? createLoopbackPrincipal()

  /** The panel event pump; work is deferred until the caller iterates. */
  async function* eventFrames(signal: AbortSignal) {
    const wireStream = readWireStream(gateway)
    const createPeer = readCreatePeer(connection)
    if (wireStream === undefined || createPeer === undefined) {
      logger?.info?.('dsh-zotero: panel event stream unavailable (host has no wireStream/connection)')
      return
    }

    let peer: unknown
    try {
      peer = createPeer({ principal, interactions: 'answer' })
    } catch (error) {
      logger?.warn(`dsh-zotero: could not create panel event peer: ${unexpectedMessage(error)}`)
      return
    }

    try {
      // A pre-aborted signal must not open a subscription, but the peer was
      // already created, so the finally below still closes it.
      if (signal.aborted) return
      let source: AsyncIterable<unknown>
      try {
        // rc.1's open() signature is verified as
        // (endpoint, payload, uplink, peer, signal); the literal endpoint and
        // advertised method list let the host scope the subscription.
        source = await wireStream.open('/panel', { methods: PANEL_RPC_METHODS }, undefined, peer, signal)
      } catch (error) {
        logger?.warn(`dsh-zotero: could not subscribe to panel events: ${unexpectedMessage(error)}`)
        return
      }

      const iterator = withAbort(source, signal)[Symbol.asyncIterator]()
      let invalidStreak = 0
      try {
        while (true) {
          // Only the source's next() is caught here: an error thrown by the
          // consumer at `yield` must propagate so the BridgeServer learns its
          // send failed, while still running both cleanup layers.
          let step: IteratorResult<unknown>
          try {
            step = await iterator.next()
          } catch (error) {
            logger?.warn(`dsh-zotero: panel event stream failed: ${reasonOf(error)}`)
            break
          }
          if (step.done === true) break
          const frame = normalizeEvent(step.value)
          if (frame === undefined) {
            invalidStreak += 1
            if (invalidStreak === INVALID_EVENT_WARN_THRESHOLD) {
              logger?.warn(`dsh-zotero: skipping ${String(invalidStreak)} malformed panel event frames`)
            }
            continue
          }
          invalidStreak = 0
          yield frame
        }
      } finally {
        disposeIterator(iterator)
      }
    } finally {
      await closePeer(peer, logger)
    }
  }

  const api: HostApi = {
    async call(call: HostRpcCall): Promise<HostRpcResult> {
      try {
        if (!isPanelRpcMethod(call.method)) {
          // Never touch the gateway for a method outside the panel whitelist.
          return {
            ok: false,
            error: {
              code: 'not-found',
              message: `${call.method} is unavailable`,
              details: { method: call.method },
            },
          }
        }
        const result = await gateway.invoke({
          method: call.method,
          // rc.1's InvokeRemoteRequest has appeared as both `params` (Cordis
          // service spelling) and `payload` (browser-bridge spelling); the
          // same value under both keys works against either and is ignored
          // where a host reads only one.
          params: call.payload,
          payload: call.payload,
          signal: call.signal,
        })
        return normalizeResult(result)
      } catch (error) {
        // The BridgeServer answers `rpc` frames from this value; a rejection
        // escaping here would surface as a protocol error and close the
        // panel's socket, so every throw normalizes to a failure value.
        return failureFromThrown(error)
      }
    },
    events: eventFrames,
    async respond(rpcId: string, result: RespondResult, signal: AbortSignal): Promise<unknown> {
      const body = { rpcId, result }
      try {
        // The exact respond method name may differ by rc; one invoke attempt
        // keeps the path simple. A missing method degrades to an explicit
        // `unavailable` reason so the panel can show the answer as lost.
        return await gateway.invoke({
          method: RESPOND_METHOD,
          params: body,
          payload: body,
          signal,
        })
      } catch (error) {
        logger?.warn(`dsh-zotero: panel respond failed: ${reasonOf(error)}`)
        if (isRecordLike(error) && error.code === 'not-found') {
          return { accepted: false, reason: 'unavailable' }
        }
        // No throw ever reaches the panel: it gets a structured decline.
        return { accepted: false, reason: reasonOf(error) }
      }
    },
  }
  return api
}

/** Read `gateway.wireStream` without letting a broken host composition throw. */
function readWireStream(gateway: HostGateway): HostWireStream | undefined {
  try {
    return gateway.wireStream
  } catch {
    return undefined
  }
}

/** Read `connection.createPeer` without letting a broken host composition throw. */
function readCreatePeer(connection: HostConnection | undefined): HostConnection['createPeer'] {
  try {
    return connection?.createPeer
  } catch {
    return undefined
  }
}

/** True when a value carries string `code` and `message` (an RPC-shaped error). */
function isRpcErrorLike(value: unknown): value is { code: string; message: string } {
  return isRecordLike(value) && typeof value.code === 'string' && typeof value.message === 'string'
}

/** Text of an unexpected throw: `Error.message` when present, else `String(error)`. */
function unexpectedMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * User-facing reason for a `respond()` failure.
 *
 * Prefers an explicit `message` field (hosts throw plain RPC objects often),
 * then falls back to {@link unexpectedMessage}.
 * @param error - thrown value.
 * @returns one line of reason text.
 */
function reasonOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (isRecordLike(error) && typeof error.message === 'string' && error.message !== '') return error.message
  return unexpectedMessage(error)
}

/**
 * Normalize a gateway answer into a {@link HostRpcResult}.
 *
 * An object with a boolean `ok` is already in host shape and passes through
 * (a failure error missing `details` is defaulted to `{}`); any other value
 * is a raw success value.
 * @param result - raw gateway answer.
 * @returns the normalized outcome.
 */
function normalizeResult(result: unknown): HostRpcResult {
  if (isRecordLike(result) && typeof result.ok === 'boolean') {
    if (result.ok === true) return { ok: true, value: result.value }
    const error = result.error
    if (isRpcErrorLike(error)) {
      return {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          details: extractDetails(error),
        },
      }
    }
    // The gateway promised a failure but shipped no usable error: keep the
    // result in shape instead of letting a malformed error object escape.
    return {
      ok: false,
      error: { code: 'internal', message: 'gateway returned an invalid error', details: {} },
    }
  }
  return { ok: true, value: result }
}

/**
 * Convert a thrown gateway value into a {@link HostRpcResult}.
 *
 * An RPC-shaped throw keeps its code/message/details; everything else
 * becomes an `internal` failure with the error's text.
 * @param error - thrown value.
 * @returns the normalized failure.
 */
function failureFromThrown(error: unknown): HostRpcResult {
  if (isRpcErrorLike(error)) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        details: extractDetails(error),
      },
    }
  }
  return {
    ok: false,
    error: { code: 'internal', message: unexpectedMessage(error), details: {} },
  }
}

/** Narrow a record to the host event shape; the `payload` key must exist. */
function asEventFrame(value: unknown): HostEventFrame | undefined {
  if (!isRecordLike(value)) return undefined
  const rpcId = value.rpcId
  const method = value.method
  if (typeof rpcId !== 'string' || typeof method !== 'string') return undefined
  // The payload VALUE may be anything; only the key's presence matters.
  return 'payload' in value ? { rpcId, method, payload: value.payload } : undefined
}

/** The optional `return()` used for iterator cleanup. */
type IteratorCleanup = (value?: unknown) => Promise<IteratorResult<unknown>>

/**
 * Ask an async iterator to wind down without waiting for it.
 *
 * A source blocked inside `next()` queues `return()` behind that pending
 * call, so awaiting it would hang teardown (and the peer close that
 * follows). The returned promise is therefore observed only to swallow a
 * late rejection.
 * @param iterator - iterator to dispose.
 */
function disposeIterator(iterator: AsyncIterator<unknown>): void {
  const cleanup = iterator.return as IteratorCleanup | undefined
  if (cleanup === undefined) return
  let pending: unknown
  try {
    pending = Reflect.apply(cleanup, iterator, [])
  } catch {
    // A synchronous throw from return() is already a best-effort failure.
    return
  }
  void Promise.resolve(pending).catch(() => undefined)
}

/**
 * Race a promise against a signal abort.
 * @param pending - promise to observe.
 * @param signal - abort signal.
 * @returns the promise's value, or {@link ABORTED} when the signal fires first.
 */
async function raceAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) return ABORTED
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<typeof ABORTED>((resolve) => {
        onAbort = () => {
          resolve(ABORTED)
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Resolve `Symbol.asyncDispose` without requiring the ESNext.Disposable lib.
 *
 * Native hosts expose it on `Symbol`; hosts with a polyfill register the
 * well-known symbol in the global registry. The result is only ever used to
 * probe a peer, so an unused registry symbol is harmless.
 * @returns the dispose symbol to probe.
 */
function asyncDisposeSymbol(): symbol {
  const candidate = (Symbol as unknown as { asyncDispose?: symbol }).asyncDispose
  return typeof candidate === 'symbol' ? candidate : Symbol.for('Symbol.asyncDispose')
}

/**
 * Close a peer through whichever hook its host exposes, safely.
 *
 * rc.1's `PeerScope` shape is not committed to a package type here, so the
 * adapter probes `close`, `[Symbol.asyncDispose]`, and `dispose` in that
 * order and stops at the first one that exists. A throwing hook is logged,
 * never propagated: teardown runs after the consumer is already gone.
 * @param peer - the peer handed to `wireStream.open`.
 * @param logger - optional logger for hook failures.
 */
async function closePeer(peer: unknown, logger: HostLogger | undefined): Promise<void> {
  if (!isRecordLike(peer)) return
  const hooks: Array<{ readonly name: string; readonly fn: unknown }> = [
    { name: 'close', fn: peer.close },
    { name: 'Symbol.asyncDispose', fn: Reflect.get(peer, asyncDisposeSymbol()) },
    { name: 'dispose', fn: peer.dispose },
  ]
  for (const hook of hooks) {
    // Copy to a local so the `typeof === 'function'` narrowing is airtight
    // before the value is handed to Reflect.apply.
    const fn = hook.fn
    if (typeof fn !== 'function') continue
    try {
      await Reflect.apply(fn, peer, [])
    } catch (error) {
      logger?.warn(`dsh-zotero: peer ${hook.name} failed: ${unexpectedMessage(error)}`)
    }
    // Only one hook runs: a peer exposing both close and asyncDispose must
    // not be torn down twice.
    return
  }
}
