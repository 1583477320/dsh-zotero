/**
 * Bridge WebSocket carrier: token-authenticated connection registry and
 * tool-call dispatch to the connected Zotero extension.
 *
 * The route this server backs (`/zotero/bridge`) lives OUTSIDE the /api trust
 * fence, so the bridge brings its own authentication: a bearer token
 * presented in the `hello` frame within {@link HELLO_TIMEOUT_MS}. The route
 * is also the only surface where a browser page could reach a loopback
 * service, so {@link BridgeServer.handleUpgrade} enforces a DNS-rebinding
 * gate: an upgrade is accepted only when the `Origin` header is absent (the
 * Zotero bootstrap extension sends no Origin) or names a loopback host.
 *
 * One active connection at a time: a new authenticated socket replaces the
 * previous one (the old socket is closed and its in-flight tool calls settle
 * as `bridge-closed`).
 *
 * The Zotero protocol is tool-dispatch only — there is no rpc/respond
 * waterfall and no event stream. After `hello`, a client may send only
 * `tool.result` and `pong`; any other frame is a protocol violation and
 * closes the socket.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import {
  HELLO_TIMEOUT_MS,
  PING_INTERVAL_MS,
  parseFrame,
  type BridgeCaps,
  type BridgeFrame,
  type ServerFrame,
  type ToolErrorCode,
} from './protocol.ts'
import { verifyToken } from './token.ts'

/**
 * Error thrown by {@link BridgeServer.requestTool}; the tool registry turns
 * it into an `isError` tool result rather than letting it kill the turn.
 */
export class BridgeToolError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'BridgeToolError'
  }
}

/** Dependencies the bridge needs from the plugin. */
export interface BridgeServerDeps {
  /** Bearer token the extension must present in `hello`. */
  token: string
  /** Default per-tool-call timeout in ms. */
  toolTimeoutMs: number
  /** Capabilities to echo in `hello.ok` (the SERVER's snapshot, not the client's). */
  caps: BridgeCaps
  /**
   * The `zotero_*` names that mutate the library. When the connected
   * extension's `hello` advertises `readOnly: true`, {@link requestTool}
   * refuses these names with `bad-args` before anything reaches Zotero.
   */
  readOnlyToolNames?: ReadonlySet<string>
  /** Seconds a fresh socket may take to present `hello`; defaults to {@link HELLO_TIMEOUT_MS}. */
  helloTimeoutMs?: number
  /** Server ping cadence; defaults to {@link PING_INTERVAL_MS}. */
  pingIntervalMs?: number
}

/** One in-flight tool call awaiting the extension's `tool.result`. */
interface PendingTool {
  /** Resolve the caller with the extension's result. Idempotent. */
  resolve: (result: unknown) => void
  /** Reject the caller with a local {@link BridgeToolError}. Idempotent. */
  reject: (error: BridgeToolError) => void
  /** Drop the timeout timer and the abort listener; safe to call twice. */
  dispose: () => void
}

/** A socket that passed authentication and owns the single active slot. */
interface ReadyConnection {
  /** The authenticated WebSocket. */
  ws: WebSocket
  /**
   * Remote address captured at upgrade time. Kept for diagnostics and any
   * future loopback pinning; authentication itself is the bearer token plus
   * the Origin gate in {@link BridgeServer.handleUpgrade}.
   */
  remoteAddress: string | undefined
  /**
   * Origin captured at upgrade time. The gate already ran at upgrade; the
   * value is retained so an accepted connection is fully describeable.
   */
  origin: string | undefined
  /** Capabilities the extension advertised in its `hello`. */
  clientCaps: BridgeCaps
  /** Cadence timer that sends `ping` and enforces the liveness deadline. */
  ping: NodeJS.Timeout
  /** Timestamp of the last `pong`, for the 2x-ping-interval liveness check. */
  lastPong: number
}

/** Send one server frame as JSON, unless the socket is already gone. */
function sendFrame(ws: WebSocket, frame: ServerFrame): void {
  // The socket can die between a readiness check and this write (teardown
  // races); refusing writes on dead sockets keeps every caller simple.
  if (ws.readyState !== WebSocket.OPEN) return
  ws.send(JSON.stringify(frame))
}

/**
 * Decode one ws message payload to text. node ws delivers Buffers in
 * practice, but the public type also allows a fragmented buffer list and an
 * ArrayBuffer, so all three shapes are handled.
 * @param data - ws message payload.
 * @returns the decoded UTF-8 text.
 */
export function messageToText(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  return Buffer.from(data).toString('utf8')
}

/**
 * Whether an `Origin` header may reach the bridge. WebSockets have no
 * same-origin policy, so a malicious page can open a socket to
 * `127.0.0.1:<port>` directly; the Origin header is the only signal that
 * distinguishes a local page from a remote one.
 *
 * Absence is allowed on purpose: the Zotero side is a bootstrap extension
 * (a plain script, not a browser document) and sends no Origin at all. A
 * browser page always sends one, so "no Origin" cannot be forged by a page.
 * When present, an `http:`/`https:` origin must have a loopback host — a
 * foreign host, `file:`, or a lookalike such as `localhost.evil.example` is
 * rejected.
 *
 * Two further shapes are accepted because Zotero 10's bootstrap WebSocket
 * cannot present a loopback http origin: Gecko creates the socket from a
 * system-principal chrome context, which serializes the origin as `null`
 * (or as a `chrome:`/`resource:`/`jar:` URI depending on the build). A web
 * page can also produce `null` through a sandboxed opaque-origin frame, so
 * `null` is only accepted when the upgrade's `Host` header itself names a
 * loopback address — a DNS-rebinding client connects to the rebound
 * hostname and sends that as Host. The privileged URI schemes cannot be
 * produced by a web page at all (the browser, not the page, sets Origin on
 * a WebSocket), so they pass unconditionally. The bearer token presented in
 * `hello` remains the actual authenticator; this gate is defense in depth.
 * @param origin - the `Origin` request header, or `undefined` when absent.
 * @param hostHeader - the `Host` request header, used to scope `null` origins.
 * @returns true when the upgrade may proceed.
 */
export function isLoopbackOrigin(origin: string | undefined, hostHeader?: string): boolean {
  if (origin === undefined) return true
  if (origin === 'null') return isLoopbackHostHeader(hostHeader)
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol === 'chrome:' || url.protocol === 'resource:' || url.protocol === 'jar:') return true
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase()
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  // user:pass@ loopback origins are not something a real page can present
  // and are not part of the accepted shape, so refuse them too.
  return loopback && url.username === '' && url.password === ''
}

/**
 * Whether a `Host` header names a loopback authority (port is ignored).
 *
 * Scopes `Origin: null` upgrades: a legitimate local client connects to
 * `127.0.0.1:<port>` and sends that as Host, while a rebinding client
 * connects to the attacker's hostname and sends it instead.
 * @param hostHeader - the `Host` request header.
 * @returns true for loopback literals and `localhost`, with or without a port.
 */
function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (typeof hostHeader !== 'string' || hostHeader === '') return false
  let hostname = hostHeader
  if (hostname.charAt(0) === '[') {
    const close = hostname.indexOf(']')
    if (close === -1) return false
    hostname = hostname.slice(0, close + 1)
  } else {
    const colon = hostname.lastIndexOf(':')
    if (colon !== -1 && hostname.indexOf(':') === colon) hostname = hostname.slice(0, colon)
  }
  const host = hostname.toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

/**
 * Token-authenticated bridge server. Construct once per plugin instance;
 * dispose with {@link close}.
 */
export class BridgeServer {
  /** The noServer acceptor the host's upgrade listener delegates to. */
  private readonly wss = new WebSocketServer({ noServer: true })
  /** The single authenticated socket, or null when none is connected. */
  private current: ReadyConnection | null = null
  /** Tool calls dispatched but not yet settled by the extension. */
  private readonly pendingTools = new Map<string, PendingTool>()
  /** Set by {@link close}; makes close and handleUpgrade idempotent. */
  private closed = false

  constructor(private readonly deps: BridgeServerDeps) {}

  /**
   * Handle one HTTP upgrade for the bridge path.
   *
   * Captures the remote address and Origin before the socket is handed to
   * ws, applies the DNS-rebinding Origin gate, then transfers the socket to
   * the internal `WebSocketServer` (`noServer: true`). The socket is
   * destroyed — not answered — when the origin is foreign, so a probing
   * page gets no confirmation that a service is listening.
   *
   * @param req - upgrade request (carries remote address and Origin).
   * @param socket - raw socket transferred by the HTTP server.
   * @param head - bytes already read after the upgrade headers.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.closed) {
      socket.destroy()
      return
    }
    const origin = req.headers.origin
    if (!isLoopbackOrigin(origin, req.headers.host)) {
      socket.destroy()
      return
    }
    const remoteAddress = req.socket.remoteAddress
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.attach(ws, remoteAddress, origin)
    })
  }

  /**
   * Request one Zotero action from the connected extension.
   *
   * The call is dispatched with a fresh UUID and an `expiresAt` deadline;
   * the extension answers with `tool.result` for that id. The caller's
   * abort signal and the per-call timeout both withdraw the call with
   * `tool.cancel` before settling locally, so a late Zotero execution
   * cannot outlive the model's interest in it.
   *
   * @param name - tool name (also the wire action name).
   * @param args - validated tool arguments.
   * @param signal - caller cancellation (abort settles the call as cancelled).
   * @param timeoutMs - per-call budget; defaults to the plugin config value.
   * @param sessionId - optional owning Agent session, forwarded to Zotero.
   * @returns the extension's result.
   * @throws BridgeToolError synchronously when no Zotero is connected
   *   (`zotero-not-running`), when the signal is already aborted
   *   (`bridge-closed`), or when a read-only client is asked to mutate
   *   (`bad-args`).
   * @throws BridgeToolError asynchronously when the call times out
   *   (`timeout`), the connection is replaced or closed (`bridge-closed`),
   *   or the extension reports a failure (its own `ToolError` code).
   */
  requestTool(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    timeoutMs: number = this.deps.toolTimeoutMs,
    sessionId?: string,
  ): Promise<unknown> {
    const conn = this.current
    if (conn === null) {
      throw new BridgeToolError('zotero-not-running', 'no Zotero is connected to the bridge')
    }
    // A caller that already aborted must not dispatch: the abort listener
    // below does not replay for pre-aborted signals, so the call would
    // otherwise reach Zotero and execute despite the cancellation.
    if (signal.aborted) {
      throw new BridgeToolError('bridge-closed', 'tool call cancelled before dispatch')
    }
    // Honour the extension's advertised read-only mode at the gateway, not
    // by trusting the extension to refuse: the model should get a clean
    // bad-args result instead of a half-executed write.
    if (conn.clientCaps.readOnly && this.deps.readOnlyToolNames?.has(name) === true) {
      throw new BridgeToolError(
        'bad-args',
        `tool "${name}" is not available: the connected Zotero client is read-only`,
      )
    }
    const id = randomUUID()
    const expiresAt = Date.now() + timeoutMs
    return new Promise<unknown>((resolve, reject) => {
      let timer: NodeJS.Timeout
      let settled = false
      const dispose = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
      }
      const settleOk = (result: unknown): void => {
        if (settled) return
        settled = true
        dispose()
        this.pendingTools.delete(id)
        resolve(result)
      }
      const settleErr = (error: BridgeToolError): void => {
        if (settled) return
        settled = true
        dispose()
        this.pendingTools.delete(id)
        reject(error)
      }
      const cancel = (error: BridgeToolError): void => {
        // Withdraw the call first: Zotero may still be mid-operation, and a
        // timed-out or cancelled action must not land after the caller left.
        sendFrame(conn.ws, { t: 'tool.cancel', id })
        settleErr(error)
      }
      const onAbort = (): void => {
        cancel(new BridgeToolError('bridge-closed', 'tool call cancelled before Zotero answered'))
      }
      timer = setTimeout(() => {
        cancel(new BridgeToolError('timeout', `zotero tool "${name}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      signal.addEventListener('abort', onAbort, { once: true })
      this.pendingTools.set(id, { resolve: settleOk, reject: settleErr, dispose })
      conn.ws.send(JSON.stringify({
        t: 'tool.call',
        id,
        name,
        args,
        expiresAt,
        ...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
      } satisfies ServerFrame), (error) => {
        // Teardown race: if the write fails, the socket's close handler
        // settles the same call with the same code; this is the defensive
        // second settle (the idempotency flag makes it a no-op when the
        // close path already won).
        if (error !== undefined && error !== null) {
          settleErr(new BridgeToolError('bridge-closed', `bridge socket failed before delivery: ${error.message}`))
        }
      })
    })
  }

  /**
   * Whether the connected extension can serve `zotero_get_reader_text`.
   * Read by the plugin when it (re)registers that tool.
   * @returns true only for a live connection whose `hello` advertised it.
   */
  readerTextSupported(): boolean {
    return this.current?.clientCaps.supportsReaderText ?? false
  }

  /**
   * The connected extension's advertised capabilities, or undefined when no
   * authenticated client owns the slot.
   * @returns the peer caps snapshot, or undefined.
   */
  clientCaps(): BridgeCaps | undefined {
    return this.current?.clientCaps
  }

  /** @returns whether an authenticated extension currently owns the slot. */
  hasConnection(): boolean {
    return this.current !== null
  }

  /**
   * Terminate the server: drop the active socket, reject every in-flight
   * tool call, terminate all clients, and close the acceptor.
   *
   * Idempotent: a second call returns immediately (ws throws "The server is
   * not running" when closing an already-closed server).
   *
   * @returns a promise resolving after the acceptor has stopped.
   */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.replaceConnection('bridge closed')
    // Terminate rather than close: the graceful handshake can wait up to
    // the 30s close timeout on a wedged peer, and teardown has no reason to.
    for (const ws of this.wss.clients) ws.terminate()
    await new Promise<void>((resolve, reject) => {
      this.wss.close((error) => {
        // Acceptor close cannot fail here: close() is idempotent and every
        // client is terminated above, so the noServer acceptor only has to
        // report that the last client socket emitted close.
        if (error === undefined) resolve()
        else reject(error)
      })
    })
  }

  /**
   * Register an open, not-yet-authenticated socket and arm the hello timer.
   * @param ws - socket just completed the HTTP upgrade.
   * @param remoteAddress - peer address captured at upgrade time.
   * @param origin - Origin captured at upgrade time.
   */
  private attach(ws: WebSocket, remoteAddress: string | undefined, origin: string | undefined): void {
    const helloTimeoutMs = this.deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS
    let authed = false
    let terminated = false
    let helloTimer: NodeJS.Timeout | undefined

    /**
     * Fail the socket: best-effort `error` frame, then close. `terminated`
     * makes this idempotent so a timeout racing an in-flight bad frame
     * cannot send two error frames or close twice.
     */
    const terminate = (errorCode: string, message: string, closeCode: number): void => {
      if (terminated) return
      terminated = true
      if (helloTimer !== undefined) {
        clearTimeout(helloTimer)
        helloTimer = undefined
      }
      sendFrame(ws, { t: 'error', code: errorCode, message })
      ws.close(closeCode, message)
    }

    helloTimer = setTimeout(() => {
      terminate('auth-failed', `no hello frame within ${helloTimeoutMs}ms`, 4001)
    }, helloTimeoutMs)

    const onMessage = (data: Buffer | ArrayBuffer | Buffer[]): void => {
      if (terminated) return
      const frame = parseFrame(messageToText(data))
      if (!authed) {
        // The FIRST frame must be hello — anything else is a failed handshake.
        if (frame === undefined || frame.t !== 'hello') {
          terminate('auth-failed', 'first frame must be hello', 4002)
          return
        }
        // Constant-time comparison: a remote must not learn the token one
        // timing sample at a time.
        if (!verifyToken(this.deps.token, frame.token)) {
          terminate('auth-failed', 'invalid bridge token', 4002)
          return
        }
        if (helloTimer !== undefined) {
          clearTimeout(helloTimer)
          helloTimer = undefined
        }
        authed = true
        this.promote(ws, remoteAddress, origin, frame.caps)
        return
      }
      if (frame === undefined) {
        terminate('protocol-error', 'unparseable frame after hello', 4003)
        return
      }
      if (frame.t !== 'tool.result' && frame.t !== 'pong') {
        terminate('protocol-error', `unexpected ${frame.t} frame after hello`, 4003)
        return
      }
      this.handleReadyFrame(ws, frame)
    }
    const onClose = (): void => {
      if (helloTimer !== undefined) {
        clearTimeout(helloTimer)
        helloTimer = undefined
      }
      // A closing socket must not take the slot away from a replacement
      // that authenticated in the meantime — only the owner drops the slot.
      if (this.current !== null && this.current.ws === ws) this.replaceConnection('the Zotero connection closed')
    }
    ws.on('message', onMessage)
    ws.on('close', onClose)
    ws.on('error', onClose)
  }

  /**
   * Promote an authenticated socket to the single active slot.
   *
   * Replaces any previous owner first (closing it and settling its pending
   * tools), then answers `hello.ok` with the SERVER's caps and starts the
   * ping/liveness cadence.
   *
   * @param ws - the authenticated socket.
   * @param remoteAddress - peer address captured at upgrade time.
   * @param origin - Origin captured at upgrade time.
   * @param clientCaps - capabilities the extension advertised in `hello`.
   */
  private promote(
    ws: WebSocket,
    remoteAddress: string | undefined,
    origin: string | undefined,
    clientCaps: BridgeCaps,
  ): void {
    // Single-active-slot rule: the newcomer wins. replaceConnection settles
    // the old owner's pending tools as bridge-closed before this connection
    // can receive any dispatch.
    this.replaceConnection('a newer Zotero connection replaced this one')
    const pingIntervalMs = this.deps.pingIntervalMs ?? PING_INTERVAL_MS
    const ping = setInterval(() => {
      const active = this.current
      // The interval can already be queued when a replacement clears it; a
      // tick belonging to a superseded socket must not ping or kill.
      if (active === null || active.ws !== ws) return
      if (Date.now() - active.lastPong >= 2 * pingIntervalMs) {
        // No pong within twice the ping cadence: the extension is wedged.
        // terminate() (not close()) cannot be answered by a dead peer.
        ws.terminate()
        return
      }
      sendFrame(ws, { t: 'ping' })
    }, pingIntervalMs)
    this.current = { ws, remoteAddress, origin, clientCaps, ping, lastPong: Date.now() }
    // Echo the SERVER's caps: the client learns what the bridge supports
    // (e.g. the negotiated reader-text budget), not what it just told us.
    sendFrame(ws, { t: 'hello.ok', caps: this.deps.caps })
  }

  /**
   * Dispatch one post-auth frame. Only `tool.result` and `pong` reach here;
   * every other shape was already rejected in {@link attach}.
   * @param ws - the socket the frame arrived on.
   * @param frame - the parsed, vocabulary-checked frame.
   */
  private handleReadyFrame(ws: WebSocket, frame: Extract<BridgeFrame, { t: 'tool.result' | 'pong' }>): void {
    if (frame.t === 'pong') {
      // The pong proves the peer is alive; refresh the liveness deadline.
      if (this.current !== null && this.current.ws === ws) this.current.lastPong = Date.now()
      return
    }
    this.settleTool(frame)
  }

  /** Settle the pending call the extension just answered, if it is still pending. */
  private settleTool(frame: Extract<BridgeFrame, { t: 'tool.result' }>): void {
    const pending = this.pendingTools.get(frame.id)
    // Unknown ids (late answers for already-timed-out calls) are ignored so
    // one stale receipt cannot disturb the live connection.
    if (pending === undefined) return
    this.pendingTools.delete(frame.id)
    pending.dispose()
    if (frame.ok) pending.resolve(frame.result)
    else pending.reject(new BridgeToolError(frame.error.code, frame.error.message || 'zotero action failed'))
  }

  /**
   * Close the current connection (if any) and settle its in-flight calls.
   * @param message - `bridge-closed` message the pending callers see.
   */
  private replaceConnection(message: string): void {
    const conn = this.current
    if (conn === null) return
    this.current = null
    clearInterval(conn.ping)
    if (conn.ws.readyState === WebSocket.OPEN || conn.ws.readyState === WebSocket.CONNECTING) {
      conn.ws.close(4000, 'replaced')
    }
    this.rejectAllPending(new BridgeToolError('bridge-closed', message))
  }

  /**
   * Settle every pending tool call with one local error.
   * @param error - the `bridge-closed` error each caller receives.
   */
  private rejectAllPending(error: BridgeToolError): void {
    for (const [id, pending] of this.pendingTools) {
      // Deleting during Map iteration is defined and lets the idempotency
      // flags inside each caller treat a racing settle as a no-op.
      this.pendingTools.delete(id)
      pending.dispose()
      pending.reject(error)
    }
  }
}
