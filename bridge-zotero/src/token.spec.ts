import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TOKEN_FILE_NAME, generateToken, resolveToken, verifyToken, writeTokenFile } from './token.ts'

describe('token constants', () => {
  it('uses the Zotero-specific token file name', () => {
    expect(TOKEN_FILE_NAME).toBe('zotero-bridge-token')
  })
})

describe('generateToken', () => {
  it('returns a 64-char lowercase hex string and differs per call', () => {
    const first = generateToken()
    const second = generateToken()
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(second).toMatch(/^[0-9a-f]{64}$/)
    expect(first).not.toBe(second)
  })

  it('honours an explicit byte count', () => {
    expect(generateToken(16)).toMatch(/^[0-9a-f]{32}$/)
  })
})

describe('verifyToken', () => {
  it('verifies byte-identical tokens', () => {
    expect(verifyToken('abc', 'abc')).toBe(true)
  })

  it('rejects a one-byte mismatch', () => {
    expect(verifyToken('abc', 'abd')).toBe(false)
  })

  it('never verifies empty tokens, even against themselves', () => {
    expect(verifyToken('', '')).toBe(false)
  })

  it('keeps entropy of non-hex configured tokens (no hex decoding)', () => {
    // hex 解码会把 deadbeef-team 截断成 deadbeef；UTF-8 字节比较不会
    expect(verifyToken('deadbeef-team', 'deadbeef-team')).toBe(true)
    expect(verifyToken('deadbeef-team', 'deadbeef')).toBe(false)
    expect(verifyToken('fixed-token', 'fixed-token')).toBe(true)
    expect(verifyToken('fixed-token', 'fixed-token ')).toBe(false)
  })

  it('fails fast on a length mismatch in either direction', () => {
    expect(verifyToken('ab', 'abc')).toBe(false)
    expect(verifyToken('abc', 'ab')).toBe(false)
    expect(verifyToken('zz', 'zzz')).toBe(false)
  })
})

describe('resolveToken', () => {
  it('lets a configured token win without persisting it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-zotero-token-'))
    const file = join(dir, 'token')
    const resolved = await resolveToken('configured-secret', file)
    expect(resolved).toEqual({ token: 'configured-secret', file, generated: false })
    await expect(readFile(file, 'utf8')).rejects.toThrow()
  })

  it('generates and writes a fresh token when the file is absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-zotero-token-'))
    const file = join(dir, 'token')
    const resolved = await resolveToken(undefined, file)
    expect(resolved.generated).toBe(true)
    expect(resolved.file).toBe(file)
    expect(resolved.token).toMatch(/^[0-9a-f]{64}$/)
    expect((await readFile(file, 'utf8')).trim()).toBe(resolved.token)
  })

  it('reuses the persisted token on a later call (generated:false)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-zotero-token-'))
    const file = join(dir, 'token')
    const first = await resolveToken(undefined, file)
    const second = await resolveToken(undefined, file)
    expect(second.generated).toBe(false)
    expect(second.token).toBe(first.token)
    expect(second.file).toBe(file)
  })

  it('ignores an empty persisted file and mints a new token', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-zotero-token-'))
    const file = join(dir, 'token')
    await writeTokenFile('', file)
    const resolved = await resolveToken(undefined, file)
    expect(resolved.generated).toBe(true)
    expect(resolved.token).toMatch(/^[0-9a-f]{64}$/)
  })
})

// Windows has no POSIX permission bits: chmod 0600 leaves the file at 0666,
// so the file-mode half of this contract is verifiable only on POSIX hosts.
it.skipIf(process.platform === 'win32')('writeTokenFile persists atomically with 0600 permissions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zotero-token-'))
  const file = join(dir, 'token')
  const token = generateToken()
  await writeTokenFile(token, file)
  expect((await readFile(file, 'utf8')).trim()).toBe(token)
  expect((await stat(file)).mode & 0o777).toBe(0o600)
})
