import test from 'node:test';
import assert from 'node:assert/strict';
import { loadScript } from './load-script.mjs';

const protocol = loadScript('protocol.js', { protocol: false }).protocol;

/** The contract's twelve tools, in the DSH registration order. */
const EXPECTED_TOOLS = [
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
];

/** The seven read tools. */
const EXPECTED_READ = EXPECTED_TOOLS.slice(0, 7);
/** The five write tools. */
const EXPECTED_WRITE = EXPECTED_TOOLS.slice(7);

test('protocol.TOOL_NAMES is exactly the twelve contract tools, in order', () => {
  assert.deepEqual([...protocol.TOOL_NAMES], EXPECTED_TOOLS);
  assert.equal(protocol.TOOL_NAMES.length, 12);
});

test('protocol.READ_TOOL_NAMES / WRITE_TOOL_NAMES partition the surface', () => {
  assert.deepEqual([...protocol.READ_TOOL_NAMES], EXPECTED_READ);
  assert.deepEqual([...protocol.WRITE_TOOL_NAMES], EXPECTED_WRITE);
  assert.deepEqual(
    [...protocol.READ_TOOL_NAMES, ...protocol.WRITE_TOOL_NAMES],
    EXPECTED_TOOLS,
  );
});

test('BEACON_PORTS is exactly 43199..43208', () => {
  assert.deepEqual([...protocol.BEACON_PORTS], [43199, 43200, 43201, 43202, 43203, 43204, 43205, 43206, 43207, 43208]);
});

test('LEGACY_BRIDGE_PORTS is exactly 3080, 3081, 3090, 14389', () => {
  assert.deepEqual([...protocol.LEGACY_BRIDGE_PORTS], [3080, 3081, 3090, 14389]);
});

test('HELLO_TIMEOUT_MS is 5000 and PING_INTERVAL_MS is 30000', () => {
  assert.equal(protocol.HELLO_TIMEOUT_MS, 5000);
  assert.equal(protocol.PING_INTERVAL_MS, 30_000);
});

test('bridge paths match the host routes', () => {
  assert.equal(protocol.BRIDGE_PATH, '/zotero/bridge');
  assert.equal(protocol.BRIDGE_CONFIG_PATH, '/zotero/bridge-config');
});

test('reader-text budgets match the host config bounds', () => {
  assert.equal(protocol.DEFAULT_READ_MAX_CHARS, 32_000);
  assert.equal(protocol.MIN_READ_MAX_CHARS, 500);
});

test('ERROR_CODES covers every code the contract permits the client to send', () => {
  const expected = ['bad-args', 'action-failed', 'no-active-tab', 'content-unavailable', 'zotero-not-running', 'internal'];
  for (const code of expected) {
    assert.ok(protocol.ERROR_CODES.includes(code), `missing error code ${code}`);
  }
});

test('isLoopbackBridgeUrl accepts loopback ws URLs on the bridge path only', () => {
  assert.equal(protocol.isLoopbackBridgeUrl('ws://127.0.0.1:43199/zotero/bridge'), true);
  assert.equal(protocol.isLoopbackBridgeUrl('ws://localhost:3080/zotero/bridge'), true);
  assert.equal(protocol.isLoopbackBridgeUrl('ws://[::1]:43199/zotero/bridge'), true);
  assert.equal(protocol.isLoopbackBridgeUrl('ws://192.168.1.5:43199/zotero/bridge'), false);
  assert.equal(protocol.isLoopbackBridgeUrl('http://127.0.0.1:43199/zotero/bridge'), false);
  assert.equal(protocol.isLoopbackBridgeUrl('ws://127.0.0.1:43199/other'), false);
  assert.equal(protocol.isLoopbackBridgeUrl('not a url'), false);
});
