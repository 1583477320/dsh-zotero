import test from 'node:test';
import assert from 'node:assert/strict';
import { loadScriptContext } from './load-script.mjs';

/**
 * A deterministic timer queue. Callbacks never run on their own; the test
 * fires them explicitly, so timeout behaviour is asserted instantly.
 */
function makeClock() {
  const timers = new Map();
  let next = 1;
  return {
    setTimeoutImpl(fn, ms) {
      const id = next++;
      timers.set(id, { fn, ms, cleared: false });
      return id;
    },
    clearTimeoutImpl(id) {
      const t = timers.get(id);
      if (t) t.cleared = true;
    },
    active(ms) {
      return [...timers.entries()].filter(([id, t]) => !t.cleared && (ms === undefined || t.ms === ms));
    },
    fire(ms) {
      const hit = this.active(ms)[0];
      if (!hit) return false;
      hit[1].cleared = true;
      hit[1].fn();
      return true;
    },
  };
}

function okFetch(payload) {
  return async (url) => ({
    ok: true,
    status: 200,
    url,
    text: async () => JSON.stringify(payload),
  });
}

const WS_PAYLOAD = {
  wsUrl: 'ws://127.0.0.1:45678/zotero/bridge',
  beacon: true,
  pid: 4242,
  startedAt: '2026-11-30T00:00:00.000Z',
};

test('planDiscovery orders remembered URL, then beacon ports, then legacy ports', () => {
  const { ns } = loadScriptContext('discovery.js');
  const plan = ns.discovery.planDiscovery({
    rememberedUrl: 'http://127.0.0.1:40000/zotero/bridge-config',
    beaconPorts: [43199, 43200],
    legacyPorts: [3080, 3081],
  });
  // Spread into a host-realm array: vm-realm arrays fail deepStrictEqual's
  // prototype check even when the contents match.
  assert.deepEqual([...plan], [
    'http://127.0.0.1:40000/zotero/bridge-config',
    'http://127.0.0.1:43199/zotero/bridge-config',
    'http://127.0.0.1:43200/zotero/bridge-config',
    'http://127.0.0.1:3080/zotero/bridge-config',
    'http://127.0.0.1:3081/zotero/bridge-config',
  ]);
});

test('planDiscovery drops an empty, non-http, or off-loopback remembered URL', () => {
  const { ns } = loadScriptContext('discovery.js');
  const base = { beaconPorts: [43199], legacyPorts: [3080] };
  const beaconOnly = ['http://127.0.0.1:43199/zotero/bridge-config', 'http://127.0.0.1:3080/zotero/bridge-config'];
  assert.deepEqual([...ns.discovery.planDiscovery({ ...base })], beaconOnly);
  assert.deepEqual([...ns.discovery.planDiscovery({ ...base, rememberedUrl: '' })], beaconOnly);
  assert.deepEqual([...ns.discovery.planDiscovery({ ...base, rememberedUrl: 'ws://127.0.0.1:9/zotero/bridge' })], beaconOnly);
  assert.deepEqual([...ns.discovery.planDiscovery({ ...base, rememberedUrl: 'http://10.0.0.1:9/zotero/bridge-config' })], beaconOnly);
});

test('probe returns the config payload (including wsUrl) from a successful fetch', async () => {
  const { ns } = loadScriptContext('discovery.js');
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return okFetch(WS_PAYLOAD)(url);
  };
  const clock = makeClock();
  const discovery = ns.discovery.createDiscovery({ fetchImpl, ...clock });
  const config = await discovery.probe('http://127.0.0.1:43199/zotero/bridge-config');
  assert.equal(config.wsUrl, WS_PAYLOAD.wsUrl);
  assert.equal(config.beacon, true);
  assert.equal(config.pid, 4242);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:43199/zotero/bridge-config');
});

test('probe rejects a payload whose wsUrl is not the loopback bridge', async () => {
  const { ns } = loadScriptContext('discovery.js');
  const clock = makeClock();
  const bad = { wsUrl: 'ws://evil.example:43199/zotero/bridge', beacon: false };
  const discovery = ns.discovery.createDiscovery({ fetchImpl: okFetch(bad), ...clock });
  assert.equal(await discovery.probe('http://127.0.0.1:43199/zotero/bridge-config'), undefined);
});

test('probe returns undefined for a non-2xx response or malformed JSON', async () => {
  const { ns } = loadScriptContext('discovery.js');
  const clock = makeClock();
  const notFound = ns.discovery.createDiscovery({
    fetchImpl: async () => ({ ok: false, status: 404, text: async () => 'nope' }),
    ...clock,
  });
  assert.equal(await notFound.probe('http://127.0.0.1:43199/zotero/bridge-config'), undefined);

  const malformed = ns.discovery.createDiscovery({
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{oops' }),
    ...makeClock(),
  });
  assert.equal(await malformed.probe('http://127.0.0.1:43199/zotero/bridge-config'), undefined);
});

test('discover returns the first config and stops; undefined when every probe fails', async () => {
  const { ns } = loadScriptContext('discovery.js');
  const attempted = [];
  const fetchImpl = async (url) => {
    attempted.push(url);
    if (url.includes('43201')) return okFetch(WS_PAYLOAD)(url);
    throw new Error('ECONNREFUSED');
  };
  const discovery = ns.discovery.createDiscovery({
    fetchImpl,
    beaconPorts: [43199, 43200, 43201],
    legacyPorts: [3080],
    ...makeClock(),
  });
  const config = await discovery.discover();
  assert.equal(config.wsUrl, WS_PAYLOAD.wsUrl);
  assert.deepEqual(attempted, [
    'http://127.0.0.1:43199/zotero/bridge-config',
    'http://127.0.0.1:43200/zotero/bridge-config',
    'http://127.0.0.1:43201/zotero/bridge-config',
  ]);

  const dead = ns.discovery.createDiscovery({
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    beaconPorts: [43199, 43200],
    legacyPorts: [3080],
    ...makeClock(),
  });
  assert.equal(await dead.discover(), undefined);
});

test('discover tries the remembered URL before the beacon ports', async () => {
  const { ns } = loadScriptContext('discovery.js');
  const attempted = [];
  const fetchImpl = async (url) => {
    attempted.push(url);
    if (url.includes('40000')) return okFetch(WS_PAYLOAD)(url);
    throw new Error('ECONNREFUSED');
  };
  const discovery = ns.discovery.createDiscovery({
    fetchImpl,
    rememberedUrl: 'http://127.0.0.1:40000/zotero/bridge-config',
    beaconPorts: [43199],
    legacyPorts: [3080],
    ...makeClock(),
  });
  const config = await discovery.discover();
  assert.equal(config.wsUrl, WS_PAYLOAD.wsUrl);
  assert.equal(attempted[0], 'http://127.0.0.1:40000/zotero/bridge-config');
  assert.equal(attempted.length, 1);
});

test('probe honors the per-probe timeout when the fetch never settles', async () => {
  const { ns } = loadScriptContext('discovery.js');
  const clock = makeClock();
  const fetchImpl = () => new Promise(() => {});
  const discovery = ns.discovery.createDiscovery({ fetchImpl, probeTimeoutMs: 250, ...clock });
  const pending = discovery.probe('http://127.0.0.1:43199/zotero/bridge-config');
  assert.equal(clock.active(250).length, 1, 'a 250ms probe timer must be armed');
  assert.equal(clock.fire(250), true);
  assert.equal(await pending, undefined);
});

test('a probe that resolves before the deadline clears its timer', async () => {
  const { ns } = loadScriptContext('discovery.js');
  const clock = makeClock();
  const discovery = ns.discovery.createDiscovery({ fetchImpl: okFetch(WS_PAYLOAD), probeTimeoutMs: 250, ...clock });
  const config = await discovery.probe('http://127.0.0.1:43199/zotero/bridge-config');
  assert.equal(config.wsUrl, WS_PAYLOAD.wsUrl);
  assert.equal(clock.active(250).length, 0, 'the deadline timer must be cleared');
});
