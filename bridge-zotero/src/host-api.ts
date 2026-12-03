/**
 * Structural adapter between the BridgeServer's side-panel RPC surface and the
 * DSH host's `typertGateway`/`connection` services (Task P2, corrected in P10).
 *
 * The module stays dependency-free apart from `protocol`: it imports NO
 * `@deepseek-ai/*` gateway package, so the plugin stays loadable on a host
 * whose composition omits the gateway and the tool-dispatch path keeps
 * working there. Every collaborator is duck-typed through the interfaces below.
 *
 * ---------------------------------------------------------------------------
 * P10 CORRECTION — the rc.1 invoke contract (verified against the installed
 * gateway `@deepseek-ai/dsh-api-gateway/lib/types/index.js`, package hash
 * 6eff3a09, same copy dsh-browser resolves):
 *
 * `gateway.invoke(request)` runs `prepareInvocation()` (L566-626) which does,
 * in order:
 *
 *   const endpoint = endpointOf(request.namespace, request.method)   // L567
 *   assertPeerLive(request.peer, endpoint)                           // L568
 *     -> peer.signal.aborted                                         // L962
 *   ... request.args ...                                             // L570
 *
 * The first released adapter called `invoke()` with a FLAT
 * `{method, params, payload, signal}` request and no `peer`, so the very
 * first gateway dispatch died with
 * `Cannot read properties of undefined (reading 'signal')`. 227 unit tests
 * passed because their fakes accepted the flat shape. This file now encodes
 * the real contract, ported from dsh-browser's `remote-host-api.ts`:
 *
 *   - ONE Peer per adapter, created via
 *     `connection.createPeer({principal:{kind:'owner'}, interactions:'answer'})`
 *     and passed on EVERY invoke and EVERY wire-stream open. The Peer is owned
 *     by the Context that read `connection`, so plugin unload (HMR) disposes
 *     it; the adapter never closes it by hand.
 *   - Panel methods map to `{namespace, method, args}` (see {@link invokeTarget});
 *     `args` must contain EXACTLY the Remote's wire parameter names, because
 *     `assertExactArguments()` rejects extras and omissions (L1248-1274).
 *   - Server-push opens the gateway-owned `$events` stream with payload
 *     `{args:{}}` (an empty args object is mandatory, L343-352) and answers
 *     waterfalls through `connection.createSharedFetchHandler('/api')` via the
 *     `$events/result` HTTP RPC (`$events/result` is a Gateway-owned endpoint,
 *     not a Typert Remote, so it cannot go through `gateway.invoke`).
 *
 * No gateway interaction may throw into the BridgeServer: a rejected `call()`
 * would be answered with a protocol error and close the panel's socket, and a
 * rejected `events()` iteration would kill the server-push pump. Both paths
 * normalize failures into values. `respond()` rejects only on transport
 * failure; the BridgeServer correlates that into a `respond.result` error so
 * the panel keeps its card and can retry.
 *
 * @module
 */

import { isPanelRpcMethod } from './protocol.ts'
import type { RespondResult } from './protocol.ts'

/** One panel-originated RPC call the BridgeServer forwards to the host. */
export interface HostRpcCall {
  /** Correlation id minted by the panel; echoed on every reply. */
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
  /** Machine-readable kind (`not-found`, `gateway/internal`, or a host code). */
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

/** One server-push frame the panel must display or answer. */
export interface HostEventFrame {
  /** Id the panel echoes on its `respond` frame. */
  readonly rpcId: string
  /** Event kind (`session/event`, `question/requested`, ...). */
  readonly method: string
  /** Event body; any JSON value. */
  readonly payload: unknown
}

/** Request handed to `typertGateway.invoke`. */
export interface GatewayInvokeRequest {
  /** Remote namespace (`session`, ...). */
  readonly namespace: string
  /** Remote method (`list`, `prompt`, ...). */
  readonly method: string
  /** Named wire arguments; EXACTLY the Remote's declared parameters. */
  readonly args: Readonly<Record<string, unknown>>
  /** Caller identity every dispatch names explicitly since dsh 0.2.1. */
  readonly peer: HostPeerLike
  /** Cancellation for this invocation. */
  readonly signal?: AbortSignal
}

/**
 * Structural subset of dsh 0.2.2-rc.2's PeerScope: the caller identity a
 * Remote call speaks for. `signal` aborts when the Peer is disposed; streams
 * that speak for it end with it.
 */
export interface HostPeerLike {
  /** Aborted when this Peer is disposed. */
  readonly signal: AbortSignal
  /** Principal the Peer speaks for; `kind:'owner'` is required for panel RPC. */
  readonly principal: { readonly kind: string }
  /** Interaction mode; `$events` requires `'answer'`. */
  readonly interactions: string
  /** Optional explicit teardown (Context ownership normally handles this). */
  readonly dispose?: () => Promise<void>
}

/** Arguments passed to `connection.createPeer`. */
export interface HostPeerOptions {
  /** Owner principal: the bridge authenticates the extension with its own token, then speaks for the local operator. */
  readonly principal: { readonly kind: 'owner' }
  /** The bridge answers forwarded question waterfalls. */
  readonly interactions: 'answer' | 'none'
}

/** Structural subset of `typertGateway` the adapter uses. */
export interface HostGateway {
  /**
   * Invoke one live Remote method.
   * @param request - namespace, method, named args, Peer, and cancellation.
   * @returns the raw business result (in-process invoke is NOT envelope-wrapped).
   */
  invoke(request: GatewayInvokeRequest): Promise<unknown>
  /** Wire-level subscription used for server-push event frames. */
  readonly wireStream?: HostWireStream
}

/** Structural subset of `gateway.wireStream`. */
export interface HostWireStream {
  /**
   * Subscribe to host events or open a Remote stream.
   * @param endpoint - `'$events'` for the gateway-owned waterfall stream, else `'namespace/method'`.
   * @param payload - `{args:{}}` for `$events`, `{args:{...}}` for a Remote stream.
   * @param uplink - Client→Host uplink; never read here, but must be iterable.
   * @param peer - The Peer this subscription speaks for.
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
   * Ask the gateway to describe a failure as a wire value
   * (`{code, message, details}` via `rpcError`).
   * @param error - failure to classify.
   * @returns the gateway's representation.
   */
  failure(error: unknown): unknown
}

/** Fetch handler for the shared `/api` channel, used to answer `$events` waterfalls. */
export interface HostFetchHandler {
  /**
   * Deliver one `$events/result` answer.
   * @param request - the HTTP request carrying the answer envelope.
   * @param peer - the Peer that owns the event subscription.
   * @returns the host's response.
   */
  fetch(request: Request, peer: HostPeerLike): Promise<Response>
}

/** Structural subset of dsh 0.2.2-rc.2's Host Connection service. */
export interface HostConnection {
  /**
   * Create one in-process Peer owned by the Context that read this service.
   * @param options - owner principal and interaction mode.
   * @returns the Peer; disposal is Context-owned (plugin unload disposes it).
   */
  readonly createPeer?: (options: HostPeerOptions) => HostPeerLike
  /**
   * Compose the shared-channel Fetch handler used to answer `$events` waterfalls.
   * @param channel - the shared channel mounted by Connection (`'/api'`).
   * @returns a Fetch handler that routes by pathname.
   */
  readonly createSharedFetchHandler?: (channel: '/api') => HostFetchHandler
}

/** Minimal logger surface; quieter than the Cordis logger on purpose. */
export interface HostLogger {
  /** Log a recoverable failure. */
  warn(message: string): void
  /** Optional informational line (e.g. event stream unavailable). */
  info?(message: string): void
}

/** Dependencies {@link createHostApi} binds into a {@link HostApi}. */
export interface HostApiOptions {
  /** The host gateway; may be structurally incomplete on reduced hosts. */
  readonly gateway: HostGateway
  /** Connection service used to create the panel Peer and answer waterfalls. */
  readonly connection?: HostConnection
  /** Optional logger; without one the adapter stays silent. */
  readonly logger?: HostLogger
}

/** The BridgeServer's handle on the host for panel RPCs. */
export interface HostApi {
  /**
   * Run one whitelisted panel RPC against the host.
   *
   * Never rejects: unknown methods become `not-found`, gateway throws become
   * their own code (or `gateway/internal`), and a malformed host degrades the
   * same way.
   * @param call - method, payload, correlation id, and abort signal.
   * @returns the normalized outcome.
   */
  call(call: HostRpcCall): Promise<HostRpcResult>
  /**
   * Server-push event stream for the panel.
   *
   * Empty when the host has no Peer or no `gateway.wireStream`.
   * Terminates on abort even if a gateway source never yields, and disposes
   * every follower it opened.
   * @param signal - aborted to stop the pump.
   * @returns normalized host event frames.
   */
  events(signal: AbortSignal): AsyncIterable<HostEventFrame>
  /**
   * Deliver the panel's answer to a host event (an approval card, a question).
   *
   * Returns `{accepted:false, reason:'not-pending'}` when no event awaits an
   * answer. Rejects only on transport failure so the BridgeServer can correlate
   * the failure into a `respond.result` error and the panel keeps its card.
   * @param rpcId - id of the event being answered.
   * @param result - the panel's answer.
   * @param signal - aborted if the connection drops mid-delivery.
   * @returns the delivery receipt.
   */
  respond(rpcId: string, result: RespondResult, signal: AbortSignal): Promise<unknown>
}

/**
 * Empty Client→Host uplink for in-process Host wireStream.open calls.
 *
 * Gateway-owned endpoints (`$events`) discard it immediately but still call
 * `source[Symbol.asyncIterator]()` on it, so it must be a real iterable;
 * Remote streams likewise receive a valid (empty) uplink.
 */
const EMPTY_WIRE_UPLINK: AsyncIterable<unknown> = {
  async *[Symbol.asyncIterator]() {
    // no uplink items
  },
}

/** Empty event stream used when the host cannot serve server-push at all. */
const EMPTY_EVENT_STREAM: AsyncIterable<HostEventFrame> = {
  async *[Symbol.asyncIterator]() {
    // no frames
  },
}

/** Sentinel: an iterator step was abandoned because its signal aborted. */
const ABORTED = Symbol('host-api.aborted')

/**
 * Type guard: is this a non-null, non-array object record?
 *
 * Arrays are excluded so downstream `Array.isArray` checks are never needed
 * and object spreads stay well-defined.
 * @param value - candidate value.
 * @returns true for plain object records.
 */
export function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Realm-safe AbortSignal shape check.
 *
 * `instanceof AbortSignal` binds the check to the calling realm's
 * constructor; a Loader compartment or a worker can hold a perfectly valid
 * host signal that fails it. The gateway enforces the real brand in its own
 * realm, so this guard only needs the observable surface every consumer
 * touches: a boolean `aborted` plus listener registration/removal.
 * @param value - candidate signal.
 * @returns true for anything that behaves like an AbortSignal.
 */
export function isAbortSignalLike(value: unknown): boolean {
  return isRecordLike(value)
    && typeof value.aborted === 'boolean'
    && typeof value.addEventListener === 'function'
    && typeof value.removeEventListener === 'function'
}

/**
 * Extract a thrown error's `details` object.
 *
 * Only a non-null, non-array object counts; a missing, `null`, array, or
 * primitive `details` field yields `{}` so {@link HostRpcFailure.details} is
 * always a usable object.
 * @param error - caught value.
 * @returns the details object, or `{}`.
 */
export function extractDetails(error: unknown): object {
  if (!isRecordLike(error)) return {}
  const details = error.details
  return isRecordLike(details) ? details : {}
}

/**
 * The principal every panel Peer speaks for.
 *
 * The bridge authenticates the extension with its OWN bearer token, then
 * speaks for the local operator who owns this Host — the same contract
 * dsh-browser's bridge uses. `kind:'owner'` is mandatory: the gateway skips
 * `remoteAccess.decide` for owners, `$events` only delivers waterfalls to
 * owner Peers, and `createSharedFetchHandler` refuses non-owners with 403.
 * @returns a fresh owner principal object.
 */
export function createOwnerPrincipal(): { readonly kind: 'owner' } {
  return { kind: 'owner' }
}

/** Text of an unexpected throw: `Error.message` when present, else `String(error)`. */
function unexpectedMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** True when a value carries string `code` and `message` (an RPC-shaped error). */
function isRpcErrorLike(value: unknown): value is { code: string; message: string } {
  return isRecordLike(value)
    && typeof value.code === 'string'
    && typeof value.message === 'string'
}

/**
 * Normalize a thrown value into a {@link HostRpcFailure} without the gateway.
 *
 * An RPC-shaped throw keeps its code/message/details; everything else becomes
 * `internal` with the error's text.
 * @param error - caught value.
 * @returns the normalized failure.
 */
function failureFromThrown(error: unknown): HostRpcFailure {
  if (isRpcErrorLike(error)) {
    return { code: error.code, message: error.message, details: extractDetails(error) }
  }
  return { code: 'internal', message: unexpectedMessage(error), details: {} }
}

/**
 * Classify one failure the way the gateway does.
 *
 * Prefers `gateway.wireStream.failure(error)` (the canonical `rpcError`
 * normalizer: RemoteError keeps its code, everything else becomes
 * `gateway/internal`) and falls back to a local normalization when the host
 * exposes no wire seam. A throwing classifier never escapes.
 * @param gateway - the host gateway.
 * @param error - caught value.
 * @returns the normalized failure.
 */
function normalizeFailure(gateway: HostGateway, error: unknown): HostRpcFailure {
  const wire = readWireStream(gateway)
  if (wire !== undefined && typeof wire.failure === 'function') {
    try {
      const normalized = wire.failure(error)
      if (isRecordLike(normalized)
        && typeof normalized.code === 'string'
        && typeof normalized.message === 'string') {
        return {
          code: normalized.code,
          message: normalized.message,
          details: extractDetails(normalized),
        }
      }
    } catch {
      // fall through to the local normalizer
    }
  }
  return failureFromThrown(error)
}

/** Read `gateway.wireStream` without letting a broken host composition throw. */
function readWireStream(gateway: HostGateway): HostWireStream | undefined {
  try {
    return gateway?.wireStream
  } catch {
    return undefined
  }
}

/**
 * Create the single Peer every panel call and stream speaks for.
 *
 * Wrapped so a host whose `createPeer` is absent or throws degrades instead of
 * taking the plugin down with it (the tool-dispatch path must survive).
 * @param connection - host Connection service, if any.
 * @param logger - optional logger for the degrade warning.
 * @returns the Peer, or `undefined` when the host cannot provide one.
 */
function createPanelPeer(
  connection: HostConnection | undefined,
  logger: HostLogger | undefined,
): HostPeerLike | undefined {
  // Call the method ON the service, never as an extracted function: the
  // Connection implementation reads `this.ctx`, so `createPeer(...)` with a
  // detached receiver throws "Cannot read properties of undefined (reading
  // 'ctx')" and silently disables every session RPC. This is the same
  // receiver-loss class as extracting `systemPrompt.section` in index.ts.
  if (connection === undefined || typeof connection.createPeer !== 'function') return undefined
  let created: HostPeerLike
  try {
    created = connection.createPeer({ principal: createOwnerPrincipal(), interactions: 'answer' })
  } catch (error) {
    logger?.warn(`dsh-zotero: could not create panel Peer: ${unexpectedMessage(error)}`)
    return undefined
  }
  // The Gateway reads `peer.signal.aborted` on every dispatch
  // (`assertPeerLive`, L961-964) and EventGeneration joins `peer.signal` into
  // every stream signal via `AbortSignal.any`. A factory that returns
  // anything without a real AbortSignal (null, a plain stub, a legacy
  // `{close}` handle) can serve neither path — and would otherwise make
  // `AbortSignal.any` throw a synchronous TypeError out of `events()`,
  // retiring the BridgeServer's pump instead of degrading to an empty
  // stream. Treat it exactly like a missing Peer.
  //
  // Deliberately NOT `instanceof AbortSignal`: the Loader may evaluate this
  // module inside a compartment whose `AbortSignal` is not the host realm's
  // constructor, so an otherwise perfect host Peer would fail the brand check
  // and disable every session RPC (`peer === undefined` -> not-found). The
  // gateway validates the real brand itself, in its own realm; here the
  // duck-typed shape is the honest cross-realm contract.
  if (!isRecordLike(created) || !isAbortSignalLike(created.signal)) {
    logger?.warn('dsh-zotero: connection.createPeer returned a malformed Peer; panel session RPC disabled')
    return undefined
  }
  return created
}

/**
 * Create the shared `/api` Fetch handler used to answer `$events` waterfalls.
 *
 * Optional by design: unary Remote invokes still work without it; only
 * waterfall answers (and therefore approval cards) degrade.
 * @param connection - host Connection service, if any.
 * @param logger - optional logger for the degrade warning.
 * @returns the handler, or `undefined`.
 */
function createFetchHandler(
  connection: HostConnection | undefined,
  logger: HostLogger | undefined,
): HostFetchHandler | undefined {
  // Same receiver requirement as createPanelPeer: call on the service so the
  // implementation's `this` is intact.
  if (connection === undefined || typeof connection.createSharedFetchHandler !== 'function') return undefined
  try {
    return connection.createSharedFetchHandler('/api')
  } catch (error) {
    logger?.warn(`dsh-zotero: could not create the panel Fetch handler: ${unexpectedMessage(error)}`)
    return undefined
  }
}

/**
 * Open one Host wire stream for the bridge's own Peer.
 *
 * The uplink is always a real (empty) iterable because gateway-owned endpoints
 * call `source[Symbol.asyncIterator]()` on it during teardown.
 * @param gateway - host gateway.
 * @param peer - the Peer this subscription speaks for.
 * @param endpoint - `'$events'` or `'namespace/method'`.
 * @param payload - `{args:{}}` / `{args:{...}}`.
 * @param signal - aborted to tear the subscription down.
 * @returns the event source.
 */
function openWireStream(
  gateway: HostGateway,
  peer: HostPeerLike,
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
): Promise<AsyncIterable<unknown>> {
  const wire = readWireStream(gateway)
  if (wire === undefined) return Promise.reject(new Error('gateway.wireStream is unavailable'))
  try {
    return Promise.resolve(wire.open(endpoint, payload, EMPTY_WIRE_UPLINK, peer, signal))
  } catch (error) {
    return Promise.reject(error)
  }
}

/**
 * Race an async iterable's iteration against an abort signal.
 *
 * Every pending `next()` is raced against the signal, so a source parked in a
 * `next()` that never settles still lets the consumer stop. When the race
 * aborts, the pending step is abandoned and the source iterator is asked to
 * wind down without waiting (a `return()` queued behind a stalled `next()`
 * would otherwise hang teardown).
 * @param iterable - source to read.
 * @param signal - abort signal.
 * @returns an iterable with the same values and abort racing.
 */
export async function* withAbort<T>(
  iterable: AsyncIterable<T>,
  signal: AbortSignal,
): AsyncGenerator<T> {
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
 * Race a promise against a signal abort.
 * @param pending - promise to observe.
 * @param signal - abort signal.
 * @returns the promise's value, or {@link ABORTED}.
 */
async function raceAbort<T>(
  pending: Promise<T>,
  signal: AbortSignal,
): Promise<T | typeof ABORTED> {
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

/** The optional `return()` used for iterator cleanup. */
type IteratorCleanup = (value?: unknown) => Promise<IteratorResult<unknown>>

/**
 * Ask an async iterator to wind down without waiting for it.
 *
 * A source blocked inside `next()` queues `return()` behind that pending call,
 * so awaiting it would hang teardown. The returned promise is therefore
 * observed only to swallow a late rejection.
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
 * Await a promise but give up when a signal aborts.
 *
 * The listener is always removed, so a long-lived signal cannot accumulate
 * listeners across repeated history loads.
 * @param pending - promise that may outlive the caller's interest.
 * @param signal - abort signal.
 * @returns the promise's value, or a rejection with the abort reason.
 */
async function withSignal<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          reject(signal.reason ?? new Error('panel call aborted'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/** One panel method mapped to a gateway Remote invocation. */
interface InvokeTarget {
  readonly namespace: string
  readonly method: string
  readonly args: Readonly<Record<string, unknown>>
}

/**
 * Map one panel method to its gateway Remote invocation.
 *
 * The mapping is ported from dsh-browser's `invokeTarget` (rc.1) and each
 * `args` object contains EXACTLY the Remote's declared wire parameters —
 * `assertExactArguments()` rejects both extras and omissions.
 *
 * `session.history` is handled separately by {@link HostApi.call} because it
 * is a snapshot read (`session/follow`), not a unary Remote. `context.share`
 * is served locally by the BridgeServer and `web.advertisedUrl` has no Remote
 * on this host, so both degrade to `not-found` if they ever reach here.
 * @param call - the panel RPC call.
 * @returns the invocation target, or a failure.
 */
function invokeTarget(call: HostRpcCall): InvokeTarget | { readonly error: HostRpcFailure } {
  if (!isRecordLike(call.payload)) {
    return { error: badRequestFailure(`${call.method} payload must be an object`) }
  }
  switch (call.method) {
    case 'session.list':
      // @Remote('list') list(_request: SessionListRequest, signal)
      return { namespace: 'session', method: 'list', args: { _request: call.payload } }
    case 'session.create':
    case 'session.cancel': {
      // @Remote('create'|'state'|'cancel') <method>(request: ..., signal?)
      const parts = call.method.split('.')
      const namespace = parts[0] as string
      const method = parts[1] as string
      return { namespace, method, args: { request: call.payload } }
    }
    case 'session.prompt':
      // @Remote('prompt') prompt(request: SessionPromptRequest, signal)
      // requestId is REQUIRED by SessionPromptRequest; the panel never sends it.
      return {
        namespace: 'session',
        method: 'prompt',
        args: { request: { requestId: call.rpcId, ...call.payload } },
      }
    case 'session.modelCatalog':
      // @Remote('modelCatalog') modelCatalog(signal?) — zero parameters, so
      // args is a real {} object; assertExactArguments validates by key name.
      return { namespace: 'session', method: 'modelCatalog', args: {} }
    case 'session.selectModel':
      // @Remote('selectModel') selectModel(request: SelectModelRequest, signal?)
      return { namespace: 'session', method: 'selectModel', args: { request: call.payload } }
    case 'session.projections':
      // @Remote('projections') projections(request: SessionProjectionsRequest, signal?)
      return { namespace: 'session', method: 'projections', args: { request: call.payload } }
    case 'permissionPresets.catalog':
      // @Remote('catalog') catalog(signal?) — zero parameters, so args is {}.
      return { namespace: 'permissionPresets', method: 'catalog', args: {} }
    case 'commands.execute': {
      // @Remote('execute') execute(agentId, line, submittedAttachments, signal?)
      // — the descriptor's wire names are `agentId`, `line` and
      // `submittedAttachments`; the session id IS the agent id inside a
      // composition whose agents are one-per-session. The panel speaks
      // `sessionId`, so the translation lives here.
      // `dsh-permission-presets` registers `/permission <preset>`, which calls
      // `apply(agent.session, …)` and therefore switches the RUNNING session
      // (rc.1 exposes no `session.setPermission`).
      const command = (call.payload ?? {}) as { sessionId?: unknown; line?: unknown }
      return {
        namespace: 'commands',
        method: 'execute',
        args: {
          agentId: command.sessionId,
          line: command.line,
          submittedAttachments: [],
        },
      }
    }
    case 'settings.describe':
      // @Remote('describe') describe(signal?) — ZERO parameters. It returns
      // every registered namespace at once ({writable, hasDocument,
      // namespaces:[{ns, value, revision, ...}]}), so the permission revision
      // is read client-side from namespaces[].ns === 'permission'. Verified
      // against dsh-api-settings-controller's remote descriptor: parameters:[].
      return { namespace: 'settings', method: 'describe', args: {} }
    case 'workspace.archiveSession':
      // @Remote('archiveSession') archiveSession({sessionId, stopActivity?}, …)
      // — "Hide one known Session from Workspace grouping surfaces." Passing
      // `stopActivity: true` stops its running turn instead of failing with
      // `workspace/session-active`.
      return {
        namespace: 'workspace',
        method: 'archiveSession',
        args: { request: call.payload },
      }
    case 'fileUploads.upload': {
      // @Remote('upload') upload(agent, request, signal?) — `agent` is declared
      // with `scope: { context: 'agent', wire: 'agentId' }`, so the gateway
      // REQUIRES `agentId` in the args and rejects a bare `{request}` with
      // `arguments-invalid`. The panel speaks `sessionId` (the agent id in this
      // composition), so the translation belongs here.
      const upload = (call.payload ?? {}) as {
        sessionId?: unknown
        data?: unknown
        name?: unknown
      }
      return {
        namespace: 'fileUploads',
        method: 'upload',
        args: {
          agentId: upload.sessionId,
          request: {
            data: upload.data,
            ...upload.name === undefined ? {} : { name: upload.name },
          },
        },
      }
    }
    default:
      return {
        error: {
          code: 'not-found',
          message: `zotero panel Host method ${JSON.stringify(call.method)} is unavailable`,
          details: {},
        },
      }
  }
}

/** Extract a non-empty `sessionId` from a payload, or `undefined`. */
function sessionIdOf(payload: unknown): string | undefined {
  if (!isRecordLike(payload)) return undefined
  return typeof payload.sessionId === 'string' && payload.sessionId.length > 0
    ? payload.sessionId
    : undefined
}

/** A `bad-request` failure with an empty details object. */
function badRequestFailure(message: string): HostRpcFailure {
  return { code: 'bad-request', message, details: {} }
}

/** A `bad-request` result. */
function badRequest(message: string): HostRpcResult {
  return { ok: false, error: badRequestFailure(message) }
}

/** A `not-found` result used when the session channel is absent. */
function notFound(message: string): HostRpcResult {
  return { ok: false, error: { code: 'not-found', message, details: {} } }
}

/** A snapshot of one session's durable history, as `session/follow` yields it. */
interface SessionSnapshot {
  readonly cursor: number
  readonly records: readonly unknown[]
  readonly hasMore: boolean
  readonly projections?: unknown
  readonly assistantStream?: unknown
  readonly snapshotId?: string
}

/** One live session follower: a `session/follow` subscription and its pumps. */
interface SessionFollower {
  readonly controller: AbortController
  readonly maxMessages: number | undefined
  opening?: Promise<SessionSnapshot>
}

/** One question waterfall awaiting the panel's answer. */
interface PendingQuestion {
  readonly sessionId: string
  settled: boolean
}

/** Outcome the gateway's `$events/result` RPC accepts. */
type RemoteEventOutcome =
  | { readonly kind: 'next' }
  | { readonly kind: 'result'; readonly value?: unknown }
  | {
      readonly kind: 'rejected'
      readonly error: {
        readonly name: string
        readonly message: string
        readonly code?: string
        readonly details?: unknown
      }
    }

/**
 * Buffered, abortable queue of server-push frames.
 *
 * The BridgeServer consumes this from its own async pump; `fail()` surfaces a
 * source error to that consumer, `end()` retires it cleanly, and `iterate()`
 * always wakes on abort so teardown cannot stall behind a parked `next()`.
 */
class AsyncEventQueue {
  private readonly frames: HostEventFrame[] = []
  private wake: (() => void) | undefined
  private failure: unknown
  private closed = false

  /** Enqueue one frame; ignored once the queue has failed or ended. */
  push(frame: HostEventFrame): void {
    if (this.closed || this.failure !== undefined) return
    this.frames.push(frame)
    this.wake?.()
  }

  /** Fail the stream; the next consumer iteration throws this value. */
  fail(error: unknown): void {
    if (this.closed || this.failure !== undefined) return
    this.failure = error
    this.wake?.()
  }

  /** End the stream cleanly. */
  end(): void {
    if (this.closed) return
    this.closed = true
    this.wake?.()
  }

  /**
   * Drain queued frames until end, failure, or abort.
   * @param signal - abort signal.
   * @returns frames in arrival order.
   */
  async *iterate(signal: AbortSignal): AsyncGenerator<HostEventFrame> {
    const onAbort = (): void => { this.wake?.() }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (true) {
        while (this.frames.length > 0) {
          // shift() is guarded by the length check; the cast keeps
          // noUncheckedIndexedAccess satisfied at the yield site.
          yield this.frames.shift() as HostEventFrame
        }
        if (this.failure !== undefined) throw this.failure
        if (this.closed || signal.aborted) return
        await new Promise<void>((resolve) => { this.wake = resolve })
        this.wake = undefined
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

/**
 * Track session ids the extension drove through the bridge.
 *
 * Desktop-native sessions must keep the host userQuestions waterfall so the
 * Desktop UI can render `ask_user_question` cards; only sessions this bridge
 * created or prompted get their questions forwarded to the panel.
 */
class ExtensionSessionRegistry {
  private readonly ids = new Set<string>()

  /** Remember a session the extension successfully created or prompted. */
  note(sessionId: string | undefined): void {
    if (typeof sessionId === 'string' && sessionId.length > 0) this.ids.add(sessionId)
  }

  /** Whether the extension has touched this session over the bridge. */
  has(sessionId: string | undefined): boolean {
    return typeof sessionId === 'string' && this.ids.has(sessionId)
  }
}

/**
 * Translate one gateway `$events` value into a panel event, or answer it.
 *
 * The gateway's forwarded-event allowlist (`dsh-api-remotes`) declares
 * `approval/request` and `user-questions/request` as waterfalls and the rest
 * as `emit` notifications. Only `user-questions/request` for a session this
 * extension owns becomes a `question/requested` card; every other waterfall is
 * answered `{kind:'next'}` so the Desktop's own answerer keeps it, and `emit`
 * frames are ignored (they are broadcast notifications, not questions).
 *
 * @param value - one raw frame from `$events`.
 * @returns true when the frame was consumed as a question card.
 */
function isForwardedQuestion(value: unknown): value is {
  readonly type: 'waterfall'
  readonly event: 'user-questions/request'
  readonly eventId: string
  readonly agentId: string
  readonly request: { readonly questions: unknown[] }
} {
  return isRecordLike(value)
    && value.type === 'waterfall'
    && value.event === 'user-questions/request'
    && typeof value.eventId === 'string' && value.eventId.length > 0
    && typeof value.agentId === 'string' && value.agentId.length > 0
    && isRecordLike(value.request)
    && Array.isArray(value.request.questions)
}

/**
 * Server-push generation: one `$events` subscription plus one follower per
 * session the panel is looking at.
 *
 * Ported from dsh-browser's `EventGeneration` (rc.1), trimmed to what the
 * Zotero panel consumes: `session/follow` yields the history snapshot and then
 * incremental `session/event` / `session/assistant-stream` frames, while
 * `session/observeState` yields `session/state` frames. Live projection frames
 * are not forwarded because the panel ignores `session/projection` in v1; the
 * follow snapshot still carries its `projections` baseline.
 */
class EventGeneration {
  private readonly lifetime = new AbortController()
  private readonly signal: AbortSignal
  private readonly queue = new AsyncEventQueue()
  private readonly tasks = new Set<Promise<void>>()
  private readonly pendingQuestions = new Map<string, PendingQuestion>()
  private readonly followers = new Map<string, SessionFollower>()
  private clientId: string | undefined
  private disposed = false

  constructor(
    private readonly gateway: HostGateway,
    private readonly peer: HostPeerLike,
    private readonly fetchHandler: HostFetchHandler | undefined,
    private readonly extensionSessions: ExtensionSessionRegistry,
    private readonly logger: HostLogger | undefined,
    outerSignal: AbortSignal,
  ) {
    this.signal = AbortSignal.any([outerSignal, this.lifetime.signal, this.peer.signal])
  }

  /** Launch the gateway event pump (idempotent). */
  start(): void {
    // Without a shared Fetch handler the adapter cannot answer waterfalls, so
    // it must not subscribe to `$events` at all: opening the stream would
    // deliver questions it can never settle, wedging the host waterfall.
    // Session follow streams (history + streaming deltas) do not need it and
    // stay available.
    if (this.fetchHandler === undefined) {
      this.logger?.info?.(
        'dsh-zotero: panel question channel disabled (connection.createSharedFetchHandler missing)',
      )
      return
    }
    this.track(this.pumpRemoteEvents())
  }

  /** The frames this generation produces, drained until end or abort. */
  events(): AsyncIterable<HostEventFrame> {
    return this.queue.iterate(this.signal)
  }

  /**
   * Open (or reopen) the follower for one session and return its snapshot.
   *
   * Reopening replaces any existing follower so a second history load for the
   * same session cannot leave two pumps racing to update the panel.
   * @param sessionId - session to follow.
   * @param callSignal - aborted if the caller loses interest.
   * @param maxMessages - optional history bound.
   * @returns the snapshot.
   */
  async openSessionHistory(
    sessionId: string,
    callSignal: AbortSignal,
    maxMessages?: number,
  ): Promise<SessionSnapshot> {
    callSignal.throwIfAborted()
    const current = this.followers.get(sessionId)
    if (current?.opening !== undefined) {
      const snapshot = await withSignal(current.opening, callSignal)
      if (current.maxMessages === maxMessages) return snapshot
      return this.openSessionHistory(sessionId, callSignal, maxMessages)
    }
    const follower: SessionFollower = { controller: new AbortController(), maxMessages }
    current?.controller.abort(new Error('panel Session follower replaced'))
    this.followers.set(sessionId, follower)
    const pending = this.openSessionFollow(sessionId, follower)
    follower.opening = pending
    const opened = (): void => {
      if (follower.opening === pending) delete follower.opening
    }
    void pending.then(opened, opened)
    return withSignal(pending, callSignal)
  }

  /**
   * Ensure a follower exists for a session before prompting it, so the first
   * user/assistant frames cannot race past the panel.
   * @param sessionId - session about to be prompted.
   * @param callSignal - aborted if the caller loses interest.
   */
  async ensureSessionFollow(sessionId: string, callSignal: AbortSignal): Promise<void> {
    for (;;) {
      callSignal.throwIfAborted()
      this.signal.throwIfAborted()
      const follower = this.followers.get(sessionId)
      if (follower === undefined) {
        await this.openSessionHistory(sessionId, callSignal)
        continue
      }
      if (follower.opening !== undefined) await withSignal(follower.opening, callSignal)
      if (this.followers.get(sessionId) === follower) {
        follower.controller.signal.throwIfAborted()
        return
      }
    }
  }

  /**
   * Deliver the panel's answer for one question waterfall.
   * @param rpcId - the waterfall's eventId (the panel echoes it).
   * @param result - the panel's answer.
   * @param signal - aborted if the connection drops mid-delivery.
   * @returns the delivery receipt.
   */
  async respond(
    rpcId: string,
    result: RespondResult,
    signal: AbortSignal,
  ): Promise<unknown> {
    const pending = this.pendingQuestions.get(rpcId)
    const clientId = this.clientId
    if (pending === undefined || pending.settled || clientId === undefined) {
      return { accepted: false, reason: 'not-pending' }
    }
    pending.settled = true
    try {
      await this.sendResult(clientId, rpcId, respondOutcome(result), AbortSignal.any([this.signal, signal]))
      return { accepted: true }
    } catch (error) {
      // The answer did not reach the host: un-settle so a retry can re-send,
      // then let the failure propagate for the server to correlate.
      pending.settled = false
      throw error
    }
  }

  /** Retire the generation: stop every pump and end the frame stream. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.lifetime.abort(new Error('panel event generation closed'))
    this.queue.end()
    await Promise.all([...this.tasks])
  }

  /**
   * Open the gateway waterfall stream and pump its frames.
   *
   * `$events` is gateway-owned: its payload must be exactly `{args:{}}`, and
   * the first frame proves readiness by carrying a `clientId`. Every later
   * frame is either a question to forward, a waterfall to defer, or a
   * cancellation of a question the panel already saw.
   */
  private async pumpRemoteEvents(): Promise<void> {
    try {
      const source = await openWireStream(this.gateway, this.peer, '$events', { args: {} }, this.signal)
      let ready = false
      for await (const value of withAbort(source, this.signal)) {
        if (!ready) {
          if (!isRemoteEventReady(value)) throw new TypeError('$events did not begin with ready')
          this.clientId = value.clientId
          ready = true
          continue
        }
        await this.handleRemoteEvent(value)
      }
      if (!this.signal.aborted) throw new Error('$events ended unexpectedly')
    } catch (error) {
      if (!this.signal.aborted) this.queue.fail(error)
    }
  }

  /**
   * Handle one post-ready `$events` frame.
   * @param value - raw frame.
   */
  private async handleRemoteEvent(value: unknown): Promise<void> {
    if (!isRecordLike(value) || typeof value.type !== 'string') {
      throw new TypeError('$events emitted an invalid frame')
    }
    if (value.type === 'emit') return
    if (value.type === 'cancel' && typeof value.eventId === 'string') {
      const pending = this.pendingQuestions.get(value.eventId)
      if (pending === undefined) return
      this.pendingQuestions.delete(value.eventId)
      this.queue.push({
        rpcId: randomId(),
        method: 'question/resolved',
        payload: {
          type: 'question/resolved',
          sessionId: pending.sessionId,
          questionRpcId: value.eventId,
        },
      })
      return
    }
    if (value.type !== 'waterfall'
      || typeof value.event !== 'string'
      || typeof value.eventId !== 'string'
      || typeof value.agentId !== 'string'
      || !isRecordLike(value.request)) {
      throw new TypeError('$events emitted an invalid waterfall frame')
    }
    if (isForwardedQuestion(value) && this.extensionSessions.has(value.agentId)) {
      this.pendingQuestions.set(value.eventId, { sessionId: value.agentId, settled: false })
      this.queue.push({
        rpcId: value.eventId,
        method: 'question/requested',
        payload: {
          type: 'question/requested',
          sessionId: value.agentId,
          questions: value.request.questions,
        },
      })
      return
    }
    // Any other waterfall (approval/request, a Desktop session's question, ...)
    // is deferred: the host's next answerer — the Desktop UI or session policy
    // — owns it. A user-questions waterfall for a Desktop-native session must
    // also defer, so the Desktop's own waterfall keeps rendering its card
    // instead of being stolen by the panel.
    // handleRemoteEvent runs only after the ready frame, so the clientId is
    // defined; still, never hand undefined into the wire payload.
    const clientId = this.clientId
    if (clientId === undefined) return
    await this.sendResult(clientId, value.eventId, { kind: 'next' }, this.signal)
  }

  /**
   * Open `session/follow` for one session, then its state observer, and pump
   * both into the frame queue.
   * @param sessionId - session to follow.
   * @param follower - the follower being opened.
   * @returns the opening snapshot.
   */
  private async openSessionFollow(
    sessionId: string,
    follower: SessionFollower,
  ): Promise<SessionSnapshot> {
    const { controller, maxMessages } = follower
    const signal = AbortSignal.any([this.signal, controller.signal])
    const iterators: AsyncIterator<unknown>[] = []
    try {
      // 先建立会话跟随，再读取基线；observeState 随后打开，保证状态帧
      // 不会落在“快照已读、观察未开”的缝隙里。
      const source = await openWireStream(
        this.gateway,
        this.peer,
        'session/follow',
        {
          args: {
            request: {
              address: { kind: 'session', sessionId },
              activate: false,
              assistantStream: true,
              ...(maxMessages === undefined ? {} : { maxMessages }),
            },
          },
        },
        signal,
      )
      const iterator = withAbort(source, signal)[Symbol.asyncIterator]()
      iterators.push(iterator)
      const first = await iterator.next()
      if (first.done === true || !isSessionSnapshot(first.value)) {
        throw new TypeError('session/follow did not begin with a snapshot')
      }
      signal.throwIfAborted()
      const snapshotId = first.value.assistantStream === undefined ? undefined : randomId()
      const snapshot: SessionSnapshot = {
        cursor: first.value.cursor,
        records: first.value.records,
        hasMore: first.value.hasMore,
        ...(first.value.projections === undefined ? {} : { projections: first.value.projections }),
        ...(first.value.assistantStream === undefined ? {} : { assistantStream: first.value.assistantStream }),
        ...(snapshotId === undefined ? {} : { snapshotId }),
      }
      if (first.value.assistantStream !== undefined && snapshotId !== undefined) {
        // Publish the reconnect prefix before any suffix chunks. RPC responses
        // and pushed events can otherwise race, dropping the beginning of an
        // already-running attempt when the panel reopens its history.
        this.queue.push({
          rpcId: randomId(),
          method: 'session/assistant-stream',
          payload: {
            sessionId,
            snapshotId,
            history: historyValue(snapshot),
            frame: { type: 'snapshot', baseline: first.value.assistantStream },
          },
        })
      }
      const states = await openWireStream(
        this.gateway,
        this.peer,
        'session/observeState',
        { args: { request: { sessionId } } },
        signal,
      )
      const stateIterator = withAbort(states, signal)[Symbol.asyncIterator]()
      iterators.push(stateIterator)
      signal.throwIfAborted()
      this.track(this.pumpSessionObserver(sessionId, follower, stateIterator, signal, 'state'))
      this.track(this.pumpSessionEvents(sessionId, follower, iterator, signal))
      return snapshot
    } catch (error) {
      controller.abort(error instanceof Error ? error : new Error(String(error)))
      await Promise.all(iterators.map((iterator) => iterator.return?.()))
      if (this.followers.get(sessionId) === follower) this.followers.delete(sessionId)
      throw error
    }
  }

  /**
   * Pump incremental `session/follow` frames into the panel vocabulary.
   * @param sessionId - session being followed.
   * @param follower - the follower that owns this pump.
   * @param iterator - the follow iterator.
   * @param signal - aborted on follower replacement or generation teardown.
   */
  private async pumpSessionEvents(
    sessionId: string,
    follower: SessionFollower,
    iterator: AsyncIterator<unknown>,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      while (!signal.aborted) {
        const next = await iterator.next()
        // Abort is advisory to an AsyncIterator: a buffered frame may still
        // resolve after this follower was replaced. Never let that stale
        // generation update the panel.
        if (signal.aborted || this.followers.get(sessionId) !== follower) break
        if (next.done === true) break
        if (isRecordLike(next.value)
          && next.value.type === 'assistant-stream'
          && isRecordLike(next.value.frame)) {
          this.queue.push({
            rpcId: randomId(),
            method: 'session/assistant-stream',
            payload: { sessionId, frame: next.value.frame },
          })
          continue
        }
        if (!isSessionEventEntry(next.value)) {
          throw new TypeError('session/follow emitted an invalid incremental frame')
        }
        this.queue.push({
          rpcId: randomId(),
          method: 'session/event',
          payload: { type: 'session/event', sessionId, event: next.value.event },
        })
      }
      if (!signal.aborted && this.followers.get(sessionId) === follower) {
        throw new Error('session/follow ended unexpectedly')
      }
    } catch (error) {
      if (!signal.aborted && this.followers.get(sessionId) === follower) this.queue.fail(error)
    } finally {
      await iterator.return?.()
      if (this.followers.get(sessionId) === follower) {
        follower.controller.abort(new Error('panel Session follower ended'))
        this.followers.delete(sessionId)
      }
    }
  }

  /**
   * Pump `session/observeState` frames into `session/state` panel events.
   * @param sessionId - session being observed.
   * @param follower - the follower that owns this pump.
   * @param iterator - the state iterator.
   * @param signal - aborted on follower replacement or generation teardown.
   * @param kind - observer kind; only `'state'` is consumed in v1.
   */
  private async pumpSessionObserver(
    sessionId: string,
    follower: SessionFollower,
    iterator: AsyncIterator<unknown>,
    signal: AbortSignal,
    kind: 'state',
  ): Promise<void> {
    try {
      while (!signal.aborted) {
        const next = await iterator.next()
        if (signal.aborted || this.followers.get(sessionId) !== follower) return
        if (next.done === true) throw new Error('session state observation ended unexpectedly')
        const value = next.value
        if (!isRecordLike(value)
          || !Number.isSafeInteger(value.cursor)
          || typeof value.active !== 'boolean'
          || typeof value.running !== 'boolean'
          || (value.queue !== null && !Array.isArray(value.queue))
          || !Array.isArray(value.pendingInput)) {
          throw new TypeError('session/observeState emitted an invalid state')
        }
        this.queue.push({
          rpcId: randomId(),
          method: `session/${kind}`,
          payload: { sessionId, ...value },
        })
      }
    } catch (error) {
      if (!signal.aborted && this.followers.get(sessionId) === follower) throw error
    } finally {
      await iterator.return?.()
    }
  }

  /**
   * Observe one tracked pump so a failure never becomes an unhandled rejection.
   * @param task - pump promise.
   */
  private track(task: Promise<void>): void {
    const tracked = task.catch((error: unknown) => {
      if (!this.signal.aborted) this.queue.fail(error)
    })
    this.tasks.add(tracked)
    void tracked.finally(() => { this.tasks.delete(tracked) })
  }

  /**
   * POST one answer to the gateway's `$events/result` HTTP RPC.
   *
   * `$events/result` is a Gateway-owned endpoint, not a Typert Remote, so it
   * goes through Connection's shared Fetch handler rather than
   * `gateway.invoke`. The response is a `server-response` envelope whose
   * `result.ok` decides success; a rejected envelope becomes a coded throw.
   * @param clientId - the `$events` client id from the ready frame.
   * @param eventId - the waterfall being answered.
   * @param outcome - `next`, `result`, or `rejected`.
   * @param signal - aborted if the connection drops mid-delivery.
   */
  private async sendResult(
    clientId: string,
    eventId: string,
    outcome: RemoteEventOutcome,
    signal: AbortSignal,
  ): Promise<void> {
    const handler = this.fetchHandler
    if (handler === undefined) {
      throw new Error('$events/result transport is unavailable (connection.createSharedFetchHandler missing)')
    }
    const rpcId = randomId()
    const request = new Request('http://dsh.internal/api/$events/result', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId,
        method: '$events/result',
        payload: { args: { clientId, eventId, outcome } },
      }),
      signal,
    })
    const response = await handler.fetch(request, this.peer)
    if (!response.ok) {
      throw new Error(`$events/result transport failed with HTTP ${String(response.status)}: ${await response.text()}`)
    }
    const envelope: unknown = await response.json()
    if (!isRecordLike(envelope)
      || envelope.type !== 'server-response'
      || envelope.rpcId !== rpcId
      || !isRecordLike(envelope.result)
      || typeof envelope.result.ok !== 'boolean') {
      throw new TypeError('$events/result returned an invalid server-response')
    }
    if (envelope.result.ok === true) return
    const error = isRecordLike(envelope.result.error) ? envelope.result.error : {}
    const failure = new Error(
      typeof error.message === 'string' ? error.message : '$events/result was rejected',
    ) as Error & { code?: string; details?: unknown }
    if (typeof error.code === 'string') failure.code = error.code
    if (error.details !== undefined) failure.details = error.details
    throw failure
  }
}

/** A fresh opaque correlation id for host-generated event frames. */
function randomId(): string {
  return `evt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** Map a panel `RespondResult` to the gateway's `$events/result` outcome. */
function respondOutcome(result: RespondResult): RemoteEventOutcome {
  if (result.ok) {
    // ask_user_question panels send {value:{sessionId, answer:{answers:[...]}}};
    // the gateway wants the inner `answer` object as the waterfall value.
    const value = isRecordLike(result.value) && isRecordLike(result.value.answer)
      ? result.value.answer
      : result.value
    return value === undefined ? { kind: 'result' } : { kind: 'result', value }
  }
  return {
    kind: 'rejected',
    error: {
      name: 'Error',
      message: result.error.message,
      code: result.error.code,
      details: result.error.details,
    },
  }
}

/** Validate one `session/follow` snapshot frame. */
function isSessionSnapshot(value: unknown): value is {
  readonly type: 'snapshot'
  readonly cursor: number
  readonly records: readonly unknown[]
  readonly hasMore: boolean
  readonly projections?: unknown
  readonly assistantStream?: unknown
} {
  return isRecordLike(value)
    && value.type === 'snapshot'
    && Number.isSafeInteger(value.cursor)
    && (value.cursor as number) >= -1
    && (value.cursor as number) !== Number.MAX_SAFE_INTEGER
    && Array.isArray(value.records)
    && typeof value.hasMore === 'boolean'
}

/** Validate one durable `{type:'event', event}` history record. */
function isSessionEventEntry(value: unknown): value is {
  readonly type: 'event'
  readonly event: Record<string, unknown>
} {
  return isRecordLike(value) && value.type === 'event' && isRecordLike(value.event)
}

/** Validate the `$events` ready frame. */
function isRemoteEventReady(value: unknown): value is { readonly type: 'ready'; readonly clientId: string } {
  return isRecordLike(value)
    && value.type === 'ready'
    && typeof value.clientId === 'string'
    && value.clientId.length > 0
}

/** Convert a follow snapshot into the panel's `session.history` result shape. */
function historyValue(snapshot: SessionSnapshot): Record<string, unknown> {
  return {
    events: snapshot.records.map((record) => {
      if (!isSessionEventEntry(record)) throw new TypeError('session history carried an invalid record')
      return { event: record.event }
    }),
    hasMore: snapshot.hasMore,
    ...(snapshot.projections === undefined ? {} : { projections: snapshot.projections }),
    ...(snapshot.assistantStream === undefined ? {} : { assistantStream: snapshot.assistantStream }),
    ...(snapshot.snapshotId === undefined ? {} : { snapshotId: snapshot.snapshotId }),
  }
}

/** Convert a `session/events` page into the panel's history result shape. */
function historyPageValue(page: unknown): Record<string, unknown> {
  if (!isRecordLike(page) || !Array.isArray(page.records) || typeof page.hasMore !== 'boolean') {
    throw new TypeError('session/events returned an invalid history page')
  }
  return historyValue({
    cursor: -1,
    records: page.records,
    hasMore: page.hasMore,
    ...(page.projections === undefined ? {} : { projections: page.projections }),
  })
}

/**
 * Read an optional non-negative safe integer from a payload.
 * @param payload - call payload.
 * @param key - field name.
 * @returns the value, or `undefined` when absent.
 * @throws TypeError when present but malformed.
 */
function optionalNonNegativeInteger(payload: unknown, key: string): number | undefined {
  if (!isRecordLike(payload) || !(key in payload) || payload[key] === undefined) return undefined
  const value = payload[key]
  if (!Number.isSafeInteger(value) || (value as number) < 0 || Object.is(value, -0)) {
    throw new TypeError(`${key} must be a non-negative safe integer`)
  }
  return value as number
}

/**
 * Read an optional positive safe integer from a payload.
 * @param payload - call payload.
 * @param key - field name.
 * @returns the value, or `undefined` when absent.
 * @throws TypeError when present but malformed.
 */
function optionalPositiveInteger(payload: unknown, key: string): number | undefined {
  if (!isRecordLike(payload) || !(key in payload) || payload[key] === undefined) return undefined
  const value = payload[key]
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new TypeError(`${key} must be a positive safe integer`)
  }
  return value as number
}

/**
 * One-shot history snapshot when no event generation is running.
 *
 * Opens `session/follow`, reads the opening snapshot, then aborts the
 * subscription — no follower is left behind, so nothing pumps for a session
 * the panel is not watching.
 * @param gateway - host gateway.
 * @param peer - the panel Peer.
 * @param sessionId - session to read.
 * @param outerSignal - caller cancellation.
 * @param maxMessages - optional history bound.
 * @returns the snapshot.
 */
async function oneShotSessionSnapshot(
  gateway: HostGateway,
  peer: HostPeerLike | undefined,
  sessionId: string,
  outerSignal: AbortSignal,
  maxMessages?: number,
): Promise<SessionSnapshot> {
  if (peer === undefined) throw new Error('panel session Peer is unavailable')
  const controller = new AbortController()
  const signal = AbortSignal.any([outerSignal, controller.signal])
  signal.throwIfAborted()
  const source = await openWireStream(
    gateway,
    peer,
    'session/follow',
    {
      args: {
        request: {
          address: { kind: 'session', sessionId },
          activate: false,
          assistantStream: true,
          ...(maxMessages === undefined ? {} : { maxMessages }),
        },
      },
    },
    signal,
  )
  const iterator = withAbort(source, signal)[Symbol.asyncIterator]()
  try {
    const first = await iterator.next()
    if (signal.aborted) throw signal.reason ?? new Error('panel history read aborted')
    if (first.done === true || !isSessionSnapshot(first.value)) {
      throw new TypeError('session/follow did not begin with a snapshot')
    }
    return {
      cursor: first.value.cursor,
      records: first.value.records,
      hasMore: first.value.hasMore,
      ...(first.value.projections === undefined ? {} : { projections: first.value.projections }),
      ...(first.value.assistantStream === undefined ? {} : { assistantStream: first.value.assistantStream }),
    }
  } finally {
    controller.abort(new Error('Session snapshot received'))
    await iterator.return?.(undefined)
  }
}

/**
 * Build the panel adapter the BridgeServer drives RPCs with.
 *
 * Options are read once at construction, so later mutation of the options
 * object cannot change an in-flight event pump. The returned object is a
 * plain structural {@link HostApi}; no gateway package is required to call it.
 * @param options - gateway, optional connection/logger.
 * @returns the bound adapter.
 */
export function createHostApi(options: HostApiOptions): HostApi {
  const gateway = options.gateway
  const connection = options.connection
  const logger = options.logger

  const peer = createPanelPeer(connection, logger)
  const fetchHandler = createFetchHandler(connection, logger)
  const extensionSessions = new ExtensionSessionRegistry()
  let activeEvents: EventGeneration | undefined

  const api: HostApi = {
    async call(call: HostRpcCall): Promise<HostRpcResult> {
      if (!isPanelRpcMethod(call.method)) {
        return notFound(`${call.method} is unavailable`)
      }
      if (call.method === 'session.history') return sessionHistory(call)
      const target = invokeTarget(call)
      if ('error' in target) return { ok: false, error: target.error }
      // Every dispatch names a Peer explicitly (assertPeerLive reads
      // peer.signal); a host that cannot provide one is a reduce/omit-host,
      // answered exactly like the BridgeServer's own missing-api degrade.
      if (peer === undefined) return notFound('session RPC is unavailable on this host')
      try {
        // Deferred Sessions have no history call with which to establish the
        // follower. Open it after materialization and before prompt admission,
        // so the first user/turn events cannot race past the extension.
        if (call.method === 'session.prompt') {
          const sessionId = sessionIdOf(call.payload)
          if (sessionId !== undefined) await activeEvents?.ensureSessionFollow(sessionId, call.signal)
        }
        const value = await gateway.invoke({
          namespace: target.namespace,
          method: target.method,
          args: target.args,
          peer,
          signal: call.signal,
        })
        // Claim ownership only after a successful create/prompt. A failed
        // prompt against a Desktop session must not steal later questions away
        // from the native waterfall.
        if (call.method === 'session.create' || call.method === 'session.prompt') {
          extensionSessions.note(sessionIdOf(call.payload))
          extensionSessions.note(sessionIdOf(value))
          if (typeof value === 'string') extensionSessions.note(value)
        }
        return { ok: true, value }
      } catch (error) {
        return { ok: false, error: normalizeFailure(gateway, error) }
      }
    },

    events(signal: AbortSignal): AsyncIterable<HostEventFrame> {
      const wire = readWireStream(gateway)
      if (peer === undefined || wire === undefined) {
        logger?.info?.(
          peer === undefined
            ? 'dsh-zotero: panel Peer unavailable; panel session RPC disabled'
            : 'dsh-zotero: panel event stream unavailable (host has no wireStream)',
        )
        return EMPTY_EVENT_STREAM
      }
      const generation = new EventGeneration(
        gateway,
        peer,
        fetchHandler,
        extensionSessions,
        logger,
        signal,
      )
      const previous = activeEvents
      activeEvents = generation
      return driveGeneration(generation, previous)
    },

    respond(rpcId: string, result: RespondResult, signal: AbortSignal): Promise<unknown> {
      const generation = activeEvents
      if (generation === undefined) return Promise.resolve({ accepted: false, reason: 'not-pending' })
      // A transport failure must REJECT (the BridgeServer correlates it into a
      // `respond.result` error so the panel keeps its card and can retry).
      // Returning {accepted:false} here would be read as "settled elsewhere"
      // by the panel and silently drop the approval.
      return generation.respond(rpcId, result, signal).catch((error: unknown) => {
        logger?.warn(`dsh-zotero: panel respond failed: ${unexpectedMessage(error)}`)
        throw error
      })
    },
  }

  /**
   * Dispose the previous generation, start the new one, and drain its frames.
   *
   * The `finally` guarantees the queue ends and every follower pump stops even
   * when the BridgeServer consumer aborts mid-frame.
   * @param generation - the new generation.
   * @param previous - the generation it replaces, if any.
   * @returns frames for the BridgeServer event pump.
   */
  async function* driveGeneration(
    generation: EventGeneration,
    previous: EventGeneration | undefined,
  ): AsyncGenerator<HostEventFrame> {
    try {
      await previous?.dispose()
      generation.start()
      yield* generation.events()
    } finally {
      if (activeEvents === generation) activeEvents = undefined
      await generation.dispose()
    }
  }

  /**
   * `session.history` is a snapshot read, not a unary Remote: it opens
   * `session/follow` and returns the panel's history page shape.
   * @param call - the history RPC call.
   * @returns the history page, or a normalized failure.
   */
  async function sessionHistory(call: HostRpcCall): Promise<HostRpcResult> {
    const sessionId = sessionIdOf(call.payload)
    if (sessionId === undefined) return badRequest('session.history requires a non-empty sessionId')
    let beforeSeq: number | undefined
    let maxMessages: number | undefined
    try {
      beforeSeq = optionalNonNegativeInteger(call.payload, 'beforeSeq')
      maxMessages = optionalPositiveInteger(call.payload, 'maxMessages')
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'session.history pagination is invalid')
    }
    // A host without a panel Peer cannot serve any session RPC, including the
    // paging path; answer the same degrade as `call`.
    if (peer === undefined) return notFound('session RPC is unavailable on this host')
    try {
      if (beforeSeq !== undefined) {
        const page = await gateway.invoke({
          namespace: 'session',
          method: 'events',
          args: {
            request: {
              address: { kind: 'session', sessionId },
              beforeSeq,
              ...(maxMessages === undefined ? {} : { maxMessages }),
            },
          },
          peer,
          signal: call.signal,
        })
        return { ok: true, value: historyPageValue(page) }
      }
      const snapshot = activeEvents === undefined
        ? await oneShotSessionSnapshot(gateway, peer, sessionId, call.signal, maxMessages)
        : await activeEvents.openSessionHistory(sessionId, call.signal, maxMessages)
      return { ok: true, value: historyValue(snapshot) }
    } catch (error) {
      return { ok: false, error: normalizeFailure(gateway, error) }
    }
  }

  return api
}
