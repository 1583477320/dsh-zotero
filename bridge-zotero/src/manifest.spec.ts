import { readFile, stat } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

/**
 * The Host-bundle contract this package publishes: plugin-manager inventory
 * reads `dsh.manifestVersion`, `dsh.bundle.patch`, `icon`, `files`, and the
 * locale resources WITHOUT activating the plugin; the Cordis Loader reads
 * `engines.dsh` and `cordis.patch.yml`. These checks keep the manifest, the
 * locale resources, the icon, and the Loader patch in sync — mirroring
 * `bridge-browser/tests/manifest.spec.ts`.
 *
 * Neither `yaml` nor `js-yaml` is resolvable from this package (verified
 * 2026-11-30), so `cordis.patch.yml` is validated with the minimal
 * indentation-based structural parser at the bottom of this file: it parses
 * maps, sequences, and scalars — no regexes, no string matching against the
 * document shape.
 */
const root = new URL('../', import.meta.url)

const readText = async (relative: string): Promise<string> =>
  readFile(new URL(relative, root), 'utf8')

const readJson = async (relative: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readText(relative)) as Record<string, unknown>

const manifest = await readJson('package.json')
const dsh = manifest.dsh as { manifestVersion?: number; bundle?: { patch?: unknown } }
const engines = manifest.engines as { dsh?: string; node?: string }
const peers = manifest.peerDependencies as Record<string, string>
const exportsMap = manifest.exports as Record<string, unknown>
const files = manifest.files as string[]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

describe('Host-bundle manifest contract', () => {
  it('declares the dsh manifest format and runtime range', () => {
    expect(dsh.manifestVersion).toBe(1)
    expect(dsh.bundle?.patch).toBe('./cordis.patch.yml')
    expect(engines.node).toBe('>=24.9.0')
    // The live host is DSH 0.2.2-rc.1 (verified 2026-11-30): a caret range
    // admits later 0.2.2-rc.* builds. The explicit prefix assertion makes an
    // accidental change to e.g. ">=0.3" visible in this suite.
    expect(engines.dsh).toBe('^0.2.2-rc.1')
    expect(engines.dsh?.startsWith('^0.2.2-rc.')).toBe(true)
  })

  it('pins the workspace build peers and the Cordis peer', () => {
    const dshPeerNames = Object.keys(peers).filter(name => name.startsWith('@deepseek-ai/dsh-'))
    expect(dshPeerNames.length).toBeGreaterThan(0)
    // Workspace build line: every @deepseek-ai/dsh-* peer is exact-pinned to
    // 0.2.2-rc.2. The live host provides 0.2.2-rc.1 at runtime; that gap is
    // safe because the only DSH APIs this bundle touches — `defineTool` and
    // `dshHomePath` — are version-stable pure helpers.
    for (const name of dshPeerNames) expect(peers[name]).toBe('0.2.2-rc.2')
    expect(peers['@deepseek-ai/cordis']).toBe('~4.1.0')
  })

  it('publishes the resources the inventory and Loader read', () => {
    expect(manifest.icon).toBe('./icon.svg')
    expect(files).toEqual(expect.arrayContaining([
      'icon.svg', 'cordis.patch.yml', 'locale/*.json', 'lib/index.js', 'lib/protocol.js',
    ]))
    expect(Object.keys(exportsMap)).toEqual(expect.arrayContaining(['./locale/*.json', './icon']))
  })

  it('ships a self-contained icon within the size limit', async () => {
    const url = new URL('icon.svg', root)
    const icon = await readFile(url, 'utf8')
    const size = (await stat(url)).size
    expect(size).toBeLessThan(256 * 1024)
    expect(icon.trimStart().startsWith('<svg')).toBe(true)
    // An icon is rendered as an image, never inline HTML and never a fetch:
    // the href check also covers xlink:href.
    expect(icon).not.toMatch(/<script|on\w+\s*=/i)
    expect(icon).not.toMatch(/\bhref\s*=/i)
    expect(icon).not.toMatch(/url\(\s*['"]?http/i)
  })

  it.each(['en', 'zh'])('carries a complete %s plugin title and description', async (locale) => {
    const file = await readJson(`locale/${locale}.json`)
    const meta = file.meta as { title?: unknown; description?: unknown }
    expect(typeof meta.title).toBe('string')
    expect((meta.title as string).trim()).not.toBe('')
    expect(typeof meta.description).toBe('string')
    expect((meta.description as string).trim()).not.toBe('')
  })

  it('ships no scaffolding leftovers in the English title', async () => {
    const en = await readJson('locale/en.json')
    const meta = en.meta as { title?: unknown }
    // The title is "Zotero bridge": "Zotero" is a proper noun, so strict
    // sentence case (/^[a-z]/) would reject a correct title. Guard instead
    // against empty values and template leftovers.
    const title = typeof meta.title === 'string' ? meta.title : ''
    expect(title.trim().length).toBeGreaterThan(0)
    expect(title.startsWith('My ')).toBe(false)
    expect(title.startsWith('TODO')).toBe(false)
  })

  it('pins the Loader insert row in cordis.patch.yml', async () => {
    const lines = tokenizeMiniYaml(await readText('cordis.patch.yml'))
    const first = lines[0]
    if (first === undefined) throw new Error('cordis.patch.yml has no content')
    const [parsed, end] = parseMiniBlock(lines, 0, first.indent)
    // The whole document must be the one structure we inspected.
    expect(end).toBe(lines.length)
    expect(Array.isArray(parsed)).toBe(true)
    const rows = parsed as unknown[]
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(isRecord(row)).toBe(true)
    const insert = (row as Record<string, unknown>).insert
    expect(Array.isArray(insert)).toBe(true)
    const entries = insert as unknown[]
    expect(entries).toHaveLength(1)
    const entry = entries[0]
    expect(isRecord(entry)).toBe(true)
    const fields = entry as Record<string, unknown>
    expect(fields.id).toBe('dsh-zotero-bridge')
    expect(fields.name).toBe('dsh-zotero-bridge')
  })
})

/* ------------------------------------------------------------------ */
/* Minimal indentation-based YAML structural parser (maps/seq/scalars). */
/* ------------------------------------------------------------------ */

/** One stripped YAML line: its indentation width and remaining body. */
interface MiniLine {
  indent: number
  body: string
}

/** Split a YAML document into non-blank, non-comment lines with indent. */
function tokenizeMiniYaml(text: string): MiniLine[] {
  const lines: MiniLine[] = []
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (line.includes('\t')) throw new Error('cordis.patch.yml uses tabs; the mini YAML check requires spaces')
    const indent = line.length - line.trimStart().length
    lines.push({ indent, body: line.slice(indent).trimEnd() })
  }
  return lines
}

function isSeqMarker(body: string): boolean {
  return body === '-' || body.startsWith('- ')
}

/** Split `key:` / `key: value`; undefined for non-map-entry bodies. */
function splitMapEntry(body: string): [string, string] | undefined {
  const colon = body.indexOf(':')
  if (colon <= 0) return undefined
  const after = body.slice(colon + 1)
  if (after !== '' && !after.startsWith(' ')) return undefined
  const key = body.slice(0, colon).trim()
  if (key === '') return undefined
  return [key, after.trim()]
}

/** Strip matching single/double quotes from one inline scalar. */
function parseMiniScalar(raw: string): string {
  const value = raw.trim()
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' || first === "'") && last === first) return value.slice(1, -1)
  }
  return value
}

/** Parse the block starting at `lines[start]`, which must sit at `indent`. */
function parseMiniBlock(lines: MiniLine[], start: number, indent: number): [unknown, number] {
  const first = lines[start]
  if (first === undefined) throw new Error('mini YAML: unexpected end of document')
  if (first.indent !== indent) {
    throw new Error(`mini YAML: expected indent ${String(indent)}, got ${String(first.indent)}`)
  }
  return isSeqMarker(first.body)
    ? parseMiniSeq(lines, start, indent)
    : parseMiniMap(lines, start, indent)
}

/** Parse a mapping whose entries align at exactly `indent`. */
function parseMiniMap(lines: MiniLine[], start: number, indent: number): [Record<string, unknown>, number] {
  const obj: Record<string, unknown> = {}
  let i = start
  while (i < lines.length) {
    const line = lines[i]
    if (line === undefined || line.indent !== indent || isSeqMarker(line.body)) break
    const entry = splitMapEntry(line.body)
    if (entry === undefined) throw new Error(`mini YAML: expected "key: value" at line ${String(i + 1)}`)
    const [key, inline] = entry
    if (Object.hasOwn(obj, key)) throw new Error(`mini YAML: duplicate key ${key}`)
    if (inline !== '') {
      obj[key] = parseMiniScalar(inline)
      i++
      continue
    }
    const next = lines[i + 1]
    if (next === undefined || next.indent <= indent) {
      obj[key] = null
      i++
      continue
    }
    const [value, nextIndex] = parseMiniBlock(lines, i + 1, next.indent)
    obj[key] = value
    i = nextIndex
  }
  return [obj, i]
}

/**
 * Parse a sequence whose items align at exactly `indent`. A sequence item may
 * open a map inline (`- key: value`); that map's remaining entries align two
 * columns past the `- ` marker, and a value without an inline scalar is the
 * nested block that follows at a deeper indent.
 */
function parseMiniSeq(lines: MiniLine[], start: number, indent: number): [unknown[], number] {
  const items: unknown[] = []
  let i = start
  while (i < lines.length) {
    const line = lines[i]
    if (line === undefined || line.indent !== indent || !isSeqMarker(line.body)) break
    const rest = line.body === '-' ? '' : line.body.slice(2).trimStart()
    if (rest === '') {
      const next = lines[i + 1]
      if (next === undefined || next.indent <= indent) {
        items.push(null)
        i++
        continue
      }
      const [value, nextIndex] = parseMiniBlock(lines, i + 1, next.indent)
      items.push(value)
      i = nextIndex
      continue
    }
    const firstEntry = splitMapEntry(rest)
    if (firstEntry === undefined) {
      items.push(parseMiniScalar(rest))
      i++
      continue
    }
    // Inline first entry of a map item; siblings align two columns past `- `.
    const virtualIndent = indent + 2
    const obj: Record<string, unknown> = {}
    const [firstKey, firstInline] = firstEntry
    if (firstInline !== '') {
      obj[firstKey] = parseMiniScalar(firstInline)
      i++
    } else {
      const next = lines[i + 1]
      if (next === undefined || next.indent <= virtualIndent) {
        obj[firstKey] = null
        i++
      } else {
        const [value, nextIndex] = parseMiniBlock(lines, i + 1, next.indent)
        obj[firstKey] = value
        i = nextIndex
      }
    }
    while (i < lines.length) {
      const sibling = lines[i]
      if (sibling === undefined || sibling.indent !== virtualIndent || isSeqMarker(sibling.body)) break
      const entry = splitMapEntry(sibling.body)
      if (entry === undefined) {
        throw new Error(`mini YAML: expected "key: value" at line ${String(i + 1)}`)
      }
      const [key, inline] = entry
      if (Object.hasOwn(obj, key)) throw new Error(`mini YAML: duplicate key ${key}`)
      if (inline !== '') {
        obj[key] = parseMiniScalar(inline)
        i++
        continue
      }
      const next = lines[i + 1]
      if (next === undefined || next.indent <= virtualIndent) {
        obj[key] = null
        i++
        continue
      }
      const [value, nextIndex] = parseMiniBlock(lines, i + 1, next.indent)
      obj[key] = value
      i = nextIndex
    }
    items.push(obj)
  }
  return [items, i]
}
