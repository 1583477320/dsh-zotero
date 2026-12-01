import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildXpi, readZipEntries } from '../scripts/build.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const outPath = path.join(root, 'dist', 'dsh-zotero.xpi');

/** The fourteen files the XPI must carry. */
const EXPECTED_FILES = [
  'manifest.json',
  'bootstrap.js',
  'chrome.manifest',
  'chrome/content/README.txt',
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

test('build produces a readable XPI containing exactly the fourteen shipped files', async () => {
  const summary = await buildXpi({ outPath });
  assert.equal(summary.fileCount, EXPECTED_FILES.length);
  assert.ok(fs.existsSync(outPath));

  const entries = readZipEntries(fs.readFileSync(outPath));
  assert.deepEqual(entries.map((e) => e.name).sort(), [...EXPECTED_FILES].sort());
});

test('the embedded manifest parses with the expected Zotero addon id', async () => {
  await buildXpi({ outPath });
  const entries = readZipEntries(fs.readFileSync(outPath));
  const manifestEntry = entries.find((e) => e.name === 'manifest.json');
  assert.ok(manifestEntry, 'manifest.json missing from the XPI');

  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  assert.equal(manifest.version, '0.3.17', 'dsh-styled panel release version');
  assert.equal(manifest.manifest_version, 2);
  assert.equal(manifest.applications.zotero.id, 'dsh-zotero@dsh.local');
  assert.equal(manifest.applications.zotero.strict_min_version, '10.0');
  assert.equal(manifest.applications.zotero.strict_max_version, '11.*');
});

test('every entry is stored (no compression) and its CRC-32 verifies', async () => {
  await buildXpi({ outPath });
  const entries = readZipEntries(fs.readFileSync(outPath), { verifyCrc: true });
  assert.equal(entries.length, EXPECTED_FILES.length);
  for (const entry of entries) {
    assert.equal(entry.method, 0, `${entry.name} must be stored, not deflated`);
    assert.ok(entry.data.length > 0, `${entry.name} is empty`);
  }
});

test('the zip is self-describing: EOCD counts match the central directory', async () => {
  await buildXpi({ outPath });
  const buf = fs.readFileSync(outPath);
  const entries = readZipEntries(buf);
  assert.equal(entries.length, 14);
  // A ZIP ends with the 22-byte end-of-central-directory record.
  assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50);
  assert.equal(buf.readUInt16LE(buf.length - 22 + 10), 14, 'EOCD entry count');
});
