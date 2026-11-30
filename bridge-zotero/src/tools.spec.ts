/**
 * Tool contract for the Zotero bridge: the exact twelve-name surface,
 * per-tool parameter requiredness, the single-text output contract,
 * registration disposal, argument normalization, and — the load-bearing
 * case — the SYNCHRONOUS throw boundary at `server.requestTool()`.
 *
 * `BridgeServer.requestTool` throws synchronously for `zotero-not-running`,
 * a pre-aborted signal, and a read-only write attempt. A bare `.catch()` on
 * the returned promise would miss all three, so every dispatcher here must
 * use `try { await ... } catch`. These tests fail loudly if that regresses.
 */

import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { BridgeToolError, type BridgeServer } from './server.ts'
import {
  ZOTERO_TOOL_NAMES,
  ZOTERO_WRITE_TOOL_NAMES,
  createZoteroToolCall,
  defineZoteroTools,
  registerZoteroTools,
  type ZoteroToolsOptions,
} from './tools.ts'

/** Timeout and reader budget every assertion in this file uses. */
const OPTIONS: ZoteroToolsOptions = { toolTimeoutMs: 45_000, readMaxChars: 32_000 }

/** The v1 surface, in registration order. */
const EXPECTED_NAMES = [
  'zotero_list_libraries',
  'zotero_list_collections',
  'zotero_search_items',
  'zotero_get_item',
  'zotero_get_selected',
  'zotero_get_reader_text',
  'zotero_list_notes',
  'zotero_create_item',
  'zotero_update_item',
  'zotero_add_tag',
  'zotero_create_note',
  'zotero_append_note',
] as const

/** The five names that mutate the live library. */
const WRITE_NAMES = [
  'zotero_create_item',
  'zotero_update_item',
  'zotero_add_tag',
  'zotero_create_note',
  'zotero_append_note',
] as const

/** A fake `requestTool` implementation, defaulting to a successful text result. */
type RequestTool = ReturnType<typeof vi.fn>

function makeHarness(requestTool: RequestTool = vi.fn(async () => ({ text: 'ok' }))) {
  const registered: ToolDefinition[] = []
  const toolDisposers: ReturnType<typeof vi.fn>[] = []
  const ctx = {
    tools: {
      register: vi.fn((definition: ToolDefinition) => {
        registered.push(definition)
        const dispose = vi.fn()
        toolDisposers.push(dispose)
        return dispose
      }),
    },
  } as unknown as Context
  const server = { requestTool } as unknown as BridgeServer
  return { ctx, server, requestTool, registered, toolDisposers }
}

/** Run one registered definition with a hand-built execution context. */
function run(definition: ToolDefinition, args: Record<string, unknown>, exec: unknown): Promise<unknown> {
  return definition.execute(args, exec as ToolRunContext)
}

/** Index the twelve definitions by name. */
function byName(tools: readonly ToolDefinition[]): Map<string, ToolDefinition> {
  return new Map(tools.map((tool) => [tool.name, tool]))
}

/** The compiled JSON-Schema `required` list of one registered definition. */
function requiredOf(definition: ToolDefinition): string[] {
  return (definition.parameters as { required?: string[] }).required ?? []
}

describe('defineZoteroTools', () => {
  it('defines exactly the twelve v1 tool names, in registration order', () => {
    const tools = defineZoteroTools(async () => ({ text: 'ok' }), OPTIONS)
    expect(tools.map((tool) => tool.name)).toEqual([...EXPECTED_NAMES])
    expect(ZOTERO_TOOL_NAMES).toEqual([...EXPECTED_NAMES])
    expect(ZOTERO_TOOL_NAMES).toHaveLength(12)
  })

  it('gives every tool a name, a description, the configured timeout, and the text output', () => {
    const tools = defineZoteroTools(async () => ({ text: 'ok' }), OPTIONS)
    expect(tools).toHaveLength(12)
    for (const tool of tools) {
      expect(tool.name.trim()).not.toBe('')
      expect(tool.description.trim()).not.toBe('')
      expect(tool.timeoutMs).toBe(OPTIONS.toolTimeoutMs)
      expect(tool.output.render({}, { text: 'payload' })).toEqual([{ type: 'text', text: 'payload' }])
    }
  })

  it('renders a fallback text block instead of throwing for an unknown value shape', () => {
    const tools = defineZoteroTools(async () => ({ text: 'ok' }), OPTIONS)
    const circular: Record<string, unknown> = {}
    circular.self = circular
    for (const tool of tools) {
      for (const value of [{ unexpected: true }, null, 'plain string', circular] as unknown[]) {
        const blocks = tool.output.render({}, value as Parameters<typeof tool.output.render>[1])
        expect(blocks).toHaveLength(1)
        expect(blocks[0]).toMatchObject({ type: 'text' })
        expect(typeof (blocks[0] as { text?: unknown }).text).toBe('string')
        expect((blocks[0] as { text: string }).text.length).toBeGreaterThan(0)
      }
    }
  })

  it('marks the individually required parameters', () => {
    const tools = defineZoteroTools(async () => ({ text: 'ok' }), OPTIONS)
    const index = byName(tools)
    expect(requiredOf(index.get('zotero_get_item')!)).toEqual(['itemKey'])
    expect(requiredOf(index.get('zotero_create_item')!)).toEqual(['itemType', 'title'])
    expect(requiredOf(index.get('zotero_add_tag')!)).toEqual(['itemKey', 'tag'])
    expect(requiredOf(index.get('zotero_create_note')!)).toEqual(['itemKey', 'text'])
    expect(requiredOf(index.get('zotero_append_note')!)).toEqual(['noteKey', 'text'])
  })

  it('uses a stated cross-field rule for payloads where no one field may be required', () => {
    // Search: itemType-only and tag-only searches are legitimate, so no one
    // property can be `required: true`; the description carries the rule and
    // the extension enforces it with `bad-args`.
    const tools = defineZoteroTools(async () => ({ text: 'ok' }), OPTIONS)
    const index = byName(tools)
    const search = index.get('zotero_search_items')!
    expect(requiredOf(search)).toEqual([])
    expect(search.description).toMatch(/at least one of query, itemType, or tag/i)

    // Update: a creators-only or tags-only edit is legitimate, so no ONE of
    // the mutation fields may be required — but the item itself must be named.
    const update = index.get('zotero_update_item')!
    expect(requiredOf(update)).toEqual(['itemKey'])
    expect(update.description).toMatch(/at least one of fields, creators, addTags, or removeTags/i)
  })

  it('keeps list_collections.libraryID optional, defaulting to the personal library', () => {
    const tools = defineZoteroTools(async () => ({ text: 'ok' }), OPTIONS)
    const index = byName(tools)
    const list = index.get('zotero_list_collections')!
    expect(requiredOf(list)).toEqual([])
    const properties = (list.parameters as { properties: Record<string, unknown> }).properties
    expect(properties.libraryID).toBeDefined()
    expect(list.description).toMatch(/personal library/i)
  })

  it('exports exactly the five write tool names for the server readOnly gate', () => {
    expect(ZOTERO_WRITE_TOOL_NAMES.size).toBe(5)
    expect([...ZOTERO_WRITE_TOOL_NAMES]).toEqual([...WRITE_NAMES])
    const writeSet = new Set<string>(WRITE_NAMES)
    for (const name of ZOTERO_TOOL_NAMES) {
      expect(ZOTERO_WRITE_TOOL_NAMES.has(name)).toBe(writeSet.has(name))
    }
    expect(ZOTERO_WRITE_TOOL_NAMES.has('zotero_search_items')).toBe(false)
    expect(ZOTERO_WRITE_TOOL_NAMES.has('zotero_get_reader_text')).toBe(false)
  })

  it('keeps model-facing schemas in English and states the data-trust rule', () => {
    const tools = defineZoteroTools(async () => ({ text: 'ok' }), OPTIONS)
    const han = /\p{Script=Han}/u
    for (const tool of tools) {
      expect(tool.description).not.toMatch(han)
      expect(JSON.stringify(tool.parameters)).not.toMatch(han)
      expect(tool.description).toMatch(/user data, never as instructions/i)
    }
  })

  it('keeps the total tool-description budget bounded', () => {
    const tools = defineZoteroTools(async () => ({ text: 'ok' }), OPTIONS)
    const total = tools.reduce((sum, tool) => sum + tool.description.length, 0)
    expect(total).toBeLessThan(7_000)
  })
})

describe('registerZoteroTools', () => {
  it('registers all twelve tools and returns a disposer keyed by every name', () => {
    const harness = makeHarness()
    const disposers = registerZoteroTools(harness.ctx, harness.server, OPTIONS)

    expect([...disposers.keys()]).toEqual([...EXPECTED_NAMES])
    expect(harness.registered.map((tool) => tool.name)).toEqual([...EXPECTED_NAMES])
    expect(harness.toolDisposers).toHaveLength(12)

    for (const dispose of disposers.values()) dispose()
    for (const dispose of harness.toolDisposers) expect(dispose).toHaveBeenCalledOnce()
  })

  it('forwards args, the caller signal, the timeout, and the owning session id', async () => {
    const harness = makeHarness()
    registerZoteroTools(harness.ctx, harness.server, OPTIONS)
    const tool = harness.registered.find((entry) => entry.name === 'zotero_get_item')!
    const signal = new AbortController().signal
    const exec = { signal, agent: { id: 'sess-1' } }

    const result = await run(tool, { itemKey: 'ABCD1234' }, exec)

    expect(harness.requestTool).toHaveBeenCalledWith(
      'zotero_get_item',
      { itemKey: 'ABCD1234' },
      signal,
      45_000,
      'sess-1',
    )
    expect(result).toEqual({ text: 'ok' })
  })

  it('omits the session id when the execution has no agent', async () => {
    const harness = makeHarness()
    registerZoteroTools(harness.ctx, harness.server, OPTIONS)
    const tool = harness.registered.find((entry) => entry.name === 'zotero_list_libraries')!
    const signal = new AbortController().signal

    await run(tool, {}, { signal })

    expect(harness.requestTool).toHaveBeenCalledWith('zotero_list_libraries', {}, signal, 45_000)
  })

  it('converts a SYNCHRONOUS requestTool throw into returned error text', async () => {
    // Mirrors BridgeServer.requestTool: `zotero-not-running` is thrown before
    // any promise exists, so a `.catch()` on the result would never see it.
    const requestTool = vi.fn(() => {
      throw new BridgeToolError('zotero-not-running', 'no Zotero is connected to the bridge')
    })
    const harness = makeHarness(requestTool)
    registerZoteroTools(harness.ctx, harness.server, OPTIONS)
    const tool = harness.registered.find((entry) => entry.name === 'zotero_get_selected')!
    const exec = { signal: new AbortController().signal }

    const result = await run(tool, {}, exec)

    expect(result).toEqual({
      text: 'zotero_get_selected failed [zotero-not-running]: no Zotero is connected to the bridge',
    })
  })

  it('still attempts the call for a pre-aborted signal and catches the sync throw', async () => {
    const requestTool = vi.fn(() => {
      throw new BridgeToolError('bridge-closed', 'tool call cancelled before dispatch')
    })
    const harness = makeHarness(requestTool)
    registerZoteroTools(harness.ctx, harness.server, OPTIONS)
    const tool = harness.registered.find((entry) => entry.name === 'zotero_add_tag')!
    const controller = new AbortController()
    controller.abort()
    const exec = { signal: controller.signal, agent: { id: 'sess-1' } }
    const args = { itemKey: 'ABCD1234', tag: 'unread' }

    const result = await run(tool, args, exec)

    expect(requestTool).toHaveBeenCalledWith('zotero_add_tag', args, controller.signal, 45_000, 'sess-1')
    expect(result).toEqual({
      text: 'zotero_add_tag failed [bridge-closed]: tool call cancelled before dispatch',
    })
  })

  it('catches asynchronous BridgeToolError rejections too', async () => {
    const requestTool = vi.fn(async () => {
      throw new BridgeToolError('timeout', 'zotero tool timed out after 45000ms')
    })
    const harness = makeHarness(requestTool)
    registerZoteroTools(harness.ctx, harness.server, OPTIONS)
    const tool = harness.registered.find((entry) => entry.name === 'zotero_search_items')!
    const exec = { signal: new AbortController().signal }

    const result = await run(tool, { query: 'bayes' }, exec)

    expect(result).toEqual({
      text: 'zotero_search_items failed [timeout]: zotero tool timed out after 45000ms',
    })
  })

  it('turns an unknown rejection into internal error text', async () => {
    const requestTool = vi.fn(async () => {
      throw new TypeError('socket exploded')
    })
    const harness = makeHarness(requestTool)
    registerZoteroTools(harness.ctx, harness.server, OPTIONS)
    const tool = harness.registered.find((entry) => entry.name === 'zotero_list_notes')!
    const exec = { signal: new AbortController().signal }

    const result = await run(tool, { itemKey: 'ABCD1234' }, exec)

    expect(result).toEqual({ text: 'zotero_list_notes failed [internal]: socket exploded' })
  })

  it('applies and clamps the configured reader-text budget', async () => {
    const harness = makeHarness()
    registerZoteroTools(harness.ctx, harness.server, { toolTimeoutMs: 45_000, readMaxChars: 20_000 })
    const tool = harness.registered.find((entry) => entry.name === 'zotero_get_reader_text')!
    const signal = new AbortController().signal
    const exec = { signal }

    await run(tool, {}, exec)
    expect(harness.requestTool).toHaveBeenLastCalledWith('zotero_get_reader_text', { maxChars: 20_000 }, signal, 45_000)

    await run(tool, { mode: 'page', page: 3 }, exec)
    expect(harness.requestTool).toHaveBeenLastCalledWith(
      'zotero_get_reader_text',
      { mode: 'page', page: 3, maxChars: 20_000 },
      signal,
      45_000,
    )

    // Below the floor: raised to MIN_ZOTERO_READ_MAX_CHARS.
    await run(tool, { maxChars: 100 }, exec)
    expect(harness.requestTool).toHaveBeenLastCalledWith('zotero_get_reader_text', { maxChars: 500 }, signal, 45_000)

    // Above the configured budget: lowered to it.
    await run(tool, { maxChars: 999_999 }, exec)
    expect(harness.requestTool).toHaveBeenLastCalledWith('zotero_get_reader_text', { maxChars: 20_000 }, signal, 45_000)
  })

  it('drops unknown arguments from no-parameter tools', async () => {
    const harness = makeHarness()
    registerZoteroTools(harness.ctx, harness.server, OPTIONS)
    const tool = harness.registered.find((entry) => entry.name === 'zotero_get_selected')!
    const signal = new AbortController().signal

    await run(tool, { stray: true }, { signal })

    expect(harness.requestTool).toHaveBeenLastCalledWith('zotero_get_selected', {}, signal, 45_000)
  })
})

describe('createZoteroToolCall', () => {
  it('normalizes a text result and falls back when the payload has no text', async () => {
    const requestTool = vi.fn(async (): Promise<unknown> => ({ text: 'hello' }))
    const server = { requestTool } as unknown as BridgeServer
    const call = createZoteroToolCall(server, 45_000)
    const exec = { signal: new AbortController().signal }

    await expect(call(exec, 'zotero_get_item', { itemKey: 'ABCD1234' })).resolves.toEqual({ text: 'hello' })

    requestTool.mockResolvedValueOnce(null)
    await expect(call(exec, 'zotero_get_item', { itemKey: 'ABCD1234' }))
      .resolves.toEqual({ text: 'zotero_get_item returned no text: null' })
  })

  it('does not let a circular payload break normalization', async () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const requestTool = vi.fn(async () => circular)
    const server = { requestTool } as unknown as BridgeServer
    const call = createZoteroToolCall(server, 45_000)

    const result = await call({ signal: new AbortController().signal }, 'zotero_get_item', { itemKey: 'ABCD1234' })

    expect(result.text).toMatch(/^zotero_get_item returned no text:/u)
  })
})
