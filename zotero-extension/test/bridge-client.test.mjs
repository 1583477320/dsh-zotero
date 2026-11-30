import test from 'node:test';
import assert from 'node:assert/strict';
import { loadScriptContext } from './load-script.mjs';

/** Drain the microtask queue plus a macrotask so async connect steps land. */
async function flush(rounds = 2) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => { setTimeout(resolve, 0); });
  }
}

/** Deterministic timer queue; tests fire reconnect timers explicitly. */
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

/** Scriptable stand-in for the browser WebSocket constructor. */
class FakeWebSocket {
  static instances = [];
  static reset() {
    FakeWebSocket.instances = [];
  }

  constructor(url) {
    this.url = url;
    this.readyState = 0; // CONNECTING
    this.OPEN = 1;
    this.CLOSED = 3;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }

  send(data) {
    this.sent.push(data);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    if (typeof this.onclose === 'function') this.onclose({ code: 1000, reason: 'closed' });
  }

  open() {
    this.readyState = 1;
    if (typeof this.onopen === 'function') this.onopen({});
  }

  message(frame) {
    const data = typeof frame === 'string' ? frame : JSON.stringify(frame);
    if (typeof this.onmessage === 'function') this.onmessage({ data });
  }

  drop() {
    this.readyState = 3;
    if (typeof this.onclose === 'function') this.onclose({ code: 1006, reason: 'dropped' });
  }
}

const CAPS = { zoteroVersion: '10.0.8', readOnly: false, supportsReaderText: true };
const WS_URL = 'ws://127.0.0.1:45678/zotero/bridge';

function makeClient({ BridgeClient, clock, onToolCall, random = () => 1, ...rest } = {}) {
  return new BridgeClient({
    WebSocketImpl: FakeWebSocket,
    token: 'deadbeef',
    caps: CAPS,
    probe: async () => WS_URL,
    onToolCall: onToolCall ?? (async () => ({ text: 'ok' })),
    now: () => 1_000,
    random,
    helloTimeoutMs: 5_000,
    pingIntervalMs: 30_000,
    reconnectBaseMs: 500,
    reconnectMaxMs: 10_000,
    ...clock,
    ...rest,
  });
}

function sent(ws, type) {
  return ws.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.t === type);
}

test.beforeEach(() => {
  FakeWebSocket.reset();
});

test('start() opens the discovered socket and sends hello with token + caps', async () => {
  const { ns } = loadScriptContext('bridge-client.js');
  const clock = makeClock();
  const client = makeClient({ BridgeClient: ns.bridgeClient.BridgeClient, clock });

  client.start();
  await flush();
  assert.equal(FakeWebSocket.instances.length, 1);
  const ws = FakeWebSocket.instances[0];
  assert.equal(ws.url, WS_URL);
  assert.equal(ws.sent.length, 0, 'hello must wait for the socket to open');

  ws.open();
  const hellos = sent(ws, 'hello');
  assert.equal(hellos.length, 1);
  assert.deepEqual(hellos[0], { t: 'hello', token: 'deadbeef', caps: CAPS });
  assert.equal(client.state, 'authenticating');
});

test('hello.ok transitions the client to ready and resets the backoff', async () => {
  const { ns } = loadScriptContext('bridge-client.js');
  const clock = makeClock();
  const client = makeClient({ BridgeClient: ns.bridgeClient.BridgeClient, clock });
  client.start();
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  await flush();
  ws.message({ t: 'hello.ok', caps: CAPS });
  assert.equal(client.state, 'ready');
  assert.equal(clock.active(5_000).length, 0, 'hello deadline must be cleared');
  assert.equal(clock.active(60_000).length, 1, 'receive watchdog (2x ping interval) must be armed');
});

test('tool.call invokes onToolCall and its answer is sent as tool.result', async () => {
  const { ns } = loadScriptContext('bridge-client.js');
  const clock = makeClock();
  let release;
  const answer = new Promise((resolve) => { release = resolve; });
  const seen = [];
  const client = makeClient({
    BridgeClient: ns.bridgeClient.BridgeClient,
    clock,
    onToolCall: async (frame, ctx) => {
      seen.push({ frame, signal: ctx.signal });
      return answer;
    },
  });

  client.start();
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  ws.message({ t: 'tool.call', id: 'call-1', name: 'zotero_list_libraries', args: {}, expiresAt: 100_000, sessionId: 's1' });
  await flush();

  assert.equal(seen.length, 1);
  assert.equal(seen[0].frame.id, 'call-1');
  assert.equal(seen[0].frame.sessionId, 's1');
  assert.ok(seen[0].signal instanceof AbortSignal);
  assert.equal(seen[0].signal.aborted, false);

  release({ text: '[]' });
  await flush();
  const results = sent(ws, 'tool.result');
  assert.deepEqual(results, [{ t: 'tool.result', id: 'call-1', ok: true, result: { text: '[]' } }]);
});

test('a rejected tool call settles as ok:false carrying the thrown code', async () => {
  const { ns } = loadScriptContext('bridge-client.js');
  const clock = makeClock();
  const client = makeClient({
    BridgeClient: ns.bridgeClient.BridgeClient,
    clock,
    onToolCall: async () => {
      const err = new Error('no reader is open');
      err.code = 'no-active-tab';
      throw err;
    },
  });
  client.start();
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  ws.message({ t: 'tool.call', id: 'call-2', name: 'zotero_get_reader_text', args: {}, expiresAt: 100_000 });
  await flush();
  const results = sent(ws, 'tool.result');
  assert.deepEqual(results, [{
    t: 'tool.result',
    id: 'call-2',
    ok: false,
    error: { code: 'no-active-tab', message: 'no reader is open' },
  }]);
});

test('an uncoded rejection falls back to the internal error code', async () => {
  const { ns } = loadScriptContext('bridge-client.js');
  const clock = makeClock();
  const client = makeClient({
    BridgeClient: ns.bridgeClient.BridgeClient,
    clock,
    onToolCall: async () => { throw new Error('boom'); },
  });
  client.start();
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  ws.message({ t: 'tool.call', id: 'call-3', name: 'zotero_get_item', args: {}, expiresAt: 100_000 });
  await flush();
  assert.deepEqual(sent(ws, 'tool.result'), [{
    t: 'tool.result', id: 'call-3', ok: false, error: { code: 'internal', message: 'boom' },
  }]);
});

test('tool.cancel aborts the matching call AbortController', async () => {
  const { ns } = loadScriptContext('bridge-client.js');
  const clock = makeClock();
  let seenSignal;
  const client = makeClient({
    BridgeClient: ns.bridgeClient.BridgeClient,
    clock,
    onToolCall: async (_frame, ctx) => {
      seenSignal = ctx.signal;
      return new Promise(() => {});
    },
  });
  client.start();
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  ws.message({ t: 'tool.call', id: 'call-9', name: 'zotero_search_items', args: {}, expiresAt: 100_000 });
  await flush();
  assert.equal(seenSignal.aborted, false);

  ws.message({ t: 'tool.cancel', id: 'call-9' });
  assert.equal(seenSignal.aborted, true, 'cancel must abort the in-flight handler');
});

test('a tool.call that already expired is ignored', async () => {
  const { ns } = loadScriptContext('bridge-client.js');
  const clock = makeClock();
  let calls = 0;
  const client = makeClient({
    BridgeClient: ns.bridgeClient.BridgeClient,
    clock,
    now: () => 50_000,
    onToolCall: async () => { calls += 1; return { text: 'late' }; },
  });
  client.start();
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  ws.message({ t: 'tool.call', id: 'stale', name: 'zotero_get_selected', args: {}, expiresAt: 10_000 });
  await flush();
  assert.equal(calls, 0);
  assert.equal(sent(ws, 'tool.result').length, 0);
});

test('ping from the server is answered with pong', async () => {
  const { ns } = loadScriptContext('bridge-client.js');
  const clock = makeClock();
  const client = makeClient({ BridgeClient: ns.bridgeClient.BridgeClient, clock });
  client.start();
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  ws.message({ t: 'ping' });
  assert.deepEqual(sent(ws, 'pong'), [{ t: 'pong' }]);
});

test('reconnect backoff doubles per failed attempt and caps at 10s', async () => {
  const { ns } = loadScriptContext('bridge-client.js');
  const clock = makeClock();
  const client = makeClient({ BridgeClient: ns.bridgeClient.BridgeClient, clock });
  client.start();
  await flush();

  // First connection authenticates, so the backoff resets to base.
  FakeWebSocket.instances[0].open();
  await flush();
  FakeWebSocket.instances[0].message({ t: 'hello.ok', caps: CAPS });
  FakeWebSocket.instances[0].drop();
  await flush();

  const expected = [500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000];
  for (const delay of expected) {
    assert.equal(clock.active(delay).length, 1, `expected a pending ${delay}ms reconnect timer`);
    assert.equal(clock.fire(delay), true);
    await flush();
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    ws.drop(); // never authenticates: the next delay must grow
    await flush();
  }
  assert.equal(clock.active(10_000).length, 1, 'the delay must stay capped at 10s');
});

test('jitter scales the computed delay down without exceeding it', async () => {
  const { ns } = loadScriptContext('bridge-client.js');
  const clock = makeClock();
  const client = makeClient({
    BridgeClient: ns.bridgeClient.BridgeClient,
    clock,
    random: () => 0, // lowest jitter: 50% of base
  });
  client.start();
  await flush();
  FakeWebSocket.instances[0].open();
  await flush();
  FakeWebSocket.instances[0].message({ t: 'hello.ok', caps: CAPS });
  FakeWebSocket.instances[0].drop();
  await flush();
  assert.equal(clock.active(250).length, 1, 'jittered first delay is 250ms');
  assert.equal(clock.active(500).length, 0);
});

test('a socket that never presents hello is closed by the deadline and retried', async () => {
  const { ns } = loadScriptContext('bridge-client.js');
  const clock = makeClock();
  const client = makeClient({ BridgeClient: ns.bridgeClient.BridgeClient, clock });
  client.start();
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  assert.equal(clock.active(5_000).length, 1);
  assert.equal(clock.fire(5_000), true);
  assert.equal(ws.readyState, 3, 'hello deadline must close a silent socket');
  await flush();
  assert.equal(clock.active(500).length, 1, 'a silent socket schedules a reconnect');
});

test('stop() closes the socket, clears timers, and prevents reconnect', async () => {
  const { ns } = loadScriptContext('bridge-client.js');
  const clock = makeClock();
  const client = makeClient({ BridgeClient: ns.bridgeClient.BridgeClient, clock });
  client.start();
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  await flush();

  await client.stop();
  assert.equal(client.state, 'stopped');
  assert.equal(ws.readyState, 3);
  assert.equal(clock.active().length, 0, 'stop must clear every timer');

  const before = FakeWebSocket.instances.length;
  clock.fire(500);
  clock.fire(30_000);
  await flush();
  assert.equal(FakeWebSocket.instances.length, before, 'stop must prevent any reconnect');
});

test('probe failure schedules a reconnect instead of throwing', async () => {
  const { ns } = loadScriptContext('bridge-client.js');
  const clock = makeClock();
  const client = makeClient({
    BridgeClient: ns.bridgeClient.BridgeClient,
    clock,
    probe: async () => undefined,
  });
  client.start();
  await flush();
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(clock.active(500).length, 1, 'failed discovery still backs off and retries');
  await client.stop();
});
