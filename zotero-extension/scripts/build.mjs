#!/usr/bin/env node
/**
 * Build `dist/dsh-zotero.xpi` — a deterministic ZIP (store method, fixed
 * timestamp) containing the thirteen files Zotero needs.
 *
 * Uses only Node builtins: a ~60-line ZIP writer/reader, a CRC-32 table, and
 * a spawn of `scripts/check-protocol.mjs` that must pass before any bytes are
 * written. The result is verified by reading it back (central directory,
 * CRCs, embedded manifest) before the build reports success.
 *
 * Usage: node scripts/build.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

/** The fourteen files that go into the XPI, in stable order. */
export const XPI_FILES = [
  'manifest.json',
  'bootstrap.js',
  'chrome.manifest',
  'chrome/content/README.txt',
  // The dsh whale: loaded by chrome://dsh-zotero/deepseek-256.png from the
  // empty-state <image> and from the assistant-avatar CSS background.
  'chrome/content/deepseek-256.png',
  'src/protocol.js',
  'src/discovery.js',
  'src/bridge-client.js',
  'src/panel-client.js',
  'src/tools.js',
  'src/context.js',
  'src/panel-shell.js',
  'src/menu.js',
  'src/panel-ui.js',
];

/** Expected addon id, asserted against the embedded manifest. */
export const EXPECTED_ADDON_ID = 'dsh-zotero@dsh.local';

// ---------------------------------------------------------------------------
// CRC-32 (IEEE, reflected)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * CRC-32 of a buffer.
 * @param {Buffer} buffer - input bytes.
 * @returns {number} the 32-bit checksum, unsigned.
 */
export function crc32(buffer) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// ---------------------------------------------------------------------------
// Minimal ZIP writer (store method, deterministic)
// ---------------------------------------------------------------------------

/** DOS time 00:00:00 and date 1980-01-01 (the ZIP epoch) for reproducibility. */
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // year 1980, month 1, day 1

/**
 * Build a ZIP archive from named buffers using the STORE method (no
 * compression). Small text payloads do not benefit from deflating, and store
 * keeps the writer dependency-free and byte-for-byte reproducible.
 *
 * @param {{name: string, data: Buffer}[]} entries - archive members.
 * @returns {Buffer} the complete ZIP.
 */
export function createZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const checksum = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034B50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed to extract (2.0)
    local.writeUInt16LE(0x0800, 6); // general purpose: UTF-8 names
    local.writeUInt16LE(0, 8); // compression method: store
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18); // compressed size
    local.writeUInt32LE(data.length, 22); // uncompressed size
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // extra field length
    localParts.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014B50, 0); // central directory header signature
    central.writeUInt16LE(20, 4); // version made by (2.0, MS-DOS)
    central.writeUInt16LE(20, 6); // version needed to extract
    central.writeUInt16LE(0x0800, 8); // UTF-8 names
    central.writeUInt16LE(0, 10); // store
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20); // compressed size
    central.writeUInt32LE(data.length, 24); // uncompressed size
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra field length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number start
    central.writeUInt16LE(0, 36); // internal file attributes
    central.writeUInt32LE(0, 38); // external file attributes
    central.writeUInt32LE(offset, 42); // relative offset of local header
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralParts);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054B50, 0); // end of central directory signature
  end.writeUInt16LE(0, 4); // number of this disk
  end.writeUInt16LE(0, 6); // disk where the central directory starts
  end.writeUInt16LE(entries.length, 8); // entries on this disk
  end.writeUInt16LE(entries.length, 10); // total entries
  end.writeUInt32LE(centralDirectory.length, 12); // central directory size
  end.writeUInt32LE(offset, 16); // central directory offset
  end.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDirectory, end]);
}

// ---------------------------------------------------------------------------
// ZIP reader (used to verify the artifact and by the XPI tests)
// ---------------------------------------------------------------------------

/**
 * Parse a ZIP archive produced by {@link createZip} (store or deflate).
 * Verifies every entry's CRC-32 by default.
 *
 * @param {Buffer} buffer - the archive.
 * @param {object} [options]
 * @param {boolean} [options.verifyCrc=true] - throw when a CRC mismatches.
 * @returns {{name: string, method: number, data: Buffer, crc: number, compressedSize: number, uncompressedSize: number}[]}
 */
export function readZipEntries(buffer, options = {}) {
  const verifyCrc = options.verifyCrc !== false;

  // Locate the end-of-central-directory record: it sits within the last
  // 22 + 65535 bytes (22-byte record plus a possible 64 KiB comment).
  let eocdOffset = -1;
  const scanStart = Math.max(0, buffer.length - 22 - 65_535);
  for (let i = buffer.length - 22; i >= scanStart; i--) {
    if (buffer.readUInt32LE(i) === 0x06054B50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error('ZIP end-of-central-directory record not found');

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  let cursor = buffer.readUInt32LE(eocdOffset + 16);
  const entries = [];

  for (let index = 0; index < entryCount; index++) {
    if (buffer.readUInt32LE(cursor) !== 0x02014B50) {
      throw new Error(`bad central directory header at offset ${String(cursor)}`);
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const checksum = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');

    if (buffer.readUInt32LE(localOffset) !== 0x04034B50) {
      throw new Error(`bad local file header for ${name}`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);

    let data;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      data = inflateRawSync(compressed);
    } else {
      throw new Error(`unsupported compression method ${String(method)} for ${name}`);
    }

    if (verifyCrc && crc32(data) !== checksum) {
      throw new Error(`CRC-32 mismatch for ${name}`);
    }

    entries.push({ name, method, data, crc: checksum, compressedSize, uncompressedSize });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

/**
 * Run the protocol drift check as a child process. Inherited stdio avoids
 * pipes, so this works inside confined sandboxes as well.
 * @returns {void}
 */
function runProtocolCheck() {
  const script = path.join(here, 'check-protocol.mjs');
  const result = spawnSync(process.execPath, [script], { cwd: root, stdio: 'inherit' });
  if (result.error) {
    throw new Error(`cannot run protocol drift check: ${String(result.error.message)}`);
  }
  if (result.status !== 0) {
    throw new Error(`protocol drift check failed (exit ${String(result.status)}); XPI not built`);
  }
}

/**
 * Build and self-verify the XPI.
 *
 * @param {object} [options]
 * @param {string} [options.outPath] - defaults to `dist/dsh-zotero.xpi`.
 * @param {string[]} [options.files] - defaults to {@link XPI_FILES}.
 * @returns {Promise<{outPath: string, fileCount: number, bytes: number, entries: {name: string, size: number}[]}>}
 */
export async function buildXpi(options = {}) {
  const outPath = options.outPath || path.join(root, 'dist', 'dsh-zotero.xpi');
  const files = options.files || XPI_FILES;

  // 1. Refuse to build on protocol drift.
  runProtocolCheck();

  // 2. Collect inputs.
  const entries = files.map((name) => {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) {
      throw new Error(`missing build input: ${name}`);
    }
    return { name, data: fs.readFileSync(file) };
  });

  // 3. Write the archive.
  const archive = createZip(entries);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, archive);

  // 4. Read it back and verify the contract: all files, valid manifest.
  const verified = readZipEntries(archive);
  if (verified.length !== files.length) {
    throw new Error(`XPI verification failed: ${String(verified.length)} entries, expected ${String(files.length)}`);
  }
  for (const name of files) {
    if (!verified.some((entry) => entry.name === name)) {
      throw new Error(`XPI verification failed: ${name} missing`);
    }
  }
  const manifestEntry = verified.find((entry) => entry.name === 'manifest.json');
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  const addonId = manifest?.applications?.zotero?.id;
  if (addonId !== EXPECTED_ADDON_ID) {
    throw new Error(`embedded manifest id is ${String(addonId)}, expected ${EXPECTED_ADDON_ID}`);
  }

  return {
    outPath,
    fileCount: verified.length,
    bytes: archive.length,
    entries: verified.map((entry) => ({ name: entry.name, size: entry.data.length })),
  };
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const summary = await buildXpi();
    const relative = path.relative(root, summary.outPath) || summary.outPath;
    console.log(`built ${relative}: ${String(summary.fileCount)} files, ${String(summary.bytes)} bytes`);
    const width = Math.max(...summary.entries.map((entry) => entry.name.length));
    for (const entry of summary.entries) {
      console.log(`  ${entry.name.padEnd(width)}  ${String(entry.size).padStart(7)}`);
    }
    console.log(`embedded manifest: id=${EXPECTED_ADDON_ID} (OK)`);
  } catch (error) {
    console.error(`build failed: ${error && error.message ? error.message : String(error)}`);
    process.exit(1);
  }
}
