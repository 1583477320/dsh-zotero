#!/usr/bin/env node
/**
 * dsh-zotero side-panel RPC smoke test (Task P10 / V0).
 *
 * What this verifies against the LIVE host:
 *   1. discovery  — the fixed-port beacon (127.0.0.1:43199-43208) answers
 *                    `/zotero/bridge-config` and hands back a loopback `wsUrl`;
 *   2. token      — the bearer token resolves from `DSH_ZOTERO_TOKEN` or the
 *                    persisted `~/.dsh/zotero-bridge-token` file;
 *   3. handshake  — `hello` first, `hello.ok` within 5s;
 *   4. rpc        — `session.list` returns `rpc.result {ok:true, result}`
 *                    with an `items` array (or a bare array). This is the
 *                    HMR reload proof: an OLD server that only speaks the
 *                    tool-dispatch protocol answers `{t:'error',
 *                    code:'protocol-error'}` or closes the socket;
 *   5. state      — `session.state` for the first session id succeeds;
 *   6. context    — `context.share` returns `{outcome:'injected'|'queued'}`
 *                    (a session is created first when the library is empty);
 *   7. liveness   — a `pong` frame is accepted, and the close is clean.
 *
 * SMOKE-vs-ZOTERO SLOT NOTE: the bridge has ONE active client slot, so this
 * raw client DISPLACES the Zotero panel while it runs. The Zotero extension
 * reconnects with backoff after the smoke disconnects; verifying that
 * reconnection (`zotero_list_libraries` works again) is a REQUIRED
 * follow-up step performed by the caller immediately after this script exits.
 *
 * Dependencies: Node builtins, plus the workspace's `ws` package.
 * Usage:        node scripts/smoke-panel.mjs   (from the workspace root)
 *               DSH_ZOTERO_WS_URL=ws://127.0.0.1:<port>/zotero/bridge \
 *                 DSH_ZOTERO_TOKEN=<hex> node scripts/smoke-panel.mjs
 */

import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

/** Fixed loopback ports the dsh-zotero-bridge discovery beacon tries, in order. */
const BEACON_PORTS = [43199, 43200, 43201, 43202, 43203, 43204, 43205, 43206, 43207, 43208]

/** Discovery and bridge pathnames (must match the protocol module). */
const CONFIG_PATH = '/zotero/bridge-config'
const BRIDGE_PATH = '/zotero/bridge'

/** Per-probe HTTP deadline for one beacon port. */
const PROBE_TIMEOUT_MS = 800
/** Deadline for the TCP+WS upgrade to open. */
const OPEN_TIMEOUT_MS = 3_000
/** Deadline for `hello.ok` after presenting `hello`. */
const HELLO_TIMEOUT_MS = 5_000
/** Deadline for one RPC answer. */
const RPC_TIMEOUT_MS = 5_000
/** Deadline for the server to acknowledge our close. */
const CLOSE_TIMEOUT_MS = 2_000
/** Whole-run budget (V0 requires runtime < 15s). */
const TOTAL_BUDGET_MS = 15_000

/** Capabilities this transport client advertises in `hello`. */
const CLIENT_CAPS = { zoteroVersion: '10.0.8', readOnly: false, supportsReaderText: true }

/** Workspace root: scripts/ lives directly under it. */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** Persisted bridge token, unless `DSH_ZOTERO_TOKEN` is set. */
const TOKEN_FILE = process.env.DSH_ZOTERO_TOKEN_FILE
  ?? path.join(os.homedir(), '.dsh', 'zotero-bridge-token')

const startedAt = Date.now()
const log = (...args) => { console.log(...args) }

/** A failure with a user-facing message; distinct from programmer errors. */
class SmokeError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SmokeError'
  }
}

/**
 * Best-effort UTF-8 for any ws message payload shape.
 * @param {Buffer|ArrayBuffer|Array<Buffer>|string} data - raw ws payload.
 * @returns {string} decoded text.
 */
function toText(data) {
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return String(data)
}

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/**
 * Resolve the `ws` WebSocket constructor from the workspace.
 * `scripts/` cannot see the bridge's dependency by ESM bare-specifier
 * resolution, so try `createRequire` from the bridge package, then the root,
 * then the absolute `wrapper.mjs` path inside the bridge's node_modules.
 * @returns {Promise<Function>} the constructable WebSocket class.
 */
async function loadWebSocket() {
  const candidates = [
    () => {
      const req = createRequire(path.join(ROOT, 'bridge-zotero', 'package.json'))
      const mod = req('ws')
      return mod.WebSocket ?? mod.default ?? mod
    },
    () => {
      const req = createRequire(path.join(ROOT, 'package.json'))
      const mod = req('ws')
      return mod.WebSocket ?? mod.default ?? mod
    },
  ]
  for (const load of candidates) {
    try {
      const ctor = load()
      if (typeof ctor === 'function') return ctor
    } catch {
      // try the next resolution strategy
    }
  }
  const wrapper = path.join(ROOT, 'bridge-zotero', 'node_modules', 'ws', 'wrapper.mjs')
  try {
    const mod = await import(pathToFileURL(wrapper).href)
    const ctor = mod.WebSocket ?? mod.default
    if (typeof ctor === 'function') return ctor
  } catch {
    // reported below
  }
  throw new SmokeError(
    `cannot resolve the \`ws\` package from the workspace (tried bridge-zotero, the workspace root, and ${wrapper})`,
  )
}

/** Refuse any discovery answer that does not name the local bridge. */
function assertLocalBridgeUrl(value, label) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new SmokeError(`${label} returned a malformed wsUrl: ${value}`)
  }
  const host = url.hostname.toLowerCase()
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  if (url.protocol !== 'ws:' || !loopback || url.pathname !== BRIDGE_PATH) {
    throw new SmokeError(`${label} named a non-local bridge URL (refusing): ${value}`)
  }
  return url.href
}

/**
 * One bounded GET of the beacon's config route.
 * Resolves to the response body on HTTP 200, otherwise null; never rejects.
 * @param {number} port - candidate beacon port.
 * @returns {Promise<string|null>}
 */
function getConfig(port) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: CONFIG_PATH,
      // The beacon pins the Host header to the port it bound.
      headers: { Host: `127.0.0.1:${String(port)}`, Accept: 'application/json' },
      timeout: PROBE_TIMEOUT_MS,
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => { resolve(res.statusCode === 200 ? body : null) })
    })
    req.on('error', () => { resolve(null) })
    req.on('timeout', () => { req.destroy(); resolve(null) })
    req.end()
  })
}

/** Find the live bridge: env override first, then the beacon ports in order. */
async function discover() {
  const override = (process.env.DSH_ZOTERO_WS_URL ?? '').trim()
  if (override !== '') {
    return { wsUrl: assertLocalBridgeUrl(override, 'DSH_ZOTERO_WS_URL'), source: 'env override' }
  }
  for (const port of BEACON_PORTS) {
    const body = await getConfig(port)
    if (body === null) continue
    let payload
    try {
      payload = JSON.parse(body)
    } catch {
      continue
    }
    if (payload !== null && typeof payload === 'object' && typeof payload.wsUrl === 'string' && payload.wsUrl !== '') {
      return {
        wsUrl: assertLocalBridgeUrl(payload.wsUrl, `beacon ${String(port)}`),
        source: `beacon ${String(port)}`,
        meta: typeof payload.pid === 'number' ? ` (host pid ${String(payload.pid)})` : '',
      }
    }
  }
  throw new SmokeError(
    `no discovery beacon answered ${CONFIG_PATH} on 127.0.0.1 ports ${String(BEACON_PORTS[0])}-`
    + `${String(BEACON_PORTS[BEACON_PORTS.length - 1])} — is the dsh-zotero-bridge plugin active in the host?`,
  )
}

/** Resolve the bearer token: env override, then the persisted token file. */
function resolveToken() {
  const fromEnv = (process.env.DSH_ZOTERO_TOKEN ?? '').trim()
  if (fromEnv !== '') return { token: fromEnv, source: 'DSH_ZOTERO_TOKEN' }
  let contents
  try {
    contents = fs.readFileSync(TOKEN_FILE, 'utf8')
  } catch (error) {
    const code = error !== null && typeof error === 'object' && 'code' in error ? String(error.code) : 'read error'
    throw new SmokeError(`no bridge token: DSH_ZOTERO_TOKEN is unset and ${TOKEN_FILE} could not be read (${code})`)
  }
  const token = contents.trim()
  if (token === '') throw new SmokeError(`no bridge token: ${TOKEN_FILE} is empty`)
  return { token, source: TOKEN_FILE }
}

/** Wait for one emitter event, rejecting on timeout. */
function waitForEvent(emitter, event, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, args) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      emitter.off(event, onEvent)
      if (error !== undefined) reject(error)
      else resolve(args)
    }
    const onEvent = (...args) => { finish(undefined, args) }
    const timer = setTimeout(() => {
      finish(new SmokeError(`timed out after ${String(timeoutMs)}ms waiting for ${label}`))
    }, timeoutMs)
    emitter.on(event, onEvent)
  })
}

/**
 * Wait for the first frame matching `predicate`, rejecting on a server
 * `error` frame, a socket close, or timeout.
 * @param {object} ws - client socket.
 * @param {(frame: object) => boolean} predicate - frame filter.
 * @param {number} timeoutMs - deadline.
 * @param {string} label - human name for the awaited frame.
 * @returns {Promise<object>} the matching frame.
 */
function waitForFrame(ws, predicate, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, frame) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.off('message', onMessage)
      ws.off('close', onClose)
      if (error !== undefined) reject(error)
      else resolve(frame)
    }
    const timer = setTimeout(() => {
      finish(new SmokeError(`timed out after ${String(timeoutMs)}ms waiting for ${label}`))
    }, timeoutMs)
    const onMessage = (data) => {
      let frame
      try {
        frame = JSON.parse(toText(data))
      } catch {
        return
      }
      if (frame === null || typeof frame !== 'object') return
      if (frame.t === 'error') {
        // Distinguish the old-server signature from any other host error:
        // a tool-dispatch-only server closes the socket on an unknown frame
        // with `protocol-error`, which is the HMR-reload-failed signal.
        if (frame.code === 'protocol-error') {
          finish(new SmokeError(
            `HMR-NOT-RELOADED: server answered {t:'error', code:'protocol-error'} for `
            + `the rpc channel — the OLD tool-dispatch-only bridge is still live`,
          ))
          return
        }
        finish(new SmokeError(`bridge error [${String(frame.code)}]: ${String(frame.message)}`))
        return
      }
      if (predicate(frame)) finish(undefined, frame)
    }
    const onClose = (code, reason) => {
      const text = toText(reason)
      const displaced = Number(code) === 4000 ? 'DISPLACED: ' : ''
      finish(new SmokeError(
        `${displaced}socket closed (${String(code)}${text === '' ? '' : ` ${text}`}) while waiting for ${label}`,
      ))
    }
    ws.on('message', onMessage)
    ws.on('close', onClose)
  })
}

/** The protocol handshake: `hello` first, then `hello.ok`. */
async function handshake(ws, token) {
  await waitForEvent(ws, 'open', OPEN_TIMEOUT_MS, 'socket open')
  ws.send(JSON.stringify({ t: 'hello', token, caps: CLIENT_CAPS }))
  const frame = await waitForFrame(ws, (candidate) => candidate.t === 'hello.ok', HELLO_TIMEOUT_MS, 'hello.ok')
  return frame.caps
}

/** Mint a unique RPC correlation id. */
function mintId(prefix) {
  return `${prefix}-${String(Date.now())}-${String(Math.random().toString(16).slice(2, 8))}`
}

/**
 * Send one `{t:'rpc'}` frame and wait for its matching `rpc.result`.
 *
 * A `protocol-error` answer or a socket close here is the OLD-server
 * signature and is re-thrown with the `HMR-NOT-RELOADED:` prefix so the
 * caller can distinguish it from an ordinary RPC failure.
 * @param {object} ws - open, authenticated socket.
 * @param {string} method - gateway method name.
 * @param {unknown} payload - method arguments.
 * @param {string} label - human label for logging.
 * @returns {Promise<{result: unknown}>} the result value.
 */
async function rpc(ws, method, payload, label) {
  const id = mintId('smoke')
  ws.send(JSON.stringify({ t: 'rpc', id, method, payload }))
  let frame
  try {
    frame = await waitForFrame(ws, (candidate) => candidate.t === 'rpc.result' && candidate.id === id, RPC_TIMEOUT_MS, label)
  } catch (error) {
    // A close while waiting for an rpc answer is the old-server signature
    // as well (the old server protocol-errors unknown frames and closes).
    if (error instanceof SmokeError && error.message.startsWith('socket closed')) {
      throw new SmokeError(
        `HMR-NOT-RELOADED: socket closed while waiting for rpc ${method} — `
        + `the OLD tool-dispatch-only bridge rejected the rpc frame`,
      )
    }
    throw error
  }
  if (frame.ok !== true) {
    throw new SmokeError(`rpc ${method} failed [${String(frame.error?.code ?? 'unknown')}]: ${String(frame.error?.message ?? '')}`)
  }
  return frame.result
}

/**
 * Extract the session items array from a `session.list` result, tolerating
 * the bare-array and `{items}` spellings seen across gateway versions.
 * @param {unknown} result - raw `session.list` result.
 * @returns {Array<object>} the items (possibly empty).
 */
function listOfItems(result) {
  if (Array.isArray(result)) return result
  if (result !== null && typeof result === 'object' && Array.isArray(result.items)) return result.items
  return []
}

/**
 * Pull a session id out of one list item (the gateway has used `sessionId`
 * and `id` spellings).
 * @param {unknown} item - one session-list entry.
 * @returns {string|null} the id, or null when the entry carries none.
 */
function sessionIdOf(item) {
  if (item === null || typeof item !== 'object') return null
  for (const key of ['sessionId', 'id']) {
    const value = item[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return null
}

/**
 * One complete panel-channel pass. Throws `SmokeError` on any deviation.
 * @param {Function} WebSocketCtor - the `ws` package constructor (NOT the
 *   WHATWG `WebSocket` global, which exposes `addEventListener` instead of
 *   the EventEmitter-style `.on`/`.off` this smoke uses).
 */
async function run(WebSocketCtor) {
  const discovery = await discover()
  log(`  discovery : ${discovery.source}${discovery.meta ?? ''} -> ${discovery.wsUrl}`)

  const tokenInfo = resolveToken()
  log(`  token     : ${tokenInfo.token.length} chars from ${tokenInfo.source}`)

  const ws = new WebSocketCtor(discovery.wsUrl)
  // A well-behaved client answers every server `ping` even outside a waiter.
  ws.on('message', (data) => {
    let frame
    try {
      frame = JSON.parse(toText(data))
    } catch {
      return
    }
    if (frame !== null && typeof frame === 'object' && frame.t === 'ping' && ws.readyState === WebSocketCtor.OPEN) {
      ws.send(JSON.stringify({ t: 'pong' }))
    }
  })

  try {
    const caps = await handshake(ws, tokenInfo.token)
    const serverCaps = caps !== null && typeof caps === 'object' ? caps : {}
    log(
      `  hello     : ok (server caps zoteroVersion=${JSON.stringify(String(serverCaps.zoteroVersion ?? ''))},`
      + ` readOnly=${String(serverCaps.readOnly === true)}, supportsReaderText=${String(serverCaps.supportsReaderText === true)})`,
    )

    // --- Step 4: session.list — the HMR reload proof --------------------
    const listed = await rpc(ws, 'session.list', {}, 'session.list')
    const items = listOfItems(listed)
    log(`  session.list: rpc.result ok:true, items=${String(items.length)}`)
    if (items.length === 0 && !(Array.isArray(listed) || (listed !== null && typeof listed === 'object' && 'items' in listed))) {
      // Shape mismatch (not the bare array nor {items} spelling).
      throw new SmokeError(`session.list result had an unexpected shape: ${JSON.stringify(listed).slice(0, 200)}`)
    }

    // --- Step 5: session.state for the first session --------------------
    let sessionId = items.length > 0 ? sessionIdOf(items[0]) : null
    if (sessionId !== null) {
      const state = await rpc(ws, 'session.state', { sessionId }, 'session.state')
      log(`  session.state: rpc.result ok:true (${JSON.stringify(state).slice(0, 160)})`)
    } else {
      log('  session.state: skipped (no session in session.list)')
    }

    // --- Step 6: context.share (create a session first when empty) ------
    if (sessionId === null) {
      const created = await rpc(ws, 'session.create', {}, 'session.create')
      sessionId = sessionIdOf(created)
        ?? (created !== null && typeof created === 'object' && typeof created.sessionId === 'string' ? created.sessionId : null)
      if (sessionId === null) {
        throw new SmokeError(`session.create returned no sessionId: ${JSON.stringify(created).slice(0, 200)}`)
      }
      log(`  session.create: rpc.result ok:true -> ${sessionId}`)
    }

    const share = await rpc(
      ws,
      'context.share',
      { sessionId, context: { kind: 'manual', title: 'smoke', text: 'hello from smoke' } },
      'context.share',
    )
    const outcome = share !== null && typeof share === 'object' && typeof share.outcome === 'string'
      ? share.outcome
      : null
    if (outcome !== 'injected' && outcome !== 'queued') {
      throw new SmokeError(`context.share returned no {outcome:'injected'|'queued'}: ${JSON.stringify(share).slice(0, 200)}`)
    }
    log(`  context.share: rpc.result ok:true, outcome=${outcome}`)

    // --- Step 7: clean close --------------------------------------------
    ws.send(JSON.stringify({ t: 'pong' }))
    const closed = waitForEvent(ws, 'close', CLOSE_TIMEOUT_MS, 'server close acknowledgement')
    ws.close(1000, 'smoke-panel done')
    const [code, reason] = await closed
    const reasonText = toText(reason)
    if (Number(code) !== 1000 && Number(code) !== 1005) {
      throw new SmokeError(`unexpected close code ${String(code)}${reasonText === '' ? '' : ` ${reasonText}`} (expected 1000/1005)`)
    }
    log(`  disconnect: clean close ${String(code)}${reasonText === '' ? '' : ` ${reasonText}`}`)
  } finally {
    if (ws.readyState !== WebSocketCtor.CLOSED) {
      try {
        ws.terminate()
      } catch {
        // already gone
      }
    }
  }
}

async function main() {
  const WebSocketCtor = await loadWebSocket()
  log('dsh-zotero side-panel RPC smoke')
  log(`  workspace : ${ROOT}`)

  await run(WebSocketCtor)

  const elapsed = Date.now() - startedAt
  if (elapsed >= TOTAL_BUDGET_MS) {
    throw new SmokeError(`runtime ${String(elapsed)}ms exceeded the ${String(TOTAL_BUDGET_MS)}ms budget`)
  }
  log(
    '  NOTE      : this client displaced the Zotero panel connection; '
    + 'reconnection MUST be verified agent-side (zotero_list_libraries works again).',
  )
  log(`  elapsed   : ${String(elapsed)}ms`)
  log('PANEL SMOKE PASS')
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`PANEL SMOKE FAIL: ${message}`)
  process.exitCode = 1
})
