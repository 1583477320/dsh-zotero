/**
 * `dsh-zotero-bridge`: token-authenticated WebSocket bridge for the Zotero
 * bootstrap extension plus the twelve text-only `zotero_*` tools.
 *
 * The bridge mounts its own upgrade route (`/zotero/bridge`) on the host
 * webserver, OUTSIDE the /api trust fence — so it brings its own bearer-token
 * authentication (first frame `hello` within {@link HELLO_TIMEOUT_MS}). The
 * extension executes every action in-process against the user's live library
 * and returns plain text; this plugin owns discovery, token verification,
 * tool registration, and timeouts.
 *
 * Opt-in by design: nothing is registered unless this plugin appears in the
 * composition, and `enabled: false` leaves the fiber completely dormant. No
 * dsh core code is touched.
 *
 * @module dsh-zotero-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import type { WebRoute, WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-tools'
import {
  BEACON_PORTS,
  BRIDGE_CONFIG_PATH,
  BRIDGE_PATH,
  bridgeConfigPayload,
  DEFAULT_ZOTERO_READ_MAX_CHARS,
  MIN_ZOTERO_READ_MAX_CHARS,
  type BridgeInstanceInfo,
} from './protocol.ts'
import {
  isLoopbackBindAddress,
  startDiscoveryBeacon,
  type DiscoveryBeacon,
} from './discovery-beacon.ts'
import { resolveToken } from './token.ts'
import { BridgeServer } from './server.ts'
import { registerZoteroTools, ZOTERO_WRITE_TOOL_NAMES } from './tools.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'zotero-bridge'

/** Services required by this plugin. */
export const inject = ['webServer', 'tools'] as const

/** Default per-tool-call budget (ms). */
const DEFAULT_TOOL_TIMEOUT_MS = 90_000

/** Default: advertise a fixed-port discovery beacon so a random host port stays discoverable. */
const DEFAULT_BEACON = true

/** Default: the plugin participates in the composition until told otherwise. */
const DEFAULT_ENABLED = true

/**
 * Defaults asserted by the test suite and used to build {@link Config}.
 * Kept as one constant so the schema and the documented values cannot drift.
 */
export const DEFAULT_CONFIG: Readonly<{
  toolTimeoutMs: number
  readMaxChars: number
  beacon: boolean
  beaconPorts: readonly number[]
  enabled: boolean
}> = {
  toolTimeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
  readMaxChars: DEFAULT_ZOTERO_READ_MAX_CHARS,
  beacon: DEFAULT_BEACON,
  beaconPorts: [...BEACON_PORTS],
  enabled: DEFAULT_ENABLED,
}

/** Instance metadata the discovery endpoints advertise. */
const INSTANCE_INFO: BridgeInstanceInfo = {
  pid: process.pid,
  startedAt: new Date().toISOString(),
}

/** Plugin config: deployment-varying tunables only; the wire contract stays fixed. */
export interface Config {
  /** Fixed bearer token. When absent, a token is generated on first boot and persisted under the dsh home (0600). */
  token?: string
  /** Per-tool-call timeout in ms. Defaults to 90000. */
  toolTimeoutMs?: number
  /** Upper bound on one `zotero_get_reader_text` result. Defaults to 32000; minimum 500. */
  readMaxChars?: number
  /**
   * Advertise a fixed-port discovery beacon on loopback. Defaults to true:
   * DSH Desktop assigns a random port, so without a beacon the extension can
   * only find this host by scanning the ephemeral range.
   */
  beacon?: boolean
  /** Candidate beacon ports, tried in order. Defaults to {@link BEACON_PORTS}. */
  beaconPorts?: number[]
  /** When false the plugin registers nothing at all. Defaults to true. */
  enabled?: boolean
}

/** The shape after schemastery applies its defaults to every field. */
type ResolvedConfig = Required<Omit<Config, 'token'>> & Pick<Config, 'token'>

export const Config: z<Config, ResolvedConfig> = z.object({
  token: z.string(),
  toolTimeoutMs: z.number().step(1).min(1).default(DEFAULT_CONFIG.toolTimeoutMs),
  readMaxChars: z.number().step(1).min(MIN_ZOTERO_READ_MAX_CHARS).default(DEFAULT_CONFIG.readMaxChars),
  beacon: z.boolean().default(DEFAULT_CONFIG.beacon),
  beaconPorts: z.array(z.number().step(1).min(1).max(65535)).default([...DEFAULT_CONFIG.beaconPorts]),
  enabled: z.boolean().default(DEFAULT_CONFIG.enabled),
})

/**
 * Mount the bridge: resolve the token, register the upgrade route, the
 * discovery route, the beacon, the twelve tools, and an optional
 * system-prompt section — every resource owned by a `ctx.effect` so HMR and
 * unload dispose it.
 *
 * @param ctx - Cordis context.
 * @param resolved - configuration after schemastery validation and defaults.
 */
export async function apply(ctx: Context, resolved: ResolvedConfig): Promise<void> {
  // Dormant by configuration: return before touching the filesystem or any
  // service, so a disabled plugin leaves no token file, route, or tool behind.
  if (resolved.enabled === false) return

  const tokenRes = await resolveToken(resolved.token)

  const server = new BridgeServer({
    token: tokenRes.token,
    toolTimeoutMs: resolved.toolTimeoutMs,
    // The SERVER's snapshot: unknown Zotero version until a client connects,
    // writes allowed (the v1 default), reader text always attempted.
    caps: { zoteroVersion: '', readOnly: false, supportsReaderText: true },
    // A client advertising readOnly is refused at the gateway for these five
    // names with `bad-args`, before anything reaches Zotero.
    readOnlyToolNames: ZOTERO_WRITE_TOOL_NAMES,
  })

  const upgradeRoute: WebUpgradeRoute = {
    path: BRIDGE_PATH,
    handler: (req, socket, head) => { server.handleUpgrade(req, socket, head) },
  }
  ctx.effect(() => ctx.webServer.registerUpgrade(upgradeRoute), 'dsh-zotero: bridge upgrade route')
  // Async disposer: HMR/unload waits for the bridge to go fully silent
  // (active socket, pending calls, acceptor) before continuing.
  ctx.effect(() => () => server.close(), 'dsh-zotero: bridge server')

  // Zero-config discovery endpoint: the extension fetches this to learn the
  // bridge WebSocket URL without any manual configuration. The answer carries
  // no secret; the WebSocket itself authenticates every client with the token.
  const hostPort = (): number | undefined => ctx.webServer.port
  const configRoute: WebRoute = {
    kind: 'exact',
    path: BRIDGE_CONFIG_PATH,
    handler: (_req, res) => {
      const port = hostPort()
      if (port === undefined) {
        res.writeHead(503)
        res.end()
        return
      }
      const body = JSON.stringify(bridgeConfigPayload(port, INSTANCE_INFO))
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(body)
    },
  }
  ctx.effect(() => ctx.webServer.register(configRoute), 'dsh-zotero: bridge-config route')

  // DSH Desktop starts the host with `--port 0`, so the Web port is different
  // on every launch. A beacon on the first free BEACON_PORTS port advertises
  // the real URL, which keeps discovery to a bounded probe list. Remote
  // deployments bind a concrete interface address and are skipped: their
  // clients cannot use a 127.0.0.1 answer anyway.
  mountDiscoveryBeacon(ctx, resolved, hostPort)

  ctx.effect(() => {
    const disposers = registerZoteroTools(ctx, server, {
      toolTimeoutMs: resolved.toolTimeoutMs,
      readMaxChars: resolved.readMaxChars,
    })
    return () => {
      for (const dispose of disposers.values()) dispose()
    }
  }, 'dsh-zotero: tools')

  // The service is not in `inject`, so a composition without it simply omits
  // the section. Bind the extracted method to its service instance: calling
  // `section(...)` unbound would make `this` undefined inside the service and
  // throw `Cannot read properties of undefined (reading 'layers')` on
  // `this.layers.effect(...)` during activation.
  const systemPrompt = ctx.get('systemPrompt') as {
    section?: (section: { name: string; order: number; text: () => string }) => () => void
  } | undefined
  const section = typeof systemPrompt?.section === 'function'
    ? systemPrompt.section.bind(systemPrompt)
    : undefined
  if (section !== undefined) {
    ctx.effect(() => section({
      name: 'tool:zotero',
      order: 108,
      text: () => "A Zotero bridge may be connected. Use zotero_get_selected / zotero_search_items to read the user's "
        + 'library and zotero_get_reader_text for the open document; write tools (zotero_create_item, zotero_update_item, '
        + 'zotero_add_tag, zotero_create_note, zotero_append_note) modify the live library. '
        + 'Never assume library content you have not read.',
    }), 'dsh-zotero: system prompt')
  }

  ctx.logger.info(
    tokenRes.generated
      ? `zotero bridge: new token at ${tokenRes.file}`
      : `zotero bridge: token from ${tokenRes.file}`,
  )
  ctx.logger.info('zotero bridge: listening on ' + BRIDGE_PATH)
}

/**
 * Advertise the bridge on a fixed loopback port so the extension can find a
 * randomly assigned Web port (DSH Desktop passes `--port 0`).
 *
 * The effect owns the beacon's lifetime: HMR and unload close it, so a
 * reloaded plugin never leaks a listening socket. Binding is asynchronous and
 * the disposer can race it — a beacon that finishes binding after disposal is
 * closed immediately instead of leaking. Binding failures are diagnostics
 * only: the bridge itself is unaffected, and the extension still has the
 * scan path.
 *
 * @param ctx - Cordis context owning the effect.
 * @param resolved - validated plugin configuration.
 * @param hostPort - getter for the port the host webserver actually bound.
 */
function mountDiscoveryBeacon(
  ctx: Context,
  resolved: ResolvedConfig,
  hostPort: () => number | undefined,
): void {
  if (!resolved.beacon) {
    ctx.logger.info('zotero bridge: discovery beacon disabled by configuration')
    return
  }
  if (!isLoopbackBindAddress(ctx.webServer.host)) {
    ctx.logger.info(
      `zotero bridge: discovery beacon skipped; the host binds ${ctx.webServer.host}, which is not loopback`,
    )
    return
  }
  ctx.effect(() => {
    let beacon: DiscoveryBeacon | undefined
    let disposed = false
    void startDiscoveryBeacon({
      hostPort,
      ports: resolved.beaconPorts,
      info: INSTANCE_INFO,
      warn: (message: string) => { ctx.logger.warn(message) },
    }).then((started) => {
      if (started === undefined) return
      // A disposal that raced the asynchronous bind still has to release the port.
      if (disposed) {
        void started.close()
        return
      }
      beacon = started
      ctx.logger.info(
        `zotero bridge: discovery beacon on http://127.0.0.1:${String(started.port)}${BRIDGE_CONFIG_PATH}`,
      )
    }, (error: unknown) => {
      ctx.logger.warn(
        `zotero bridge: discovery beacon failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    })
    return () => {
      disposed = true
      const bound = beacon
      beacon = undefined
      return bound?.close()
    }
  }, 'dsh-zotero: discovery beacon')
}
