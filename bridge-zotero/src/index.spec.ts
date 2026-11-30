/**
 * Plugin-entry contract for the Zotero bridge: metadata, config defaults,
 * the dormant `enabled: false` path, every registration `apply` performs,
 * and teardown. The beacon binds real sockets in production, so it is
 * mocked here; discovery-beacon.spec.ts owns the real binding behaviour.
 *
 * `apply` is exercised against a hand-built fake `ctx` that records
 * `effect`, `get`, `webServer.register`, `webServer.registerUpgrade`,
 * `tools.register`, `systemPrompt.section`, and `logger` calls.
 */

import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { WebRoute, WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import { BEACON_PORTS, BRIDGE_CONFIG_PATH, BRIDGE_PATH } from './protocol.ts'
import { BridgeServer } from './server.ts'
import { ZOTERO_TOOL_NAMES } from './tools.ts'
import { apply as applyPlugin, Config, DEFAULT_CONFIG, inject, name } from './index.ts'

/** One section handed to `systemPrompt.section`. */
interface SectionInput {
  name: string
  order: number
  text: string | ((context: unknown) => string)
}

/** Beacon factory under test; hermetic, never opens a socket. */
const beaconMock = vi.hoisted(() => ({
  start: vi.fn(async (_options: {
    ports: readonly number[]
    hostPort: () => number | undefined
    info: { pid: number; startedAt: string }
    warn: (message: string) => void
  }) => ({ port: 43199, close: async () => {} })),
}))

vi.mock('./discovery-beacon.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./discovery-beacon.ts')>()),
  startDiscoveryBeacon: beaconMock.start,
}))

/** Everything `apply` touches, captured for assertions. */
interface Harness {
  ctx: Context
  upgrades: WebUpgradeRoute[]
  routes: WebRoute[]
  toolDefs: ToolDefinition[]
  toolDisposers: ReturnType<typeof vi.fn>[]
  effects: { label: string | undefined; disposer: () => unknown }[]
  logs: { level: 'info' | 'warn' | 'error'; message: string }[]
  spSections: SectionInput[]
  spDisposers: ReturnType<typeof vi.fn>[]
}

/**
 * Build a fake Cordis context. `effect` runs its body immediately (as the
 * real fiber does) and records the returned disposer; an effect that yields
 * no function is a bug in `apply`, so it throws here.
 */
function makeCtx(options: { host?: string; port?: number | undefined } = {}): Harness {
  const upgrades: WebUpgradeRoute[] = []
  const routes: WebRoute[] = []
  const toolDefs: ToolDefinition[] = []
  const toolDisposers: ReturnType<typeof vi.fn>[] = []
  const effects: { label: string | undefined; disposer: () => unknown }[] = []
  const logs: { level: 'info' | 'warn' | 'error'; message: string }[] = []
  const spSections: SectionInput[] = []
  const spDisposers: ReturnType<typeof vi.fn>[] = []

  // Model the production Service method: `section` reads `this.layers`. A
  // regular function (not an arrow) preserves the real `this` contract, so
  // extracting it unbound makes `this` undefined and throws the exact
  // `Cannot read properties of undefined (reading 'layers')` the live host
  // reported. `apply` must bind the method to this object.
  const systemPrompt = {
    layers: {},
    section: vi.fn(function (this: unknown, section: SectionInput) {
      const self = this as { layers?: unknown } | undefined
      if (self?.layers === undefined) {
        throw new TypeError("Cannot read properties of undefined (reading 'layers')")
      }
      spSections.push(section)
      const dispose = vi.fn()
      spDisposers.push(dispose)
      return dispose
    }),
  }

  const ctx = {
    webServer: {
      host: options.host ?? '127.0.0.1',
      // An explicit `port: undefined` models the pre-bind state.
      port: Object.hasOwn(options, 'port') ? options.port : 51234,
      registerUpgrade: vi.fn((route: WebUpgradeRoute) => {
        upgrades.push(route)
        return () => {}
      }),
      register: vi.fn((route: WebRoute) => {
        routes.push(route)
        return () => {}
      }),
    },
    tools: {
      register: vi.fn((definition: ToolDefinition) => {
        toolDefs.push(definition)
        const dispose = vi.fn()
        toolDisposers.push(dispose)
        return dispose
      }),
    },
    get: vi.fn((key: string) => (key === 'systemPrompt' ? systemPrompt : undefined)),
    on: vi.fn(() => () => {}),
    logger: {
      info: vi.fn((message: unknown) => { logs.push({ level: 'info', message: String(message) }) }),
      warn: vi.fn((message: unknown) => { logs.push({ level: 'warn', message: String(message) }) }),
      error: vi.fn((message: unknown) => { logs.push({ level: 'error', message: String(message) }) }),
    },
    effect: vi.fn((execute: () => unknown, label?: string) => {
      const result = execute()
      if (typeof result !== 'function') {
        throw new Error(`effect ${String(label)} did not return a disposer`)
      }
      // `typeof === 'function'` only narrows `unknown` to `Function`; the
      // recorded shape is the callable disposer.
      const disposer = result as () => unknown
      effects.push({ label, disposer })
      return disposer
    }),
  } as unknown as Context

  return { ctx, upgrades, routes, toolDefs, toolDisposers, effects, logs, spSections, spDisposers }
}

/** A minimal ServerResponse stub for invoking the config route handler. */
function fakeRes(): { writeHead: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> } {
  return { writeHead: vi.fn(), end: vi.fn() }
}

const tempDirs: string[] = []

beforeEach(() => {
  beaconMock.start.mockClear()
})

afterEach(async () => {
  // Restores only spyOn() spies; plain vi.fn() mocks (the beacon) are untouched.
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('plugin metadata', () => {
  it('declares the plugin name and the required services', () => {
    expect(name).toBe('zotero-bridge')
    expect(inject).toContain('webServer')
    expect(inject).toContain('tools')
  })
})

describe('Config', () => {
  it('exports a schemastery schema with the documented defaults', () => {
    expect(Config).toBeDefined()
    expect(DEFAULT_CONFIG).toEqual({
      toolTimeoutMs: 90_000,
      readMaxChars: 32_000,
      beacon: true,
      beaconPorts: [...BEACON_PORTS],
      enabled: true,
    })
    expect(new Config()).toEqual(DEFAULT_CONFIG)
  })

  it('preserves explicit values, including a fixed token and the opt-outs', () => {
    expect(new Config({
      token: 'fixed',
      toolTimeoutMs: 5_000,
      readMaxChars: 1_000,
      beacon: false,
      beaconPorts: [45111],
      enabled: false,
    })).toEqual({
      token: 'fixed',
      toolTimeoutMs: 5_000,
      readMaxChars: 1_000,
      beacon: false,
      beaconPorts: [45111],
      enabled: false,
    })
  })

  it('rejects values outside the documented ranges', () => {
    expect(() => new Config({ toolTimeoutMs: 0 })).toThrow()
    expect(() => new Config({ readMaxChars: 499 })).toThrow()
    expect(() => new Config({ beaconPorts: [0] })).toThrow()
    expect(() => new Config({ beaconPorts: [65_536] })).toThrow()
  })
})

describe('apply', () => {
  it('registers NOTHING when enabled is false — not even a token', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-zotero-disabled-'))
    tempDirs.push(home)
    vi.stubEnv('DSH_HOME', home)
    const harness = makeCtx()

    await applyPlugin(harness.ctx, new Config({ enabled: false }))

    expect(harness.upgrades).toHaveLength(0)
    expect(harness.routes).toHaveLength(0)
    expect(harness.toolDefs).toHaveLength(0)
    expect(harness.effects).toHaveLength(0)
    expect(harness.logs).toHaveLength(0)
    expect(beaconMock.start).not.toHaveBeenCalled()
    expect(existsSync(join(home, 'zotero-bridge-token'))).toBe(false)
  })

  it('mounts the upgrade route, config route, twelve tools, prompt section, and beacon', async () => {
    const harness = makeCtx()

    await applyPlugin(harness.ctx, new Config({ token: 'fixed-token' }))

    expect(harness.upgrades.map((route) => route.path)).toEqual([BRIDGE_PATH])

    const configRoute = harness.routes.find((route) => route.path === BRIDGE_CONFIG_PATH)
    expect(configRoute?.kind).toBe('exact')

    expect(harness.toolDefs.map((tool) => tool.name).sort()).toEqual([...ZOTERO_TOOL_NAMES].sort())
    expect(harness.toolDefs).toHaveLength(12)

    expect(harness.spSections).toHaveLength(1)
    expect(harness.spSections[0]).toMatchObject({ name: 'tool:zotero', order: 108 })
    expect(typeof harness.spSections[0]?.text).toBe('function')

    expect(beaconMock.start).toHaveBeenCalledOnce()
    const beaconOptions = beaconMock.start.mock.calls[0]![0]
    expect(beaconOptions.ports).toEqual([...BEACON_PORTS])
    expect(beaconOptions.hostPort()).toBe(51234)
    expect(beaconOptions.info.pid).toBe(process.pid)
    expect(typeof beaconOptions.warn).toBe('function')

    expect(harness.logs.some((entry) => entry.message.includes('listening on ' + BRIDGE_PATH))).toBe(true)
    expect(harness.logs.some((entry) => entry.message.includes('token from'))).toBe(true)
  })

  it('generates and persists a token when none is configured', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-zotero-home-'))
    tempDirs.push(home)
    vi.stubEnv('DSH_HOME', home)
    const harness = makeCtx()

    await applyPlugin(harness.ctx, new Config())

    expect(existsSync(join(home, 'zotero-bridge-token'))).toBe(true)
    expect(harness.logs.some((entry) => entry.message.includes('new token at'))).toBe(true)
  })

  it('serves the discovery payload, and 503s before the port is bound', async () => {
    const bound = makeCtx({ port: 51234 })
    await applyPlugin(bound.ctx, new Config({ token: 'fixed-token', beacon: false }))
    const route = bound.routes.find((entry) => entry.path === BRIDGE_CONFIG_PATH)!
    const res = fakeRes()

    route.handler({ method: 'GET' } as never, res as never)

    expect(res.writeHead).toHaveBeenCalledWith(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    const body = JSON.parse(String(res.end.mock.calls[0]?.[0])) as { wsUrl: string; beacon: boolean }
    expect(body.wsUrl).toBe(`ws://127.0.0.1:51234${BRIDGE_PATH}`)
    expect(body.beacon).toBe(false)

    const unbound = makeCtx({ port: undefined })
    await applyPlugin(unbound.ctx, new Config({ token: 'fixed-token', beacon: false }))
    const unboundRoute = unbound.routes.find((entry) => entry.path === BRIDGE_CONFIG_PATH)!
    const unboundRes = fakeRes()

    unboundRoute.handler({} as never, unboundRes as never)

    expect(unboundRes.writeHead).toHaveBeenCalledWith(503)
    expect(unboundRes.end).toHaveBeenCalledOnce()
  })

  it('does not start a beacon when beacon is disabled', async () => {
    const harness = makeCtx()
    await applyPlugin(harness.ctx, new Config({ token: 'fixed-token', beacon: false }))
    expect(beaconMock.start).not.toHaveBeenCalled()
  })

  it('skips the beacon when the host binds a non-loopback interface', async () => {
    const harness = makeCtx({ host: '10.0.0.7' })
    await applyPlugin(harness.ctx, new Config({ token: 'fixed-token' }))
    expect(beaconMock.start).not.toHaveBeenCalled()
  })

  it('closes a beacon that finishes binding after the effect was disposed', async () => {
    let finishBind: ((value: { port: number; close: () => Promise<void> }) => void) | undefined
    beaconMock.start.mockImplementationOnce(
      () => new Promise<{ port: number; close: () => Promise<void> }>((resolve) => { finishBind = resolve }),
    )
    const harness = makeCtx()

    await applyPlugin(harness.ctx, new Config({ token: 'fixed-token' }))
    const beaconEffect = harness.effects.find((entry) => entry.label === 'dsh-zotero: discovery beacon')!
    await beaconEffect.disposer()

    const close = vi.fn(async () => {})
    finishBind!({ port: 43201, close })

    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
  })

  it('registers a disposer for every effect and tears the whole plugin down', async () => {
    const beaconClose = vi.fn(async () => {})
    beaconMock.start.mockResolvedValueOnce({ port: 43200, close: beaconClose })
    const serverClose = vi.spyOn(BridgeServer.prototype, 'close')
    const harness = makeCtx()

    await applyPlugin(harness.ctx, new Config({ token: 'fixed-token' }))

    expect(harness.effects.length).toBeGreaterThanOrEqual(5)
    for (const entry of harness.effects) expect(typeof entry.disposer).toBe('function')

    // The beacon binds asynchronously; let it settle so the disposer owns it.
    await vi.waitFor(() => expect(beaconMock.start).toHaveBeenCalledOnce())
    await Promise.resolve()

    // Cordis runs disposers in reverse registration order.
    for (const entry of [...harness.effects].reverse()) await entry.disposer()

    expect(serverClose).toHaveBeenCalledOnce()
    expect(beaconClose).toHaveBeenCalledOnce()
    for (const dispose of harness.toolDisposers) expect(dispose).toHaveBeenCalledOnce()
    for (const dispose of harness.spDisposers) expect(dispose).toHaveBeenCalledOnce()
  })
})
