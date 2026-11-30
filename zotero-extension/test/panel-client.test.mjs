/**
 * Unit tests for `src/panel-client.js` — the panel session-RPC layer (Task P7).
 *
 * The panel rides the SAME socket as the tool channel, so every test loads
 * `protocol.js` + `bridge-client.js` + `panel-client.js` into one `node:vm`
 * sandbox — the exact subscript order bootstrap.js uses — and drives a
 * scriptable FakeWebSocket (copied verbatim from `test/bridge-client.test.mjs`,
 * which bridge-client.js is written against).
 *
 * The second half of this file is regression coverage for the two additive
 * seams Task P7 adds to `bridge-client.js` — the `onFrame` hook (constructor
 * sink + runtime `onFrame(listener)` subscription) and the public `send(frame)`
 * method. The original 13 cases in `test/bridge-client.test.mjs` are left
 * byte-for-byte untouched; their essential assertions are repeated here
 * against the EXTENDED client so a hook that breaks tool dispatch fails here.
 *
 * CROSS-REALM NOTE: objects parsed by JSON inside the vm have the vm's
 * prototypes, so `assert.deepEqual` against a host object would trip the
 * prototype check. `plain()` round-trips any value through JSON to compare
 * structural content, and raw frame identity is asserted with `assert.equal`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createScriptContext, runScriptInContext } from './load-script.mjs';

/** Drain the microtask queue plus a macrotask so async connect steps land. */
async function flush(rounds = 2) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => { setTimeout(resolve, 0); });
  }
}

/** Deterministic timer queue; tests fire timeouts explicitly. */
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

/** Scriptable stand-in for the browser WebSocket constructor (verbatim copy). */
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

/** Structural comparison that ignores the vm/host prototype boundary. */
function plain(value) {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
}

/** Load protocol + bridge-client + panel-client into one fresh sandbox. */
function loadAll(globals = {}) {
  const ctx = createScriptContext(globals);
  runScriptInContext(ctx, 'protocol.js');
  runScriptInContext(ctx, 'bridge-client.js');
  runScriptInContext(ctx, 'panel-client.js');
  return { ns: ctx.DSHZotero, ctx };
}

/** Build a BridgeClient against the shared FakeWebSocket. */
function makeBridge(ns, { clock, onToolCall, onFrame, onStateChange, probe } = {}) {
  return new ns.bridgeClient.BridgeClient({
    WebSocketImpl: FakeWebSocket,
    token: 'deadbeef',
    caps: CAPS,
    probe: probe ?? (async () => WS_URL),
    onToolCall: onToolCall ?? (async () => ({ text: 'ok' })),
    onFrame,
    onStateChange,
    now: () => 1000,
    random: () => 1,
    helloTimeoutMs: 5000,
    pingIntervalMs: 30000,
    reconnectBaseMs: 500,
    reconnectMaxMs: 10000,
    ...(clock || {}),
  });
}

/** Start a bridge and return it with its (still closed) socket. */
async function startBridge(options = {}) {
  const clock = makeClock();
  const { ns } = loadAll();
  const bridge = makeBridge(ns, { clock, ...options });
  bridge.start();
  await flush();
  const ws = FakeWebSocket.instances[0];
  return { ns, clock, bridge, ws };
}

/** Start a bridge, complete hello, and attach a panel client on top of it. */
async function setupPanel({ strings, log, random } = {}) {
  const { ns, clock, bridge, ws } = await startBridge();
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  const panel = ns.panelClient.createPanelClient({
    bridgeClient: bridge,
    strings,
    random: random ?? (() => 0.25),
    now: () => 1000,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    log: log ?? (() => {}),
  });
  return { ns, clock, bridge, ws, panel };
}

function sent(ws, type) {
  return ws.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.t === type);
}

test.beforeEach(() => {
  FakeWebSocket.reset();
});

// ---------------------------------------------------------------------------
// Panel client — rpc
// ---------------------------------------------------------------------------

test('rpc() sends {t:rpc,id,method,payload} and resolves on rpc.result ok:true', async () => {
  const { panel, ws } = await setupPanel();
  const promise = panel.rpc('session.list', { limit: 5 });

  const frames = sent(ws, 'rpc');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].t, 'rpc');
  assert.equal(frames[0].method, 'session.list');
  assert.deepEqual(plain(frames[0].payload), { limit: 5 });
  assert.match(frames[0].id, /^rpc-\d+-[a-z0-9]+$/i, 'rpc ids are minted strings');

  ws.message({ t: 'rpc.result', id: frames[0].id, ok: true, result: { sessions: ['s1'] } });
  const result = await promise;
  assert.deepEqual(plain(result), { sessions: ['s1'] });
  assert.equal(panel.listPending(), 0);
});

test('rpc.result ok:false rejects with a coded Error (code + message preserved)', async () => {
  const { panel, ws } = await setupPanel();
  const promise = panel.rpc('session.nope', {});
  const id = sent(ws, 'rpc')[0].id;

  ws.message({ t: 'rpc.result', id, ok: false, error: { code: 'not-found', message: 'no such method' } });
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, 'not-found');
    assert.equal(error.message, 'no such method');
    assert.equal(Object.prototype.toString.call(error), '[object Error]');
    return true;
  });
  assert.equal(panel.listPending(), 0);
});

test('rpc timeout rejects {code:timeout} and a late rpc.result is ignored', async () => {
  const { panel, ws, clock } = await setupPanel();
  const promise = panel.rpc('session.prompt', {}, { timeoutMs: 50 });
  const id = sent(ws, 'rpc')[0].id;
  assert.equal(panel.listPending(), 1);

  // Attach the rejection handler before firing so the deadline cannot surface
  // as an unhandled rejection.
  const rejection = assert.rejects(promise, (error) => {
    assert.equal(error.code, 'timeout');
    assert.equal(error.message, 'RPC timed out');
    return true;
  });
  assert.equal(clock.fire(50), true);
  await rejection;
  assert.equal(panel.listPending(), 0);

  // A response after the deadline must neither resurrect the call nor throw.
  ws.message({ t: 'rpc.result', id, ok: true, result: { too: 'late' } });
  assert.equal(panel.listPending(), 0);
});

test('two concurrent rpcs settle only their own ids (no cross-talk)', async () => {
  const { panel, ws } = await setupPanel();
  const p1 = panel.rpc('session.list', { n: 1 });
  const p2 = panel.rpc('session.state', { n: 2 });
  const [f1, f2] = sent(ws, 'rpc');
  assert.notEqual(f1.id, f2.id);

  ws.message({ t: 'rpc.result', id: f2.id, ok: true, result: { from: 'p2' } });
  ws.message({ t: 'rpc.result', id: f1.id, ok: true, result: { from: 'p1' } });

  assert.deepEqual(plain(await p1), { from: 'p1' });
  assert.deepEqual(plain(await p2), { from: 'p2' });
  assert.equal(panel.listPending(), 0);
});

test('rpc.result for an unknown/late id is ignored without throwing', async () => {
  const { panel, ws } = await setupPanel();
  const promise = panel.rpc('session.list', {});
  const id = sent(ws, 'rpc')[0].id;

  ws.message({ t: 'rpc.result', id: 'rpc-999-dead', ok: true, result: 1 });
  ws.message({ t: 'rpc.result', id: 'rpc-998-dead', ok: false, error: { code: 'x', message: 'y' } });
  assert.equal(panel.listPending(), 1, 'the real call is still pending');

  ws.message({ t: 'rpc.result', id, ok: true, result: { alive: true } });
  assert.deepEqual(plain(await promise), { alive: true });
});

// ---------------------------------------------------------------------------
// Panel client — respond
// ---------------------------------------------------------------------------

test('respond() sends {t:respond,id,rpcId,result} and resolves on respond.result ok:true', async () => {
  const { panel, ws } = await setupPanel();
  const answer = { ok: true, value: { choice: 'approve' } };
  const promise = panel.respond('rpcId-7', answer);

  const frames = sent(ws, 'respond');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].t, 'respond');
  assert.equal(frames[0].rpcId, 'rpcId-7');
  assert.match(frames[0].id, /^respond-\d+-[a-z0-9]+$/i);
  assert.deepEqual(plain(frames[0].result), answer);

  ws.message({ t: 'respond.result', id: frames[0].id, ok: true, result: { accepted: true } });
  assert.deepEqual(plain(await promise), { accepted: true });
  assert.equal(panel.listPending(), 0);
});

test('respond.result ok:false rejects with a coded Error', async () => {
  const { panel, ws } = await setupPanel();
  const promise = panel.respond('rpcId-8', {
    ok: false,
    error: { code: 'rejected', message: 'user said no', details: {} },
  });
  const id = sent(ws, 'respond')[0].id;

  ws.message({
    t: 'respond.result', id, ok: false,
    error: { code: 'expired', message: 'event already handled' },
  });
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, 'expired');
    assert.equal(error.message, 'event already handled');
    return true;
  });
  assert.equal(panel.listPending(), 0);
});

test('respond times out at the 10s default deadline and a late result is ignored', async () => {
  const { panel, ws, clock } = await setupPanel();
  const promise = panel.respond('rpcId-9', { ok: true });
  const id = sent(ws, 'respond')[0].id;

  const rejection = assert.rejects(promise, (error) => {
    assert.equal(error.code, 'timeout');
    return true;
  });
  assert.equal(clock.fire(10000), true, 'the default respond deadline is 10s');
  await rejection;
  assert.equal(panel.listPending(), 0);

  ws.message({ t: 'respond.result', id, ok: true, result: 1 });
  assert.equal(panel.listPending(), 0);
});

test('respond.result for an unknown id is ignored without throwing', async () => {
  const { panel, ws } = await setupPanel();
  const promise = panel.respond('rpcId-u', { ok: true });
  const id = sent(ws, 'respond')[0].id;

  ws.message({ t: 'respond.result', id: 'respond-999-zz', ok: true, result: 1 });
  assert.equal(panel.listPending(), 1, 'the real respond is still pending');

  ws.message({ t: 'respond.result', id, ok: true, result: { done: true } });
  assert.deepEqual(plain(await promise), { done: true });
});

// ---------------------------------------------------------------------------
// Panel client — events
// ---------------------------------------------------------------------------

test('onEvent delivers the exact inner frame to every listener; unsubscribe stops delivery', async () => {
  const { panel, ws } = await setupPanel();
  const rawA = [];
  const rawB = [];
  const offA = panel.onEvent((frame) => { rawA.push(frame); });
  const offB = panel.onEvent((frame) => { rawB.push(frame); });

  const first = { rpcId: 'rpc-a', method: 'delta', payload: { text: 'h' } };
  ws.message({ t: 'event', frame: first });

  assert.equal(rawA.length, 1);
  assert.equal(rawB.length, 1);
  assert.equal(rawA[0], rawB[0], 'every listener receives the same frame object');
  assert.equal(rawA[0].t, undefined, 'the inner frame, not the event wrapper');
  assert.deepEqual(plain(rawA[0]), first);

  offA();
  offA(); // idempotent
  ws.message({ t: 'event', frame: { rpcId: 'rpc-b', method: 'delta', payload: { text: 'i' } } });
  assert.equal(rawA.length, 1, 'an unsubscribed listener receives nothing');
  assert.equal(rawB.length, 2);

  offB();
  ws.message({ t: 'event', frame: { rpcId: 'rpc-c', method: 'delta', payload: { text: 'j' } } });
  assert.deepEqual(rawB.map((frame) => frame.rpcId), ['rpc-a', 'rpc-b']);
});

test('a throwing event listener is caught and cannot block the other listeners', async () => {
  const logs = [];
  const { panel, ws } = await setupPanel({ log: (message) => { logs.push(message); } });
  const delivered = [];
  panel.onEvent(() => { throw new Error('listener boom'); });
  panel.onEvent((frame) => { delivered.push(frame.rpcId); });

  ws.message({ t: 'event', frame: { rpcId: 'e1', method: 'delta', payload: null } });
  ws.message({ t: 'event', frame: { rpcId: 'e2', method: 'delta', payload: null } });

  assert.deepEqual(delivered, ['e1', 'e2'], 'the healthy listener keeps receiving');
  assert.ok(logs.some((message) => String(message).includes('listener boom')),
    'the failure is logged, not thrown');
});

test('onEvent rejects non-function listeners with a no-op unsubscribe', async () => {
  const { panel, ws } = await setupPanel();
  const off = panel.onEvent(null);
  assert.equal(typeof off, 'function');
  off();
  off();
  // Must not throw on a frame that has no subscribers.
  ws.message({ t: 'event', frame: { rpcId: 'e', method: 'm', payload: null } });
});

// ---------------------------------------------------------------------------
// Panel client — dispose / diagnostics / construction
// ---------------------------------------------------------------------------

test('dispose() rejects every pending rpc/respond with {code:bridge-closed} and clears timers', async () => {
  const { panel, ws, clock } = await setupPanel();
  const pRpc = panel.rpc('session.prompt', {});
  const pRespond = panel.respond('rpcId-x', { ok: true });
  assert.equal(panel.listPending(), 2);
  assert.equal(clock.active(30000).length, 1, 'rpc deadline armed');
  assert.equal(clock.active(10000).length, 1, 'respond deadline armed');

  const r1 = assert.rejects(pRpc, (error) => { assert.equal(error.code, 'bridge-closed'); return true; });
  const r2 = assert.rejects(pRespond, (error) => { assert.equal(error.code, 'bridge-closed'); return true; });
  panel.dispose();

  await r1;
  await r2;
  assert.equal(panel.listPending(), 0);
  assert.equal(clock.active(30000).length, 0, 'rpc timer cleared');
  assert.equal(clock.active(10000).length, 0, 'respond timer cleared');
  assert.equal(sent(ws, 'rpc').length, 1, 'dispose itself writes nothing');
});

test('dispose() clears listeners, ignores later frames, and is idempotent', async () => {
  const { panel, ws } = await setupPanel();
  let delivered = 0;
  panel.onEvent(() => { delivered += 1; });
  const promise = panel.rpc('session.list', {});
  const id = sent(ws, 'rpc')[0].id;
  const rejection = assert.rejects(promise, (error) => {
    assert.equal(error.code, 'bridge-closed');
    return true;
  });

  panel.dispose();
  panel.dispose(); // a second dispose must not throw

  ws.message({ t: 'event', frame: { rpcId: 'late', method: 'delta', payload: null } });
  ws.message({ t: 'rpc.result', id, ok: true, result: { late: true } });

  await rejection;
  assert.equal(delivered, 0, 'no event reaches a disposed client');
  assert.equal(panel.listPending(), 0);
});

test('listPending() reports the live correlation count', async () => {
  const { panel, ws, clock } = await setupPanel();
  assert.equal(panel.listPending(), 0);

  const p1 = panel.rpc('session.list', {});
  assert.equal(panel.listPending(), 1);
  const p2 = panel.respond('rpc-q', { ok: true });
  assert.equal(panel.listPending(), 2);

  ws.message({ t: 'rpc.result', id: sent(ws, 'rpc')[0].id, ok: true, result: 1 });
  await p1;
  assert.equal(panel.listPending(), 1, 'settling one call drops only that entry');

  const r2 = assert.rejects(p2, (error) => { assert.equal(error.code, 'timeout'); return true; });
  clock.fire(10000);
  await r2;
  assert.equal(panel.listPending(), 0);
});

test('createPanelClient validates its bridgeClient seam', () => {
  const { ns } = loadAll();
  assert.throws(() => ns.panelClient.createPanelClient({}), /bridgeClient/);
  assert.throws(() => ns.panelClient.createPanelClient({ bridgeClient: {} }), /onFrame/);
  assert.throws(
    () => ns.panelClient.createPanelClient({ bridgeClient: { onFrame() {} } }),
    /send/,
  );
});

test('strings table supplies the localized timeout and bridge-closed messages', async () => {
  const clock = makeClock();
  const { ns } = loadAll();
  const bridge = makeBridge(ns, { clock });
  bridge.start();
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });

  const panel = ns.panelClient.createPanelClient({
    bridgeClient: bridge,
    strings: { rpcTimeout: '请求超时', bridgeClosed: '桥连接已关闭' },
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    log: () => {},
  });

  const p1 = panel.rpc('session.list', {}, { timeoutMs: 50 });
  const r1 = assert.rejects(p1, (error) => {
    assert.equal(error.code, 'timeout');
    assert.equal(error.message, '请求超时');
    return true;
  });
  clock.fire(50);
  await r1;

  const p2 = panel.rpc('session.list', {});
  const r2 = assert.rejects(p2, (error) => {
    assert.equal(error.code, 'bridge-closed');
    assert.equal(error.message, '桥连接已关闭');
    return true;
  });
  panel.dispose();
  await r2;
});

test('rpc() falls back to the 30s default deadline for invalid timeoutMs', async () => {
  const { panel, clock } = await setupPanel();
  const p1 = panel.rpc('a', {}, { timeoutMs: 0 });
  const p2 = panel.rpc('b', {}, { timeoutMs: Number.NaN });
  assert.equal(clock.active(30000).length, 2, 'invalid values arm the default deadline');

  const settled = [p1, p2].map((promise) => assert.rejects(promise, (error) => {
    assert.equal(error.code, 'bridge-closed');
    return true;
  }));
  panel.dispose();
  await Promise.all(settled);
});

test('rpc/respond ids are unique and carry distinct prefixes', async () => {
  const { panel, ws } = await setupPanel();
  const promises = [];
  for (let i = 0; i < 5; i++) promises.push(panel.rpc('session.list', { i }));
  promises.push(panel.respond('rpc-z', { ok: true }));

  const rpcIds = sent(ws, 'rpc').map((frame) => frame.id);
  const respondIds = sent(ws, 'respond').map((frame) => frame.id);
  assert.equal(new Set([...rpcIds, ...respondIds]).size, rpcIds.length + respondIds.length,
    'every minted id is unique');
  assert.ok(rpcIds.every((id) => /^rpc-\d+-/.test(id)));
  assert.ok(respondIds.every((id) => /^respond-\d+-/.test(id)));

  const settled = promises.map((promise) => assert.rejects(promise, (error) => {
    assert.equal(error.code, 'bridge-closed');
    return true;
  }));
  panel.dispose();
  await Promise.all(settled);
});

test('panel client sends exclusively through the bridgeClient.send seam', async () => {
  const { panel, bridge, ws } = await setupPanel();
  const calls = [];
  const original = bridge.send.bind(bridge);
  bridge.send = (frame) => { calls.push(frame); return original(frame); };

  const promise = panel.rpc('session.list', {});
  assert.equal(calls.length, 1, 'the panel went through the seam exactly once');
  assert.equal(calls[0].t, 'rpc');
  assert.equal(calls[0].method, 'session.list');

  ws.message({ t: 'rpc.result', id: calls[0].id, ok: true, result: { sessions: [] } });
  assert.deepEqual(plain(await promise), { sessions: [] });
  assert.equal(sent(ws, 'rpc').length, 1, 'the seam wrote exactly one frame to the wire');
});

// ---------------------------------------------------------------------------
// BridgeClient — unknown-frame tolerance (the default-branch fix)
// ---------------------------------------------------------------------------

test('BridgeClient tolerates rpc.result/respond.result/event/unknown frames and keeps the socket open', async () => {
  const seen = [];
  const { bridge, ws } = await startBridge({
    onFrame: (frame) => { seen.push(frame.t); },
  });
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  assert.equal(bridge.state, 'ready');

  ws.message({ t: 'rpc.result', id: 'r1', ok: true, result: 1 });
  ws.message({ t: 'respond.result', id: 'p1', ok: false, error: { code: 'x', message: 'y' } });
  ws.message({ t: 'event', frame: { rpcId: 'e', method: 'delta', payload: {} } });
  ws.message({ t: 'future.frame', value: 1 });

  assert.equal(bridge.state, 'ready', 'no frame may tear the session down');
  assert.equal(ws.readyState, 1, 'the socket must stay OPEN');
  assert.deepEqual(seen,
    ['hello.ok', 'rpc.result', 'respond.result', 'event', 'future.frame'],
    'onFrame sees every parsed frame exactly once');
  await bridge.stop();
});

// ---------------------------------------------------------------------------
// BridgeClient — onFrame hook is additive
// ---------------------------------------------------------------------------

test('onFrame also sees hello.ok while internal handling still moves to ready', async () => {
  const seen = [];
  const { bridge, ws } = await startBridge({ onFrame: (frame) => { seen.push(frame.t); } });
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });

  assert.equal(bridge.state, 'ready');
  assert.ok(seen.includes('hello.ok'));
  await bridge.stop();
});

test('onFrame also sees tool.call while onToolCall still runs and tool.result is sent', async () => {
  const seen = [];
  let toolCalls = 0;
  const { bridge, ws } = await startBridge({
    onFrame: (frame) => { seen.push(frame.t); },
    onToolCall: async () => { toolCalls += 1; return { text: '[]' }; },
  });
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  ws.message({
    t: 'tool.call', id: 'c1', name: 'zotero_list_libraries',
    args: {}, expiresAt: 100000,
  });
  await flush();

  assert.equal(toolCalls, 1, 'the tool path is untouched');
  assert.ok(seen.includes('tool.call'), 'the hook fires in addition, not instead');
  assert.deepEqual(sent(ws, 'tool.result'), [
    { t: 'tool.result', id: 'c1', ok: true, result: { text: '[]' } },
  ]);
  await bridge.stop();
});

test('onFrame also sees ping; pong is still sent', async () => {
  const seen = [];
  const { bridge, ws } = await startBridge({ onFrame: (frame) => { seen.push(frame.t); } });
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  ws.message({ t: 'ping' });

  assert.ok(seen.includes('ping'));
  assert.deepEqual(sent(ws, 'pong'), [{ t: 'pong' }]);
  await bridge.stop();
});

test('bridgeClient.onFrame(listener) registers a runtime subscriber with an idempotent unsubscribe', async () => {
  const seen = [];
  const { bridge, ws } = await startBridge();
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });

  const off = bridge.onFrame((frame) => { seen.push(frame.t); });
  const noop = bridge.onFrame(null); // non-function: no-op unsubscribe
  noop();
  noop();

  ws.message({ t: 'rpc.result', id: 'x', ok: true, result: 1 });
  assert.deepEqual(seen, ['rpc.result']);

  off();
  off();
  ws.message({ t: 'event', frame: { rpcId: 'e', method: 'm', payload: 1 } });
  assert.deepEqual(seen, ['rpc.result'], 'unsubscribed listeners receive nothing');
  await bridge.stop();
});

// ---------------------------------------------------------------------------
// BridgeClient — original behaviour, re-asserted against the extended client
// ---------------------------------------------------------------------------

test('REGRESSION: hello.ok still moves the client to ready and arms the watchdog', async () => {
  const { bridge, ws, clock } = await startBridge();
  ws.open();
  await flush();
  ws.message({ t: 'hello.ok', caps: CAPS });

  assert.equal(bridge.state, 'ready');
  assert.equal(clock.active(5000).length, 0, 'hello deadline must be cleared');
  assert.equal(clock.active(60000).length, 1, 'watchdog (2x ping interval) must be armed');
  await bridge.stop();
});

test('REGRESSION: tool.call still runs onToolCall and answers with a correlated tool.result', async () => {
  let release;
  const answer = new Promise((resolve) => { release = resolve; });
  const seen = [];
  const { bridge, ws } = await startBridge({
    onToolCall: async (frame, context) => {
      seen.push({ frame, signal: context.signal });
      return answer;
    },
  });
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  ws.message({
    t: 'tool.call', id: 'call-1', name: 'zotero_list_libraries',
    args: {}, expiresAt: 100000, sessionId: 's1',
  });
  await flush();

  assert.equal(seen.length, 1);
  assert.equal(seen[0].frame.id, 'call-1');
  assert.equal(seen[0].frame.sessionId, 's1');
  assert.equal(seen[0].signal.aborted, false);

  release({ text: '[]' });
  await flush();
  assert.deepEqual(sent(ws, 'tool.result'), [
    { t: 'tool.result', id: 'call-1', ok: true, result: { text: '[]' } },
  ]);
  await bridge.stop();
});

test('REGRESSION: a rejected tool call still settles as tool.result ok:false with its code', async () => {
  const { bridge, ws } = await startBridge({
    onToolCall: async () => {
      const error = new Error('no reader is open');
      error.code = 'no-active-tab';
      throw error;
    },
  });
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  ws.message({
    t: 'tool.call', id: 'call-2', name: 'zotero_get_reader_text',
    args: {}, expiresAt: 100000,
  });
  await flush();

  assert.deepEqual(sent(ws, 'tool.result'), [{
    t: 'tool.result', id: 'call-2', ok: false,
    error: { code: 'no-active-tab', message: 'no reader is open' },
  }]);
  await bridge.stop();
});

test('REGRESSION: server ping is answered with pong', async () => {
  const { bridge, ws } = await startBridge();
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  ws.message({ t: 'ping' });

  assert.deepEqual(sent(ws, 'pong'), [{ t: 'pong' }]);
  await bridge.stop();
});

test('REGRESSION: tool.cancel still aborts the matching call controller', async () => {
  let signal;
  const { bridge, ws } = await startBridge({
    onToolCall: async (_frame, context) => {
      signal = context.signal;
      return new Promise(() => {});
    },
  });
  ws.open();
  ws.message({ t: 'hello.ok', caps: CAPS });
  ws.message({
    t: 'tool.call', id: 'call-9', name: 'zotero_search_items',
    args: {}, expiresAt: 100000,
  });
  await flush();
  assert.equal(signal.aborted, false);

  ws.message({ t: 'tool.cancel', id: 'call-9' });
  assert.equal(signal.aborted, true, 'cancel must abort the in-flight handler');
  await bridge.stop();
});

// ---------------------------------------------------------------------------
// BridgeClient — public send() seam
// ---------------------------------------------------------------------------

test('bridgeClient.send(frame) writes only on an OPEN socket and never throws when closed', async () => {
  const { bridge, ws } = await startBridge();

  assert.equal(bridge.send({ t: 'pong' }), false, 'not before the socket opens');
  assert.equal(ws.sent.length, 0);

  ws.open(); // authenticating; hello.ok has not been presented yet
  assert.equal(
    bridge.send({ t: 'rpc', id: 'pre-auth', method: 'session.list', payload: null }),
    true,
    'send gates on socket OPEN, not on hello.ok (hello itself is pre-auth)',
  );
  assert.equal(sent(ws, 'rpc').length, 1);

  ws.close();
  assert.equal(bridge.send({ t: 'pong' }), false, 'closed socket: false, no throw');
  await bridge.stop();
});
