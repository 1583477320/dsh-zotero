#!/usr/bin/env node
/**
 * dsh-zotero bridge — transport-layer end-to-end smoke test.
 *
 * What this verifies against the LIVE host:
 *   1. discovery   — the fixed-port beacon answers `/zotero/bridge-config`
 *                    on the first free port of 43199..43208 and hands back a
 *                    loopback `wsUrl`;
 *   2. token       — the bearer token resolves from `DSH_ZOTERO_TOKEN` or the
 *                    persisted `~/.dsh/zotero-bridge-token` file;
 *   3. handshake   — socket opens, the FIRST frame is `hello` with caps, and
 *                    the server answers `hello.ok` within the 5s deadline;
 *   4. liveness    — a `pong` frame is accepted and the socket survives
 *                    (the server's own ping cadence is 30s, deliberately
 *                    beyond this smoke's budget);
 *   5. disconnect  — a clean, code-1000 close, acknowledged by the server.
 *
 * DEVIATIONS FROM THE PLAN (documented, deliberate):
 *   - Plan Task 11 had this script DISPATCH tool calls (send `tool.call`,
 *     await `tool.result`). That is impossible against this bridge: the wire
 *     contract is tool-dispatch ONLY, server → client; `BridgeServer.attach`
 *     closes any socket that sends anything but `tool.result`/`pong` after
 *     `hello`. Library read/write smoke is therefore exercised at agent level
 *     (the registered `zotero_*` tools driving the real Zotero client), which
 *     is the only path that can actually execute Zotero handlers.
 *   - The bridge has a SINGLE active client slot, so this raw client
 *     DISPLACES the Zotero extension while it runs. The Zotero client
 *     reconnects ~250-500ms after being displaced; verifying that
 *     reconnection (`bridge state: ready` / `zotero_list_libraries` working
 *     again) is a REQUIRED follow-up step performed immediately after this
 *     script exits, and is noted in its output.
 *
 * Dependencies: Node builtins only, plus the workspace's `ws` package.
 * Usage:        node scripts/smoke.mjs   (from the workspace root)
 *               DSH_ZOTERO_WS_URL=ws://127.0.0.1:<port>/zotero/bridge \
 *                 DSH_ZOTERO_TOKEN=<hex> node scripts/smoke.mjs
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
/** Deadline for the server to acknowledge our close. */
const CLOSE_TIMEOUT_MS = 2_000
/** Whole-run budget. */
const TOTAL_BUDGET_MS = 20_000
/** How many times to retry if the Zotero client wins the slot race. */
const MAX_ATTEMPTS = 3
/** How long to let the server digest an unsolicited `pong`. */
const LIVENESS_SETTLE_MS = 100

/** Capabilities this transport client advertises in `hello`. */
const CLIENT_CAPS = { zoteroVersion: 'unknown', readOnly: false, supportsReaderText: true }

/** Workspace root: scripts/ lives directly under it. */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** Persisted bridge token, unless `DSH_ZOTERO_TOKEN_FILE` points elsewhere. */
const TOKEN_FILE = process.env.DSH_ZOTERO_TOKEN_FILE ?? path.join(os.homedir(), '.dsh', 'zotero-bridge-token')

const startedAt = Date.now()
const log = (...args) => { console.log(...args) }

/** A failure with a user-facing message; distinct from programmer errors. */
class SmokeError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SmokeError'
  }
}

/** Best-effort UTF-8 for any ws message payload shape. */
function toText(data) {
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return String(data)
}

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/**
 * Resolve the `ws` WebSocket constructor from the workspace.
 *
 * `scripts/` cannot see the bridge's dependency by ESM bare-specifier
 * resolution (the workspace root does not depend on `ws` directly), so try
 * `createRequire` from the bridge package, then the root, then fall back to
 * the absolute `wrapper.mjs` path inside the bridge's node_modules.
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

/**
 * One complete transport pass: discover → token → hello → liveness → close.
 * Throws `SmokeError` (prefix `DISPLACED:` when the Zotero client won the
 * single-slot race, which the caller may retry).
 * @param {Function} WebSocket - the `ws` constructor.
 */
async function runAttempt(WebSocket) {
  const discovery = await discover()
  log(`  discovery : ${discovery.source}${discovery.meta ?? ''} -> ${discovery.wsUrl}`)

  const tokenInfo = resolveToken()
  log(`  token     : ${tokenInfo.token.length} chars from ${tokenInfo.source}`)

  const ws = new WebSocket(discovery.wsUrl)
  // A well-behaved client answers every server `ping` even outside a waiter.
  ws.on('message', (data) => {
    let frame
    try {
      frame = JSON.parse(toText(data))
    } catch {
      return
    }
    if (frame !== null && typeof frame === 'object' && frame.t === 'ping' && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ t: 'pong' }))
    }
  })
  let closeInfo = null
  ws.on('close', (code, reason) => { closeInfo = { code: Number(code), text: toText(reason) } })

  try {
    const caps = await handshake(ws, tokenInfo.token)
    const serverCaps = caps !== null && typeof caps === 'object' ? caps : {}
    log(
      `  hello     : ok (server caps zoteroVersion=${JSON.stringify(String(serverCaps.zoteroVersion ?? ''))},`
      + ` readOnly=${String(serverCaps.readOnly === true)}, supportsReaderText=${String(serverCaps.supportsReaderText === true)})`,
    )

    // Liveness: the server pings every 30s (PING_INTERVAL_MS), longer than
    // this smoke's budget, so prove the reply vocabulary is accepted instead:
    // an unsolicited `pong` must not trip the post-auth protocol gate.
    ws.send(JSON.stringify({ t: 'pong' }))
    await delay(LIVENESS_SETTLE_MS)
    if (ws.readyState !== WebSocket.OPEN) {
      if (closeInfo !== null && closeInfo.code === 4000) {
        throw new SmokeError(`DISPLACED: the Zotero bridge client reconnected and took the slot after ${String(LIVENESS_SETTLE_MS)}ms`)
      }
      throw new SmokeError(
        `socket not OPEN after the pong frame (close ${String(closeInfo?.code ?? 'n/a')}${closeInfo?.text ? ` ${closeInfo.text}` : ''})`,
      )
    }
    log('  liveness  : pong accepted, socket stayed OPEN (server ping cadence is 30s, beyond this budget)')

    // Clean disconnect: arm the waiter first, then close with code 1000.
    const closed = waitForEvent(ws, 'close', CLOSE_TIMEOUT_MS, 'server close acknowledgement')
    ws.close(1000, 'smoke done')
    const [code, reason] = await closed
    const reasonText = toText(reason)
    if (Number(code) !== 1000 && Number(code) !== 1005) {
      if (Number(code) === 4000) throw new SmokeError('DISPLACED: the Zotero bridge client took the slot during our close')
      throw new SmokeError(`unexpected close code ${String(code)}${reasonText === '' ? '' : ` ${reasonText}`} (expected 1000/1005)`)
    }
    log(`  disconnect: clean close ${String(code)}${reasonText === '' ? '' : ` ${reasonText}`}`)
  } finally {
    // Never leak a socket if an assertion failed mid-run.
    if (ws.readyState !== WebSocket.CLOSED) {
      try {
        ws.terminate()
      } catch {
        // already gone
      }
    }
  }
}

async function main() {
  const WebSocket = await loadWebSocket()
  log('dsh-zotero bridge transport smoke')
  log(`  workspace : ${ROOT}`)

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (Date.now() - startedAt > TOTAL_BUDGET_MS) {
      throw new SmokeError(`total budget of ${String(TOTAL_BUDGET_MS)}ms exceeded`)
    }
    if (attempt > 1) log(`  retry     : attempt ${String(attempt)} of ${String(MAX_ATTEMPTS)}`)
    try {
      await runAttempt(WebSocket)
      break
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const retryable = message.startsWith('DISPLACED') && attempt < MAX_ATTEMPTS
      if (!retryable) throw error
      log(`  retry     : ${message} — retrying`)
      await delay(150)
    }
  }

  const elapsed = Date.now() - startedAt
  log(
    '  NOTE      : this transport client displaced the Zotero bridge client; '
    + 'reconnection MUST be verified agent-side (zotero_list_libraries works again / bridge state: ready).',
  )
  log(`  elapsed   : ${String(elapsed)}ms`)
  if (elapsed >= TOTAL_BUDGET_MS) {
    throw new SmokeError(`runtime ${String(elapsed)}ms exceeded the ${String(TOTAL_BUDGET_MS)}ms budget`)
  }
  log('SMOKE PASS')
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`SMOKE FAIL: ${message}`)
  process.exitCode = 1
})
