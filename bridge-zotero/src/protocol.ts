/**
 * Wire contract between the dsh Zotero bridge plugin and the Zotero extension.
 *
 * Zero-dependency module (pure types, constants, and a parser): both the
 * plugin (node) and the Zotero bootstrap extension (plain JS) import this
 * contract, so the frame shapes can never drift between the two halves.
 *
 * Frames are one JSON object per WebSocket message, discriminated by `t`.
 * Correlation ids (`id`) are minted by the requestor and echoed by the
 * responder; they are opaque strings, never parsed.
 *
 * Unlike the browser bridge this protocol carries two channels over the same
 * socket: tool dispatch (`tool.call`/`tool.result`) and a side-panel RPC
 * waterfall (`rpc`/`rpc.result`, `respond`/`respond.result`) with server-push
 * `event` frames for streaming deltas and approval requests.
 *
 * @module
 */

/** WebSocket pathname the bridge plugin registers on the host webserver. */
export const BRIDGE_PATH = '/zotero/bridge'

/** Zero-config discovery endpoint: returns `{ wsUrl }` for the extension. */
export const BRIDGE_CONFIG_PATH = '/zotero/bridge-config'

/**
 * Fixed loopback ports the plugin's discovery beacon tries, in order.
 *
 * DSH Desktop launches its host with `--port 0`, so every launch lands on a
 * different OS-assigned port and no fixed list of real ports can find it. The
 * beacon binds the first free port of this range and answers
 * {@link BRIDGE_CONFIG_PATH} with the real bridge URL, which turns discovery
 * into a handful of bounded probes.
 *
 * The range starts at 43199 on purpose: 43189-43198 belong to the browser
 * bridge's beacon, which is live on the same machine, and the two must never
 * compete for a port.
 */
export const BEACON_PORTS = [43199, 43200, 43201, 43202, 43203, 43204, 43205, 43206, 43207, 43208] as const

/**
 * Ports a local dsh may serve on without the beacon: the CLI default and the
 * ports operators historically picked. Probed after any remembered URL.
 */
export const LEGACY_BRIDGE_PORTS = [3080, 3081, 3090, 14389] as const

/** Seconds a fresh socket may take to present `hello` before it is closed. */
export const HELLO_TIMEOUT_MS = 5_000

/** Server-side ping cadence; the client answers `pong` to prove liveness. */
export const PING_INTERVAL_MS = 30_000

/** Default character budget for `zotero_get_reader_text` output. */
export const DEFAULT_ZOTERO_READ_MAX_CHARS = 32_000

/** Smallest reader-text budget a config may request (still carries a paragraph). */
export const MIN_ZOTERO_READ_MAX_CHARS = 500

/** Error codes a tool call may settle with. Open set: consumers must tolerate unknown codes. */
export type ToolErrorCode =
  | 'no-active-tab'
  | 'content-unavailable'
  | 'action-failed'
  | 'timeout'
  | 'bridge-closed'
  | 'bad-args'
  | 'internal'
  /** Zotero is not running or no extension is connected to the bridge. */
  | 'zotero-not-running'

/** One tool-call failure: stable machine code plus human text for the model. */
export interface ToolError {
  /** Machine-readable failure kind; may be a code this build does not know. */
  code: ToolErrorCode
  /** Human text shown to the model. */
  message: string
}

/**
 * Capabilities negotiated in `hello`/`hello.ok`. The extension executes every
 * action in-process, so these bounds tell the plugin what it may assume about
 * the connected Zotero instance.
 */
export interface BridgeCaps {
  /** Zotero application version reported by the extension (e.g. `10.0.8`). */
  zoteroVersion: string
  /** When true the extension refuses write tools; the plugin honours it. */
  readOnly: boolean
  /** When true `zotero_get_reader_text` can extract the open reader's text. */
  supportsReaderText: boolean
}

/**
 * Conservative caps used when a hello omits the field entirely (an older
 * extension). Unknown version, writes allowed (the v1 default), no reader text.
 */
export const DEFAULT_BRIDGE_CAPS = { zoteroVersion: '', readOnly: false, supportsReaderText: false } as const satisfies BridgeCaps

/**
 * Result the panel returns for a server `event` (an approval card, a user
 * question, ...). `details` is mandatory on failure: the parser never
 * defaults a missing object to `{}`, so a truncated frame is rejected.
 */
export type RespondResult =
  | { ok: true; value?: unknown }
  | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }

/** Frames sent by the Zotero extension to the bridge plugin. */
export type ClientFrame =
  /** First frame, within HELLO_TIMEOUT_MS of socket open. */
  | { t: 'hello'; token: string; caps: BridgeCaps }
  /** Result of a previously dispatched tool call. */
  | { t: 'tool.result'; id: string; ok: true; result: unknown }
  | { t: 'tool.result'; id: string; ok: false; error: ToolError }
  /** Panel-originated RPC call; the server answers with `rpc.result`. */
  | { t: 'rpc'; id: string; method: string; payload: unknown }
  /** Panel answer to a server `event`; the server answers with `respond.result`. */
  | { t: 'respond'; id: string; rpcId: string; result: RespondResult }
  /** Liveness reply. */
  | { t: 'pong' }

/** Frames sent by the bridge plugin to the Zotero extension. */
export type ServerFrame =
  /** Accepted after a valid `hello`. */
  | { t: 'hello.ok'; caps: BridgeCaps }
  /** A model-requested Zotero action to execute in the connected instance. */
  | { t: 'tool.call'; id: string; name: string; args: Record<string, unknown>; expiresAt: number; sessionId?: string }
  /** Withdraw a tool call that timed out or whose caller was cancelled. */
  | { t: 'tool.cancel'; id: string }
  /** Liveness probe. */
  | { t: 'ping' }
  /** Fatal connection error; the client should re-authenticate. */
  | { t: 'error'; code: string; message: string }
  /** Outcome of a panel `rpc` call: a value, or a machine-readable failure. */
  | { t: 'rpc.result'; id: string; ok: true; result: unknown }
  | { t: 'rpc.result'; id: string; ok: false; error: { code: string; message: string } }
  /** Outcome of delivering a panel `respond` answer for an event. */
  | { t: 'respond.result'; id: string; ok: true; result: unknown }
  | { t: 'respond.result'; id: string; ok: false; error: { code: string; message: string } }
  /** Server-push frame (streaming delta, approval request) for an open RPC. */
  | { t: 'event'; frame: { rpcId: string; method: string; payload: unknown } }

/** Any frame on the wire. */
export type BridgeFrame = ClientFrame | ServerFrame

/**
 * RPC methods the side panel may call, in v1. These are gateway method names;
 * exact payload contracts land in Task P2.
 */
export const PANEL_RPC_METHODS = [
  // List the sessions the panel may see or resume.
  'session.list',
  // Create (or resume) a session and return its id.
  'session.create',
  // Send a prompt and receive streamed `event` deltas for the session.
  'session.prompt',
  // Stop an in-flight prompt for a session.
  'session.cancel',
  // Read the stored message history of a session.
  'session.history',
  // Read the provider/model catalog and the default selection.
  'session.modelCatalog',
  // Select the provider/model (and optional reasoning effort) for a session.
  'session.selectModel',
  // Read a session's projections (model selection, permissions, ...).
  'session.projections',
  // Hand Zotero context (selection or reader text) to the next prompt.
  'context.share',
  // List the permission presets usable as the new-session default.
  'permissionPresets.catalog',
  // Switch THIS session's permission preset (dsh-browser uses the same call).
  // rc.1 has no `session.setPermission`; the Host exposes `/permission <preset>`
  // as a slash command instead, which applies to the RUNNING session.
  'commands.execute',
  // Hide one known session from the workspace grouping surfaces. This is what
  // the official Web UI's session "delete" does — rc.1 has no destructive
  // session delete at all, and archiving is reversible.
  'workspace.archiveSession',
  // Describe the `permission` settings namespace (revision + value).
  'settings.describe',
  // Persist one encoded file upload and stage its receipt for a later prompt.
  'fileUploads.upload',
] as const

/** Literal union of every method in {@link PANEL_RPC_METHODS}. */
export type PanelRpcMethod = (typeof PANEL_RPC_METHODS)[number]

/** Type guard for the panel RPC method whitelist. */
export function isPanelRpcMethod(method: string): method is PanelRpcMethod {
  return (PANEL_RPC_METHODS as readonly string[]).includes(method)
}

/**
 * Type guard: is this frame one the SERVER may send? Client-only shapes
 * (hello/tool.result/pong/rpc/respond) narrow out, so server-side consumers
 * never dispatch on their own request vocabulary.
 * @param frame - parsed frame.
 * @returns true for server-sendable frames.
 */
export function isServerFrame(frame: BridgeFrame): frame is ServerFrame {
  switch (frame.t) {
    case 'hello.ok':
    case 'tool.call':
    case 'tool.cancel':
    case 'ping':
    case 'error':
    case 'rpc.result':
    case 'respond.result':
    case 'event':
      return true
    default:
      return false
  }
}

/**
 * Parse one WebSocket message into a frame. Strict: arrays, non-objects,
 * unknown `t` values, and malformed payloads all yield `undefined`, so a
 * consumer can drop a bad message without a try/catch.
 * @param text - raw message text.
 * @returns the frame, or `undefined` when the message is not a valid frame.
 */
export function parseFrame(text: string): BridgeFrame | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const frame = value as Record<string, unknown>
  if (typeof frame.t !== 'string') return undefined
  switch (frame.t) {
    case 'hello': {
      if (typeof frame.token !== 'string') return undefined
      // An older extension omits caps; fill conservative defaults so the
      // token still authenticates and consumers see a complete frame.
      if (frame.caps === undefined) return { t: 'hello', token: frame.token, caps: DEFAULT_BRIDGE_CAPS }
      return isCaps(frame.caps) ? { t: 'hello', token: frame.token, caps: frame.caps } : undefined
    }
    case 'tool.result':
      if (typeof frame.id !== 'string') return undefined
      if (frame.ok === true && 'result' in frame) {
        return { t: 'tool.result', id: frame.id, ok: true, result: frame.result }
      }
      return isToolError(frame.error)
        ? { t: 'tool.result', id: frame.id, ok: false, error: frame.error }
        : undefined
    case 'rpc':
      // The payload VALUE may be any JSON value; only the key must exist.
      return typeof frame.id === 'string' && typeof frame.method === 'string' && 'payload' in frame
        ? { t: 'rpc', id: frame.id, method: frame.method, payload: frame.payload }
        : undefined
    case 'respond':
      return typeof frame.id === 'string' && typeof frame.rpcId === 'string'
        && isRespondResult(frame.result)
        ? { t: 'respond', id: frame.id, rpcId: frame.rpcId, result: frame.result }
        : undefined
    case 'pong':
      return { t: 'pong' }
    case 'hello.ok':
      return isCaps(frame.caps) ? { t: 'hello.ok', caps: frame.caps } : undefined
    case 'tool.call':
      if (frame.sessionId !== undefined
        && (typeof frame.sessionId !== 'string' || frame.sessionId.trim() === '')) return undefined
      return typeof frame.id === 'string' && typeof frame.name === 'string'
        && typeof frame.args === 'object' && frame.args !== null && !Array.isArray(frame.args)
        && typeof frame.expiresAt === 'number' && Number.isFinite(frame.expiresAt) && frame.expiresAt > 0
        ? {
            t: 'tool.call',
            id: frame.id,
            name: frame.name,
            args: frame.args as Record<string, unknown>,
            expiresAt: frame.expiresAt,
            ...(typeof frame.sessionId === 'string' ? { sessionId: frame.sessionId } : {}),
          }
        : undefined
    case 'tool.cancel':
      return typeof frame.id === 'string' ? { t: 'tool.cancel', id: frame.id } : undefined
    case 'ping':
      return { t: 'ping' }
    case 'error':
      return typeof frame.code === 'string' && typeof frame.message === 'string'
        ? { t: 'error', code: frame.code, message: frame.message }
        : undefined
    case 'rpc.result':
      if (typeof frame.id !== 'string' || (frame.ok !== true && frame.ok !== false)) return undefined
      if (frame.ok === true) {
        // Success requires the `result` KEY, whatever its value.
        return 'result' in frame ? { t: 'rpc.result', id: frame.id, ok: true, result: frame.result } : undefined
      }
      return isFrameError(frame.error)
        ? { t: 'rpc.result', id: frame.id, ok: false, error: frame.error }
        : undefined
    case 'respond.result':
      if (typeof frame.id !== 'string' || (frame.ok !== true && frame.ok !== false)) return undefined
      if (frame.ok === true) {
        return 'result' in frame ? { t: 'respond.result', id: frame.id, ok: true, result: frame.result } : undefined
      }
      return isFrameError(frame.error)
        ? { t: 'respond.result', id: frame.id, ok: false, error: frame.error }
        : undefined
    case 'event': {
      const body = frame.frame
      if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
      const event = body as Record<string, unknown>
      return typeof event.rpcId === 'string' && typeof event.method === 'string' && 'payload' in event
        ? { t: 'event', frame: { rpcId: event.rpcId, method: event.method, payload: event.payload } }
        : undefined
    }
    default:
      return undefined
  }
}

/** Validate a caps object: all three fields are required and typed. */
function isCaps(value: unknown): value is BridgeCaps {
  if (typeof value !== 'object' || value === null) return false
  const caps = value as Record<string, unknown>
  return typeof caps.zoteroVersion === 'string'
    && typeof caps.readOnly === 'boolean'
    && typeof caps.supportsReaderText === 'boolean'
}

/** Validate a tool error: open code set, but both fields are strings. */
export function isToolError(value: unknown): value is ToolError {
  return typeof value === 'object' && value !== null
    && typeof (value as Record<string, unknown>).code === 'string'
    && typeof (value as Record<string, unknown>).message === 'string'
}

/**
 * Validate a {@link RespondResult}: `ok:true` carries an optional `value`;
 * `ok:false` requires an error with string `code`/`message` and an OBJECT
 * `details` — a missing or mistyped details field rejects the frame (no
 * defaulting to `{}`).
 * @param value - candidate result.
 * @returns true when the value is a well-formed respond result.
 */
export function isRespondResult(value: unknown): value is RespondResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const result = value as Record<string, unknown>
  if (result.ok === true) return true
  if (result.ok !== false) return false
  const error = result.error
  if (typeof error !== 'object' || error === null || Array.isArray(error)) return false
  const details = (error as Record<string, unknown>).details
  return typeof (error as Record<string, unknown>).code === 'string'
    && typeof (error as Record<string, unknown>).message === 'string'
    && typeof details === 'object' && details !== null && !Array.isArray(details)
}

/** Validate an `rpc.result`/`respond.result` error: string code and message. */
function isFrameError(value: unknown): value is { code: string; message: string } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && typeof (value as Record<string, unknown>).code === 'string'
    && typeof (value as Record<string, unknown>).message === 'string'
}

/**
 * Answer of the discovery endpoint ({@link BRIDGE_CONFIG_PATH}), served by
 * the host route and by the fixed-port beacon.
 *
 * `pid` and `startedAt` are optional instance metadata: they let the
 * extension tell several local dsh instances apart, and an older plugin
 * simply omits them.
 */
export interface BridgeConfigPayload {
  /** Bridge WebSocket URL the extension should open. */
  wsUrl: string
  /** True when a fixed-port discovery beacon (not the host route) answered. */
  beacon: boolean
  /** Host process id, for telling several local instances apart. */
  pid?: number
  /** Host start time as an ISO 8601 string. */
  startedAt?: string
}

/** Instance metadata the discovery endpoints advertise. */
export interface BridgeInstanceInfo {
  /** Host process id. */
  pid?: number
  /** Host start time as an ISO 8601 string. */
  startedAt?: string
}

/**
 * Build a discovery answer naming the host's real bridge URL.
 * @param port - port the host webserver actually bound.
 * @param info - optional instance metadata.
 * @param beacon - mark the answer as coming from a beacon rather than the host route.
 * @returns the payload to serialize.
 */
export function bridgeConfigPayload(
  port: number,
  info: BridgeInstanceInfo = {},
  beacon = false,
): BridgeConfigPayload {
  return {
    wsUrl: `ws://127.0.0.1:${String(port)}${BRIDGE_PATH}`,
    beacon,
    ...(info.pid === undefined ? {} : { pid: info.pid }),
    ...(info.startedAt === undefined ? {} : { startedAt: info.startedAt }),
  }
}

/**
 * Whether a URL names the local bridge: `ws:` on a loopback host with the
 * Zotero bridge path. Discovered answers must satisfy this, so a stray local
 * service that happens to answer the path cannot send the extension
 * off-machine.
 * @param url - candidate bridge URL.
 * @returns true for loopback `ws:` URLs on {@link BRIDGE_PATH}.
 */
export function isLoopbackBridgeUrl(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'ws:') return false
  const hostname = parsed.hostname.toLowerCase()
  const loopback = hostname === '127.0.0.1'
    || hostname === 'localhost'
    || hostname === '[::1]'
    || hostname === '::1'
  return loopback && parsed.pathname === BRIDGE_PATH
}

/**
 * Parse a discovery answer from its raw JSON text. Unknown fields are
 * ignored, instance metadata is only kept when well formed, and an answer
 * that does not name the local Zotero bridge is rejected outright.
 * @param text - raw response body of the discovery endpoint.
 * @returns the normalized payload (with `beacon` always present), or
 *   `undefined` when it is not usable.
 */
export function parseBridgeConfigPayload(text: string): BridgeConfigPayload | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const body = value as Record<string, unknown>
  if (typeof body.wsUrl !== 'string' || !isLoopbackBridgeUrl(body.wsUrl)) return undefined
  return {
    wsUrl: body.wsUrl,
    beacon: body.beacon === true,
    ...(typeof body.pid === 'number' && Number.isInteger(body.pid) && body.pid > 0 ? { pid: body.pid } : {}),
    ...(typeof body.startedAt === 'string' && body.startedAt !== '' ? { startedAt: body.startedAt } : {}),
  }
}
