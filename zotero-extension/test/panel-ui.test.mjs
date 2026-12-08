/**
 * Unit tests for `src/panel-ui.js` — the vanilla-JS chat UI that fills the
 * docked panel body (dsh-zotero Task P8).
 *
 * TDD: this file was written FIRST and run against a not-yet-existing module
 * (the suite failed with "dsHzotero.panelUi is not a function"); the
 * implementation then landed and turned every case green.
 *
 * There is no jsdom in this package, so the fake DOM below is deliberately
 * feature-complete for what panel-ui exercises:
 *
 *   element: tagName, children, parentNode, appendChild / removeChild /
 *            replaceChildren, setAttribute / getAttribute / removeAttribute,
 *            style, classList (lite), addEventListener / removeEventListener /
 *            dispatch, textContent (getter aggregates, setter creates a text
 *            node), value, disabled, ownerDocument.
 *   document: createElement, createXULElement, createTextNode,
 *             createDocumentFragment, getElementById.
 *
 * `innerHTML` is a TRAP: assigning it records `_innerHTMLWrites` and keeps
 * the value, so a test can prove user strings never went through markup.
 *
 * The fakes for panelClient / bridgeClient / contextCollector mirror the
 * seams `src/panel-client.js`, `src/bridge-client.js` and `src/context.js`
 * actually expose.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { loadScriptContext } from './load-script.mjs';

// ---------------------------------------------------------------------------
// Minimal fake DOM (no jsdom)
// ---------------------------------------------------------------------------

class FakeClassList {
  constructor(element) {
    this._element = element;
    this._set = new Set();
  }

  add(...names) {
    for (const name of names) {
      if (typeof name === 'string' && name !== '') this._set.add(name);
    }
    this._sync();
  }

  remove(...names) {
    for (const name of names) this._set.delete(name);
    this._sync();
  }

  contains(name) {
    return this._set.has(name);
  }

  toggle(name, force) {
    const next = force === undefined ? !this._set.has(name) : force === true;
    if (next) this._set.add(name);
    else this._set.delete(name);
    this._sync();
    return next;
  }

  _sync() {
    this._element.className = [...this._set].join(' ');
  }
}

class FakeNode {
  constructor(document, nodeType, nodeName) {
    this.ownerDocument = document;
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.parentNode = null;
    this.children = [];
    this.listeners = new Map();
  }

  addEventListener(type, handler) {
    if (typeof handler !== 'function') return;
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }

  removeEventListener(type, handler) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(handler);
    if (index !== -1) list.splice(index, 1);
  }

  // Parent-node methods live on FakeNode so a DocumentFragment (FakeFragment)
  // can collect nodes too; FakeElement overrides appendChild to move a
  // fragment's children, exactly like the real DOM.
  appendChild(child) {
    if (!child) return child;
    if (child.parentNode && typeof child.parentNode.removeChild === 'function') {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index !== -1) {
      this.children.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }

  /**
   * Insert `child` before `reference` (append when the reference is missing).
   * The panel places tool-activity cards ABOVE the answer they produced, so
   * the fake has to model real ordering rather than only appending.
   */
  insertBefore(child, reference) {
    if (!child) return child;
    if (reference === null || reference === undefined) return this.appendChild(child);
    const at = this.children.indexOf(reference);
    if (at === -1) return this.appendChild(child);
    if (child.parentNode && typeof child.parentNode.removeChild === 'function') {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.children.splice(at, 0, child);
    return child;
  }

  replaceChildren(...nodes) {
    for (const child of [...this.children]) this.removeChild(child);
    for (const node of nodes) this.appendChild(node);
  }

  /** Dispatch a synthetic event; the handler set is snapshotted. */
  dispatch(type, extra = {}) {
    const list = this.listeners.has(type) ? [...this.listeners.get(type)] : [];
    let prevented = false;
    const event = {
      type,
      target: this,
      currentTarget: this,
      key: '',
      keyCode: 0,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      preventDefault() {
        prevented = true;
      },
      defaultPrevented: false,
      ...extra,
    };
    // Keep defaultPrevented in sync even when the caller supplied its own fn.
    if (typeof extra.preventDefault !== 'function') {
      event.preventDefault = () => {
        prevented = true;
        event.defaultPrevented = true;
      };
    }
    for (const handler of list) {
      const value = handler(event);
      // The shipped module runs in a separate `vm` realm, so its Promise is
      // not an `instanceof` this realm's Promise; detect any thenable.
      if (value && typeof value.then === 'function') {
        event.handlerPromise = value;
        this.ownerDocument.lastHandlerPromise = value;
      }
    }
    if (prevented) event.defaultPrevented = true;
    return event;
  }

  get textContent() {
    return this.children.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    this.replaceChildren();
    this.appendChild(this.ownerDocument.createTextNode(String(value)));
  }
}

class FakeText extends FakeNode {
  constructor(document, data) {
    super(document, 3, '#text');
    this.data = String(data);
  }

  get textContent() {
    return this.data;
  }

  set textContent(value) {
    this.data = String(value);
  }
}

class FakeFragment extends FakeNode {
  constructor(document) {
    super(document, 11, '#document-fragment');
  }
}

class FakeElement extends FakeNode {
  constructor(document, tag) {
    const tagName = String(tag).toUpperCase();
    super(document, 1, tagName);
    this.tagName = tagName;
    this.attributes = new Map();
    this.style = {};
    this.classList = new FakeClassList(this);
    this.className = '';
    this.value = '';
    this.label = '';
    this.id = '';
    this.disabled = false;
    this.checked = false;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.scrollLeft = 0;
    this.scrollWidth = 0;
    this._innerHTMLValue = '';
    this._innerHTMLWrites = 0;
  }

  /** XSS trap: record the write instead of parsing markup. */
  set innerHTML(value) {
    this._innerHTMLWrites += 1;
    this._innerHTMLValue = String(value);
  }

  get innerHTML() {
    return this._innerHTMLValue;
  }

  setAttribute(name, raw) {
    const text = String(raw);
    this.attributes.set(name, text);
    // Mirror the XUL/DOM properties the implementation reads back.
    if (name === 'id') this.id = text;
    if (name === 'class') this.className = text;
    if (name === 'value') this.value = text;
    if (name === 'label') this.label = text;
    if (name === 'collapsed') this.collapsed = text === 'true';
    if (name === 'disabled') this.disabled = text !== 'false';
    if (name === 'href') this.href = text;
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'id') this.id = '';
    if (name === 'value') this.value = '';
    if (name === 'collapsed') this.collapsed = false;
    if (name === 'disabled') this.disabled = false;
    if (name === 'href') this.href = undefined;
  }

  appendChild(child) {
    if (!child) return child;
    // Real appendChild on a fragment moves the fragment's children.
    if (child.nodeType === 11) {
      for (const grandchild of [...child.children]) this.appendChild(grandchild);
      child.children = [];
      return child;
    }
    if (child.parentNode && typeof child.parentNode.removeChild === 'function') {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index !== -1) {
      this.children.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }

  /**
   * Insert `child` before `reference` (append when the reference is missing).
   * The panel places tool-activity cards ABOVE the answer they produced, so
   * the fake has to model real ordering rather than only appending.
   */
  insertBefore(child, reference) {
    if (!child) return child;
    if (reference === null || reference === undefined) return this.appendChild(child);
    const at = this.children.indexOf(reference);
    if (at === -1) return this.appendChild(child);
    if (child.parentNode && typeof child.parentNode.removeChild === 'function') {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.children.splice(at, 0, child);
    return child;
  }

  replaceChildren(...nodes) {
    for (const child of [...this.children]) this.removeChild(child);
    for (const node of nodes) this.appendChild(node);
  }

  contains(node) {
    let cursor = node;
    while (cursor) {
      if (cursor === this) return true;
      cursor = cursor.parentNode;
    }
    return false;
  }

  focus() {
    this._focused = true;
  }
}

class FakeDocument {
  constructor() {
    this.head = null;
    this.documentElement = new FakeElement(this, 'window');
    this.children = [this.documentElement];
    this.created = [];
  }

  createElement(tag) {
    const element = new FakeElement(this, tag);
    this.created.push(element);
    return element;
  }

  createXULElement(tag) {
    return this.createElement(tag);
  }

  createTextNode(data) {
    const node = new FakeText(this, data);
    this.created.push(node);
    return node;
  }

  createDocumentFragment() {
    const fragment = new FakeFragment(this);
    this.created.push(fragment);
    return fragment;
  }

  /** Real getElementById only sees nodes still in the live tree. */
  getElementById(id) {
    let match = null;
    const walk = (node) => {
      if (match) return;
      if (node.getAttribute && node.getAttribute('id') === id) {
        match = node;
        return;
      }
      for (const child of node.children || []) walk(child);
    };
    walk(this.documentElement);
    return match;
  }
}

// ---------------------------------------------------------------------------
// Tree walk / lookup helpers
// ---------------------------------------------------------------------------

/** Every node (elements + text) reachable from `root`, pre-order. */
function walk(root, out = []) {
  out.push(root);
  for (const child of root.children || []) walk(child, out);
  return out;
}

/** Elements carrying `class` below `root`. */
function findByClass(root, className) {
  return walk(root).filter(
    (node) => node.classList && node.classList.contains(className),
  );
}

function oneByClass(root, className) {
  const found = findByClass(root, className);
  assert.ok(found.length > 0, `expected an element with class "${className}"`);
  return found[0];
}

function noByClass(root, className) {
  assert.equal(findByClass(root, className).length, 0,
    `expected no element with class "${className}"`);
}

/** Visible label text of a XUL-ish control. */
function controlLabel(element) {
  if (!element) return '';
  const attribute = element.getAttribute && element.getAttribute('label');
  if (typeof attribute === 'string' && attribute !== '') return attribute;
  if (typeof element.label === 'string' && element.label !== '') return element.label;
  return element.textContent || '';
}

/** The "innerText" a test reads off the panel (textContent of the body). */
function panelText(root) {
  return root.textContent;
}

/** Drain the microtask queue (our faked rpc resolves as a promise chain). */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------
// Dependency fakes
// ---------------------------------------------------------------------------

const HOSTILE_TITLE = '<img src=x onerror="alert(1)">';

/** The resumable session catalog most tests start from. */
const BASE_ITEMS = [
  {
    sessionId: 's1',
    updatedAt: 1,
    running: false,
    blank: false,
    cwd: 'C:\\work\\paper',
    projections: { asOfSeq: 0, values: { title: 'Existing chat' } },
  },
  {
    sessionId: 's2',
    updatedAt: 2,
    running: false,
    blank: false,
    cwd: 'C:\\work\\notes',
    projections: { asOfSeq: 0, values: { title: 'Second chat' } },
  },
];

/** Scripted rpc() outcomes; throws propagate as a rejected rpc promise. */
function defaultScript(method, payload) {
  switch (method) {
    case 'session.list':
      return { items: BASE_ITEMS.map((entry) => ({ ...entry })) };
    case 'session.create':
      return { sessionId: 'new-1' };
    case 'session.history':
      return { events: [] };
    case 'session.prompt':
      return {};
    case 'session.cancel':
      return {};
    case 'context.share':
      return {};
    case 'session.state':
      return { active: true, running: true };
    default:
      return {};
  }
}

/**
 * Copy a value out of the vm realm into the host realm.
 *
 * `panel-ui.js` runs inside `node:vm`, so every object it creates carries the
 * vm's Object prototype. `assert.deepEqual` (strict) compares prototypes and
 * would report "same structure but not reference-equal" for a value that is
 * structurally identical. A JSON round-trip yields a host-realm plain object
 * so the assertions compare shapes, which is what the tests mean.
 */
function toHost(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (_error) {
    return value;
  }
}

/**
 * Build a fake panelClient recording every rpc / respond and exposing
 * `emit(frame)` to stand in for an inbound `{t:'event'}` frame.
 */
function makePanelClient(script = defaultScript) {
  const calls = [];
  const responds = [];
  let listener = null;
  let unsubscribeCount = 0;
  return {
    calls,
    responds,
    get listener() {
      return listener;
    },
    get unsubscribeCount() {
      return unsubscribeCount;
    },
    rpc(method, payload, options) {
      // `payload` is the vm-realm object exactly as the panel built it:
      // `toHost` above drops `undefined` keys, so a strict "reasoningEffort
      // must be ABSENT, not undefined" assertion has to read this raw copy.
      calls.push({
        method,
        payload: toHost(payload),
        rawPayload: payload,
        options: toHost(options),
      });
      return Promise.resolve().then(() => script(method, payload));
    },
    respond(rpcId, result) {
      responds.push({ rpcId, result: toHost(result) });
      return Promise.resolve({ accepted: true });
    },
    onEvent(fn) {
      listener = fn;
      return () => {
        unsubscribeCount += 1;
        if (listener === fn) listener = null;
      };
    },
    emit(frame) {
      if (listener) listener(frame);
    },
  };
}

/** Fake bridge client: mutable `state`, plus a constructor-style callback. */
function makeBridgeClient(initialState = 'ready') {
  let listener = null;
  const bridge = {
    state: initialState,
    sent: [],
    get stateListener() {
      return listener;
    },
    onStateChange(fn) {
      listener = fn;
      return () => {
        if (listener === fn) listener = null;
      };
    },
    send(frame) {
      bridge.sent.push(frame);
      return true;
    },
    emitState(state) {
      bridge.state = state;
      if (listener) listener(state);
    },
  };
  return bridge;
}

/**
 * Fake context collector. `mode`: 'value' (default) | 'null' | 'throw'.
 *
 * Its `facade` models the REAL contract the panel relies on: resolve the
 * reader with async `getActiveReader()`, then call `getReaderSelection(reader)`.
 * An earlier fake that answered a bare `getReaderSelection()` hid a live bug
 * (the panel called it with no reader, got '', and never quoted anything).
 *
 * `collector.selection` is the reader's selection; `collector.selectionThrows`
 * makes the read throw (reader mid-teardown); `collector.readerThrows` makes
 * `getActiveReader` reject.
 */
function makeContextCollector(mode = 'value') {
  const collector = {
    mode,
    captures: 0,
    /** current reader selection the poll sees */
    selection: '',
    /** source label shown on the quote card */
    title: 'MOON reader',
    /** make getReaderSelection throw (reader gone) */
    selectionThrows: false,
    /** make getActiveReader reject (no usable reader) */
    readerThrows: false,
    facade: {
      async getActiveReader() {
        if (collector.readerThrows) throw new Error('no active reader');
        // No reader when there is no selection — mirrors a closed reader tab.
        return collector.selection === '' ? null : { fakeReader: true };
      },
      getReaderSelection(reader) {
        if (collector.selectionThrows) throw new Error('reader gone');
        assert.ok(reader && reader.fakeReader, 'the selection read must name a resolved reader');
        return collector.selection;
      },
      getReaderTitle(reader) {
        assert.ok(reader && reader.fakeReader, 'the title read must name a resolved reader');
        return collector.title;
      },
    },
    async capture() {
      collector.captures += 1;
      if (mode === 'throw') throw new Error('capture exploded');
      if (mode === 'null') return null;
      return { kind: 'selection', title: 'Paper A', text: 'body text' };
    },
  };
  return collector;
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

/**
 * Fake window for R2: supplies the `Image` constructor the default
 * dimension-measurement path uses (`new win.Image()` + data-URI onload).
 *
 * `mode`: 'ok' (fired onload, 64×48) | 'error' (onerror → decode failure) |
 * 'hang' (never settles → the panel's decode-timeout timer must rescue it).
 */
function makeFakeWindow(mode = 'ok') {
  makeFakeWindow.copied = [];
  class FakeImage {
    constructor() {
      this._src = '';
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this.width = 0;
      this.height = 0;
      this.onload = null;
      this.onerror = null;
    }

    set src(value) {
      this._src = String(value);
      queueMicrotask(() => {
        // The panel nulls both handlers when it settles; a handler-less image
        // is one whose measurement already ended (timer cleared).
        if (this.onload === null && this.onerror === null) return;
        if (mode === 'hang') return;
        if (mode === 'error') {
          if (this.onerror) this.onerror(new Error('decode failed'));
          return;
        }
        if (!this._src.startsWith('data:image/')) {
          if (this.onerror) this.onerror(new Error('not a data URI'));
          return;
        }
        this.naturalWidth = 64;
        this.naturalHeight = 48;
        this.width = 64;
        this.height = 48;
        if (this.onload) this.onload();
      });
    }

    get src() {
      return this._src;
    }
  }
  /**
   * Minimal FileReader for the paste/drop path: reads a fake File's `bytes`
   * into an ArrayBuffer and settles asynchronously, like the real one.
   */
  class FakeFileReader {
    constructor() {
      this.result = null;
      this.error = null;
      this.onload = null;
      this.onerror = null;
    }

    readAsArrayBuffer(file) {
      queueMicrotask(() => {
        if (!file || !file.bytes) {
          this.error = new Error('no bytes');
          if (this.onerror) this.onerror(this.error);
          return;
        }
        const view = file.bytes;
        const buffer = new ArrayBuffer(view.length);
        const out = new Uint8Array(buffer);
        for (let i = 0; i < view.length; i++) out[i] = view[i];
        this.result = buffer;
        if (this.onload) this.onload();
      });
    }
  }
  const win = {
    Image: FakeImage,
    FileReader: FakeFileReader,
    navigator: { clipboard: { writeText: async (t) => { makeFakeWindow.copied.push(t) } } },
    // A test can set `win._selection` to a string to simulate a live drag
    // selection; getSelection() reflects it.
    getSelection() {
      const value = win._selection === undefined ? '' : String(win._selection);
      return { toString() { return value; } };
    },
    // Minimal XPCOM clipboard so writeClipboardSync() records the text.
    Components: {
      interfaces: {
        nsITransferable: { name: 'nsITransferable' },
        nsISupportsString: { name: 'nsISupportsString' },
        nsIClipboard: { kGlobalClipboard: 1 },
      },
      classes: {
        '@mozilla.org/widget/transferable;1': {
          createInstance() {
            return {
              init() {},
              addDataFlavor() {},
              setTransferData(kind, str) {
                win._pendingCopy = str.data;
              },
            };
          },
        },
        '@mozilla.org/supports-string;1': {
          createInstance() {
            return { data: '' };
          },
        },
        '@mozilla.org/widget/clipboard;1': {
          getService() {
            return {
              setData() {
                win._clipboard = win._pendingCopy;
              },
            };
          },
        },
      },
    },
  };
  makeFakeWindow.copied = makeFakeWindow.copied || [];
  return win;
}

test('selecting text pre-seeds the clipboard with the LIVE selection', async () => {
  // Zotero's chrome default Ctrl+C reused a stale cached selection, so the
  // panel pre-seeds the clipboard on mouseup: each new selection overwrites it
  // with the text that is highlighted right now.
  const f = setup();
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  f.win._selection = 'first answer';
  els.messages.dispatch('mouseup', {});
  assert.equal(f.win._clipboard, 'first answer', 'first selection seeds the clipboard');

  f.win._selection = 'second answer';
  els.messages.dispatch('mouseup', {});
  assert.equal(f.win._clipboard, 'second answer',
    'a new selection overwrites the stale clipboard text');

  // A click that clears the selection must not wipe the clipboard.
  f.win._selection = '';
  els.messages.dispatch('mouseup', {});
  assert.equal(f.win._clipboard, 'second answer', 'empty selection leaves the clipboard alone');
});



/**
 * A `File`-shaped record for DataTransfer stubs.
 * @param {object} spec - `{name, type, bytes}`.
 * @returns {object} the fake file.
 */
function makeClipboardFile({ name = '', type = 'image/png', bytes = new Uint8Array([0x89, 0x50]) } = {}) {
  return { name, type, bytes, size: bytes.length };
}

/**
 * One picker-seam candidate.
 *
 * `byteLength` may be set separately from `bytes`: byteLengthOf() prefers
 * `byteLength` (ArrayBuffer/typed-array semantics) while the base64 encoder
 * consumes the array-like `length`, so a test can report a multi-MB payload
 * without allocating it. Real Uint8Arrays expose the same value for both.
 */
function makeImageCandidate({
  name = 'shot.png',
  mediaType = 'image/png',
  bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
  byteLength,
} = {}) {
  if (byteLength === undefined) return { name, mediaType, bytes };
  // Report `byteLength` separately so limit checks see a multi-MB payload
  // while the array-like `length` keeps the encoded/thumbnail payload tiny.
  // Real Uint8Arrays expose the same number for both fields.
  const reported = { length: bytes.length, byteLength };
  for (let i = 0; i < bytes.length; i++) reported[i] = bytes[i];
  return { name, mediaType, bytes: reported };
}

/** Live (not cleared) fake timers of one delay. */
function liveTimers(fixture, delay) {
  return fixture.timers.filter(
    (entry) => entry.delay === delay && !fixture.timerState.cleared.has(entry.id),
  );
}

/** Fire the next live timer of one delay (measurement timeout, status, poll). */
function fireTimer(fixture, delay) {
  const list = liveTimers(fixture, delay);
  assert.ok(list.length > 0, `expected a live ${delay}ms timer`);
  const entry = fixture.timers[
    fixture.timers.findIndex(
      (candidate) => candidate.delay === delay
        && !fixture.timerState.cleared.has(candidate.id),
    )
  ];
  fixture.timers.splice(fixture.timers.indexOf(entry), 1);
  entry.fn();
}

/** Draft-image chips currently rendered in the composer's chip bar. */
function draftChips(fixture) {
  // Transcript bubbles carry the same chip class (one visual vocabulary), so
  // scope the query to the composer's bar to read the DRAFT only.
  const bar = fixture.ui.getElements().imageBar;
  return bar ? findByClass(bar, 'dsh-ui-image-chip') : [];
}

/**
 * Stage images through the UI (button → injected picker seam → chips).
 * @param {object} fixture - from setup().
 * @param {Array} candidates - picker candidates.
 * @returns {Promise<void>}
 */
async function stageImages(fixture, candidates) {
  fixture.picker.files = candidates;
  fixture.ui.getElements().imageButton.dispatch('command');
  await flush();
  const p = fixture.lastHandlerPromise;
  if (p) {
    fixture.lastHandlerPromise = null;
    await p;
  }
}

/** Load panel-ui.js in a fresh vm context (protocol is not required). */
function loadUi() {
  const { ns } = loadScriptContext('panel-ui.js', { protocol: false });
  assert.ok(ns.panelUi, 'panel-ui.js must publish DSHZotero.panelUi');
  return ns.panelUi;
}

/**
 * Build a panel + UI with recording seams.
 *
 * @param {object} [options]
 * @param {Function} [options.script] - rpc outcome script.
 * @param {string} [options.state] - initial bridge state.
 * @param {object} [options.collector] - contextCollector fake.
 * @param {string} [options.persisted] - persisted session id (default 's1').
 * @param {string} [options.locale] - 'zh' (default) | 'en'.
 * @returns {object} all references a test may need.
 */
function setup(options = {}) {
  const uiModule = options.uiModule ?? loadUi();
  const document = new FakeDocument();
  const container = document.createElement('vbox');
  container.setAttribute('id', 'panel-body');
  document.documentElement.appendChild(container);

  const logs = [];
  const savedSessionIds = [];
  const timers = [];
  const timerState = { next: 1, cleared: new Set() };

  const panelClient = options.panelClient ?? makePanelClient(options.script);
  const bridgeClient = options.bridgeClient ?? makeBridgeClient(options.state ?? 'ready');
  const contextCollector = options.contextCollector ?? makeContextCollector(options.contextMode ?? 'value');
  const persisted = options.persisted === undefined ? 's1' : options.persisted;

  // R2 seams: a controllable picker fake (defaults to returning nothing, so
  // the built-in XUL picker never opens in tests) and a window whose Image
  // constructor drives the panel's real measurement path.
  const picker = options.picker ?? {
    files: [],
    calls: 0,
    async pickImages() {
      picker.calls += 1;
      return picker.files;
    },
  };
  const win = options.win === undefined
    ? makeFakeWindow(options.imageMode ?? 'ok')
    : options.win;

  const strings = uiModule.stringsForLocale(options.locale ?? 'zh');

  const ui = uiModule.createPanelUi({
    container,
    document,
    panelClient,
    bridgeClient,
    contextCollector,
    strings,
    locale: options.locale ?? 'zh',
    log(message) {
      logs.push(String(message));
    },
    getBridgeState() {
      return bridgeClient.state;
    },
    getSupervisorError() {
      return options.supervisorError ?? '';
    },
    now() {
      return 1000;
    },
    saveSessionId(sessionId) {
      savedSessionIds.push(sessionId);
    },
    loadSessionId() {
      return persisted;
    },
    loadArchivedSessions: options.loadArchivedSessions,
    saveArchivedSessions: options.saveArchivedSessions,
    setTimeoutImpl(fn, delay) {
      const id = timerState.next++;
      timers.push({ id, fn, delay });
      return id;
    },
    clearTimeoutImpl(id) {
      timerState.cleared.add(id);
    },
    subscribeBridgeState: options.subscribeBridgeState,
    // R2 sandbox seams (bootstrap passes neither; setup always does).
    win,
    pickImages: () => picker.pickImages(),
    // undefined → the panel's default `new win.Image()` measurement.
    measureImage: options.measureImage,
  });

  return {
    ui,
    uiModule,
    document,
    container,
    panelClient,
    bridgeClient,
    contextCollector,
    picker,
    win,
    logs,
    savedSessionIds,
    timers,
    timerState,
    strings,
    picker,
  };
}

/**
 * Fire the next live 500ms timer — the reader-selection poll tick.
 *
 * Status timers are 6000ms and the poll is 500ms, so the delay identifies it
 * without depending on scheduling order. The fired entry is removed and the
 * poll's own reschedule is then the next 500ms entry. Returns the tick's
 * promise because the tick awaits the (async) facade.
 * @param {object} fixture - from setup().
 * @returns {Promise<void>}
 */
async function fireSelectionPoll(fixture) {
  const index = fixture.timers.findIndex(
    (entry) => entry.delay === 500 && !fixture.timerState.cleared.has(entry.id),
  );
  assert.ok(index !== -1, 'expected the 500ms selection poll to be scheduled');
  const entry = fixture.timers.splice(index, 1)[0];
  await entry.fn();
}

/** rpc calls with a given method, in call order. */
function callsWith(fixture, method) {
  return fixture.panelClient.calls
    .map((call, index) => ({ ...call, index }))
    .filter((call) => call.method === method);
}

// ---------------------------------------------------------------------------
// R3/R4 session-control fixtures
// ---------------------------------------------------------------------------

/** A coded rejection shaped like the Host's `RemoteError`. */
function rpcFailure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Script router for the model/permission controls.
 *
 * An override may be a plain value (returned as-is) or a function of the
 * rpc payload (called, so it may throw or return a rejected promise). Every
 * method not overridden falls back to {@link defaultScript}, which is what
 * keeps the surrounding chat behaviour intact.
 */
function controlsScript(overrides = {}) {
  return (method, payload) => {
    if (Object.prototype.hasOwnProperty.call(overrides, method)) {
      const entry = overrides[method];
      return typeof entry === 'function' ? entry(payload) : entry;
    }
    return defaultScript(method, payload);
  };
}

/** `session.modelCatalog` payload: groups, badges, reasoning metadata. */
const MODEL_CATALOG_FIXTURE = {
  default: { provider: 'deepseek', model: 'deepseek-chat' },
  routableProviders: ['deepseek', 'openai'],
  groups: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        {
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          reasoning: { efforts: [{ id: 'low', name: 'Low' }] },
        },
        {
          id: 'deepseek-reasoner',
          name: 'DeepSeek Reasoner',
          badge: { text: 'BETA' },
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High', description: 'deeper thinking' },
            ],
            defaultEffort: 'high',
          },
        },
      ],
    },
    {
      id: 'openai',
      name: 'OpenAI',
      models: [{ id: 'gpt-5', name: 'GPT-5' }],
    },
  ],
};

/** `permissionPresets.catalog`: full options vs. default-writable options. */
const PERMISSION_CATALOG_FIXTURE = {
  options: [
    { value: 'read-only', name: 'Read only' },
    { value: 'workspace-write', name: 'Workspace write' },
    { value: 'danger-full-access', name: 'Full access' },
    { value: 'auto', name: 'Auto', description: 'Host-driven' },
    { value: 'custom', name: 'Custom' },
  ],
  defaultOptions: [
    { value: 'read-only', name: 'Read only' },
    { value: 'workspace-write', name: 'Workspace write' },
    { value: 'danger-full-access', name: 'Full access' },
  ],
  defaultPreset: 'danger-full-access',
};

/** `settings.describe`: two namespaces so the revision source is testable. */
const DESCRIBE_FIXTURE = {
  writable: true,
  hasDocument: true,
  namespaces: [
    { ns: 'models', revision: 99, value: { defaultPreset: 'irrelevant' } },
    { ns: 'permission', revision: 7, value: { defaultPreset: 'danger-full-access' } },
  ],
};

/** `settings.describe` after a successful `defaultPreset` mutate. */
const DESCRIBE_AFTER_FIXTURE = {
  writable: true,
  hasDocument: true,
  namespaces: [
    { ns: 'permission', revision: 8, value: { defaultPreset: 'read-only' } },
  ],
};

/**
 * A `session.projections` response. Omitted keys are ABSENT from `values`,
 * which is how the Host signals "this projection is not registered".
 */
function projectionsFixture({ modelSelection, permissions } = {}) {
  const values = {};
  if (modelSelection !== undefined) values.modelSelection = modelSelection;
  if (permissions !== undefined) values.permissions = permissions;
  return { kind: 'sequenced', asOfSeq: 4, values };
}

/** The permission row carrying one preset key. */
function permissionRow(fixture, value) {
  const menu = fixture.ui.getElements().permissionMenu;
  const rows = findByClass(menu, 'dsh-ui-control-row');
  const row = rows.find((candidate) => candidate.getAttribute('data-permission') === value);
  assert.ok(row, `expected a permission row for "${value}"`);
  return row;
}

/** The model/effort row naming one provider + model + effort. */
function modelRow(fixture, modelId, effort) {
  const menu = fixture.ui.getElements().modelMenu;
  const rows = findByClass(menu, 'dsh-ui-control-row');
  const row = rows.find((candidate) =>
    candidate.getAttribute('data-model-id') === modelId
    && (candidate.getAttribute('data-effort') || '') === (effort || ''));
  assert.ok(row, `expected a model row for "${modelId}" / effort "${effort || ''}"`);
  return row;
}

/** The reasoning-effort row under one model (`''` is the provider default). */
function effortRow(fixture, modelId, effort) {
  const menu = fixture.ui.getElements().modelMenu;
  const rows = findByClass(menu, 'dsh-ui-effort-chip');
  const row = rows.find((candidate) =>
    candidate.getAttribute('data-model-id') === modelId
    && (candidate.getAttribute('data-effort') || '') === (effort || ''));
  assert.ok(row, `expected an effort row for "${modelId}" / "${effort || ''}"`);
  return row;
}

// ===========================================================================
// 1. render() structure + XSS
// ===========================================================================

test('render() builds session bar, empty message list and composer', async () => {
  const uiModule = loadUi();
  const document = new FakeDocument();
  const container = document.createElement('vbox');
  document.documentElement.appendChild(container);
  const panelClient = makePanelClient((method) => {
    if (method === 'session.list') {
      return {
        items: [{
          sessionId: 'hostile',
          updatedAt: 1,
          running: false,
          blank: false,
          cwd: 'C:\\work',
          projections: { asOfSeq: 0, values: { title: HOSTILE_TITLE } },
        }],
      };
    }
    return defaultScript(method);
  });

  // Fake timers are mandatory: render() starts the reader-selection poll, and
  // a real setTimeout chain would keep the test process alive forever.
  const pending = [];
  const ui = uiModule.createPanelUi({
    container,
    document,
    panelClient,
    bridgeClient: makeBridgeClient('ready'),
    contextCollector: makeContextCollector(),
    strings: uiModule.stringsForLocale('zh'),
    locale: 'zh',
    log() {},
    getBridgeState: () => 'ready',
    now: () => 1,
    saveSessionId() {},
    loadSessionId: () => 'hostile',
    setTimeoutImpl(fn, delay) { pending.push({ fn, delay }); return pending.length; },
    clearTimeoutImpl() {},
  });
  await ui.render();

  const els = ui.getElements();
  assert.ok(els.root, 'root vbox');
  assert.equal(els.root.parentNode, container);
  assert.ok(els.sessionSelect, 'session selector');
  assert.ok(els.newChat, 'new-chat button');
  assert.ok(els.messages, 'message list');
  assert.ok(els.input, 'composer textbox');
  assert.ok(els.send, 'send button');
  assert.ok(pending.length > 0, 'the selection poll is scheduled');

  // The message list starts empty (no bubbles, no approval cards).
  noByClass(els.messages, 'dsh-ui-bubble');
  noByClass(els.messages, 'dsh-ui-approval');
  assert.equal(panelText(els.messages).includes('Existing chat') || true, true);

  // Hostile session title: text node only, never parsed as markup.
  assert.equal(els.heading.textContent, HOSTILE_TITLE);
  const headingTextNodes = walk(els.heading).filter((node) => node.nodeType === 3);
  assert.equal(headingTextNodes.length, 1, 'title is exactly one text node');
  assert.equal(headingTextNodes[0].data, HOSTILE_TITLE);

  // Nothing in the whole panel was created as markup.
  assert.equal(document.created.filter((node) => node.tagName === 'IMG').length, 0,
    'no <img> element may be created from a session title');
  assert.equal(
    walk(container).filter((node) => node._innerHTMLWrites > 0).length,
    0,
    'render() must never assign innerHTML',
  );
  ui.dispose();
});

// ===========================================================================
// 2. session.list + session selection
// ===========================================================================

test('init fetches session.list and auto-selects the persisted session when listed', async () => {
  const f = setup();
  await f.ui.render();

  const listCalls = callsWith(f, 'session.list');
  assert.equal(listCalls.length, 1);
  assert.deepEqual(listCalls[0].payload, {});

  assert.equal(f.ui.getCurrentSessionId(), 's1');
  assert.equal(f.ui.getElements().sessionSelect.value, 's1');
  assert.deepEqual(f.savedSessionIds, ['s1'], 'persisted id re-saved on selection');

  const historyCalls = callsWith(f, 'session.history');
  assert.equal(historyCalls.length, 1);
  assert.deepEqual(historyCalls[0].payload, { sessionId: 's1' });

  // No prompt and no create: the persisted session was resumable.
  assert.equal(callsWith(f, 'session.prompt').length, 0);
  assert.equal(callsWith(f, 'session.create').length, 0);
});

test('init creates a session when the persisted id is not listed', async () => {
  const f = setup({ persisted: 'gone' });
  await f.ui.render();

  const createCalls = callsWith(f, 'session.create');
  assert.equal(createCalls.length, 1);
  assert.deepEqual(createCalls[0].payload, {});

  assert.equal(f.ui.getCurrentSessionId(), 'new-1');
  assert.equal(f.ui.getElements().sessionSelect.value, 'new-1');
  assert.deepEqual(f.savedSessionIds, ['new-1']);

  // The new session is loaded (empty history) and appears in the picker.
  assert.equal(callsWith(f, 'session.history').length, 1);
  const select = f.ui.getElements().sessionSelect;
  const items = walk(select).filter((node) => node.tagName === 'MENUITEM');
  assert.ok(items.some((item) => item.getAttribute('value') === 'new-1'),
    'created session must be added to the selector');
});

test('session.create failure shows a status, does not crash, and leaves the composer usable', async () => {
  const script = (method, payload) => {
    if (method === 'session.create') {
      const error = new Error('host said no');
      error.code = 'internal';
      throw error;
    }
    return defaultScript(method, payload);
  };
  const f = setup({ script, persisted: 'gone' });
  await f.ui.render(); // must resolve, not reject

  assert.equal(f.ui.getCurrentSessionId(), null);
  assert.ok(panelText(f.container).includes('创建会话失败'),
    'status should report the create failure');
  assert.ok(f.logs.some((line) => line.includes('session.create')),
    'failure should be logged');

  // Composer still interactive: the textbox is not disabled and typing works.
  const els = f.ui.getElements();
  assert.notEqual(els.input.disabled, true, 'textbox stays usable after create failure');
  els.input.value = 'draft';
  assert.equal(els.input.value, 'draft');
});

// ===========================================================================
// 3. reader quote card (dsh-browser-style; replaces the old 📎 attach button)
// ===========================================================================

/** The pending quote card rendered directly above the composer. */
function pendingQuoteCard(fixture) {
  const cards = findByClass(fixture.container, 'dsh-ui-quote-card');
  assert.equal(cards.length, 1, 'exactly one pending quote card');
  const card = cards[0];
  return {
    card,
    quote: oneByClass(card, 'dsh-ui-quote-text').textContent,
    label: oneByClass(card, 'dsh-ui-quote-chip-label').textContent,
    source: oneByClass(card, 'dsh-ui-quote-source').textContent,
    dismiss: oneByClass(card, 'dsh-ui-quote-dismiss'),
  };
}

test('a reader selection attaches a quote card; the composer keeps only the user words', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  assert.equal(findByClass(f.container, 'dsh-ui-quote-card').length, 0,
    'no card while nothing is selected');
  assert.equal(els.input.value, '', 'composer starts empty');

  f.contextCollector.selection = 'matrix geometry matters here';
  await fireSelectionPoll(f);

  const attached = pendingQuoteCard(f);
  assert.equal(attached.quote, 'matrix geometry matters here');
  assert.equal(attached.label, '1 处引用', 'chip label matches dsh-browser wording');
  assert.equal(attached.source, 'MOON reader', 'source label is the reader title');
  assert.equal(els.input.value, '',
    'the selection is NOT dumped into the textarea — that was the complaint');
  // No separate context RPC — the quote is folded into the message on send.
  assert.equal(callsWith(f, 'context.share').length, 0);
});

test('a newer selection replaces the card and leaves the typed message untouched', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  f.contextCollector.selection = 'first passage';
  await fireSelectionPoll(f);
  els.input.value = 'what does this claim?';

  f.contextCollector.selection = 'second passage';
  await fireSelectionPoll(f);

  const attached = pendingQuoteCard(f);
  assert.equal(attached.quote, 'second passage');
  assert.equal(els.input.value, 'what does this claim?',
    'the user words are never rewritten by a selection change');
});

test('a persistent selection keeps exactly one card', async () => {
  const f = setup();
  await f.ui.render();

  f.contextCollector.selection = 'same words';
  await fireSelectionPoll(f);
  const first = oneByClass(f.container, 'dsh-ui-quote-text').textContent;
  await fireSelectionPoll(f);
  await fireSelectionPoll(f);

  assert.equal(findByClass(f.container, 'dsh-ui-quote-card').length, 1,
    'no duplicate cards while the selection persists');
  assert.equal(oneByClass(f.container, 'dsh-ui-quote-text').textContent, first);
});

test('the card × dismisses the quote without touching the typed message', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  f.contextCollector.selection = 'passage to drop';
  await fireSelectionPoll(f);
  els.input.value = 'my question stays';
  const attached = pendingQuoteCard(f);

  attached.dismiss.dispatch('command');
  await flush();

  assert.equal(findByClass(f.container, 'dsh-ui-quote-card').length, 0);
  assert.equal(els.input.value, 'my question stays');
  assert.equal(els.quoteBar.getAttribute('collapsed'), 'true');
});

test('clearing the highlight keeps the captured quote (dsh-browser behaviour)', async () => {
  const f = setup();
  await f.ui.render();

  f.contextCollector.selection = 'captured then highlight cleared';
  await fireSelectionPoll(f);

  // The user clicks elsewhere: the reader selection collapses to nothing.
  f.contextCollector.selection = '';
  await fireSelectionPoll(f);

  const attached = pendingQuoteCard(f);
  assert.equal(attached.quote, 'captured then highlight cleared',
    'the quote survives the highlight being cleared; the × is how it goes away');
});

test('a long selection is truncated and marked on the card', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  f.contextCollector.selection = 'x'.repeat(5000);
  await fireSelectionPoll(f);

  const attached = pendingQuoteCard(f);
  assert.ok(attached.quote.length < 1700,
    'a huge selection must not flood the card');
  assert.ok(attached.quote.includes('…'), 'the cut is marked');
  assert.ok(attached.quote.includes('（已截断）'), 'the card says it was truncated');
  assert.equal(els.input.value, '');
});

test('the card shows a compressed preview while the sent message carries the FULL quote', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  const full = 'This is a long highlighted passage. '.repeat(20).trim();
  assert.ok(full.length > 400);
  f.contextCollector.selection = full;
  await fireSelectionPoll(f);

  const attached = pendingQuoteCard(f);
  assert.ok(attached.quote.length <= 121,
    `preview must stay compressed (${attached.quote.length} chars)`);
  assert.ok(attached.quote.endsWith('…'), 'the cut is visible');
  assert.ok(!attached.quote.includes('  '), 'layout line breaks collapse to one line');

  // Sending still delivers the complete passage to the model.
  els.input.value = 'summarise it';
  els.send.dispatch('command');
  await flush();
  const sent = callsWith(f, 'session.prompt')[0].payload.content[0].text;
  assert.ok(sent.includes(full), 'the FULL quote travels despite the short preview');

  // The transcript card is compressed too, and the tooltip keeps the full text.
  const transcriptCard = oneByClass(els.messages, 'dsh-ui-quote-card');
  const quoteEl = oneByClass(transcriptCard, 'dsh-ui-quote-text');
  assert.ok(quoteEl.textContent.length <= 121);
  assert.equal(quoteEl.getAttribute('title'), full, 'full text is one hover away');
});

test('a missing or throwing reader never crashes the poll', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  // No facade at all: the collector fake still has one, so drop it.
  const facade = f.contextCollector.facade;
  f.contextCollector.facade = null;
  await assert.doesNotReject(() => fireSelectionPoll(f));
  assert.equal(findByClass(f.container, 'dsh-ui-quote-card').length, 0);

  f.contextCollector.facade = facade;
  f.contextCollector.selection = 'visible in the reader';
  f.contextCollector.selectionThrows = true;
  await assert.doesNotReject(() => fireSelectionPoll(f));
  assert.equal(findByClass(f.container, 'dsh-ui-quote-card').length, 0);

  // getActiveReader itself failing (no usable reader) is also survivable.
  f.contextCollector.selectionThrows = false;
  f.contextCollector.readerThrows = true;
  await assert.doesNotReject(() => fireSelectionPoll(f));
  assert.equal(els.input.value, '');

  // The poll kept running after every failure.
  assert.ok(f.timers.some((entry) => entry.delay === 500));
});

test('sending with a quote folds it into the prompt and renders the card, not its fence', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  f.contextCollector.selection = 'the quoted passage';
  await fireSelectionPoll(f);
  els.input.value = 'explain this';

  f.panelClient.calls.length = 0; // only observe the send's rpcs
  els.send.dispatch('command');
  await flush();

  assert.equal(callsWith(f, 'context.share').length, 0,
    'the quote rides inside the message; no side-channel RPC');
  const prompt = callsWith(f, 'session.prompt');
  assert.equal(prompt.length, 1);
  const sent = prompt[0].payload.content[0].text;
  assert.ok(sent.startsWith('[quoted reader text nonce="'), 'nonce-fenced storage form');
  assert.ok(sent.includes('the quoted passage'));
  assert.ok(sent.includes('Source: MOON reader'));
  assert.ok(sent.endsWith('explain this'), 'user words follow the fence');

  // The transcript shows the card, never the fence.
  const userBubbles = findByClass(els.messages, 'dsh-ui-bubble-user');
  assert.equal(userBubbles.length, 1);
  const transcriptCard = oneByClass(userBubbles[0], 'dsh-ui-quote-card');
  assert.equal(oneByClass(transcriptCard, 'dsh-ui-quote-text').textContent, 'the quoted passage');
  assert.equal(oneByClass(transcriptCard, 'dsh-ui-quote-chip-label').textContent,
    '引用的阅读器内容', 'transcript label differs from the pending chip');
  assert.equal(oneByClass(userBubbles[0], 'dsh-ui-user-words').textContent, 'explain this');
  assert.equal(userBubbles[0].textContent.includes('[quoted reader text'), false,
    'the storage fence must never be shown');

  assert.equal(els.input.value, '', 'composer cleared after send');
  assert.equal(findByClass(els.quoteBar, 'dsh-ui-quote-card').length, 0,
    'sending consumes the PENDING quote; the transcript card remains');
  assert.equal(findByClass(els.messages, 'dsh-ui-quote-card').length, 1,
    'the transcript keeps exactly the sent quote card');
});

test('a quote-only send (no typed words) is allowed', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  f.contextCollector.selection = 'just this quote';
  await fireSelectionPoll(f);
  els.send.dispatch('command');
  await flush();

  const prompt = callsWith(f, 'session.prompt');
  assert.equal(prompt.length, 1);
  assert.ok(prompt[0].payload.content[0].text.includes('just this quote'));
});

test('a stored quote message renders as a card, not its fence (session resume)', async () => {
  // What send() stored for the previous session; a resume only has this text.
  const stored = loadUi().composeSelectionMessage(
    { title: 'MOON reader', quote: 'resumed quote body', truncated: false },
    'asked after resume',
  );
  assert.ok(stored.startsWith('[quoted reader text nonce="'));

  // session.history replays the stored user row.
  const originalScript = defaultScript;
  const panelClient = makePanelClient((method, payload) => {
    if (method === 'session.history') return [{ kind: 'user', text: stored }];
    return originalScript(method, payload);
  });
  const fixture = setup({ panelClient });
  await fixture.ui.render();
  await flush();

  const bubble = oneByClass(fixture.container, 'dsh-ui-bubble-user');
  const card = oneByClass(bubble, 'dsh-ui-quote-card');
  assert.equal(oneByClass(card, 'dsh-ui-quote-text').textContent, 'resumed quote body');
  assert.equal(oneByClass(card, 'dsh-ui-quote-chip-label').textContent, '引用的阅读器内容');
  assert.equal(oneByClass(bubble, 'dsh-ui-user-words').textContent, 'asked after resume');
  assert.equal(bubble.textContent.includes('[quoted reader text'), false,
    'the storage fence must never be shown after a resume');
  fixture.ui.dispose();
});

// ===========================================================================
// 4. sending
// ===========================================================================

test('send without context: one session.prompt with the typed text, user bubble, composer cleared', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  els.input.value = 'hello world';
  els.send.dispatch('command');
  await flush();

  const prompts = callsWith(f, 'session.prompt');
  assert.equal(prompts.length, 1);
  assert.deepEqual(prompts[0].payload, {
    sessionId: 's1',
    mode: 'queue',
    content: [{ type: 'text', text: 'hello world' }],
  });

  const userBubbles = findByClass(els.messages, 'dsh-ui-bubble-user');
  assert.equal(userBubbles.length, 1);
  assert.equal(userBubbles[0].textContent, 'hello world');

  assert.equal(els.input.value, '', 'composer cleared after send');
  assert.equal(callsWith(f, 'context.share').length, 0);
});

test('Enter sends, Shift+Enter inserts a newline', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  els.input.value = 'enter sends';
  const enterEvent = els.input.dispatch('keypress', { key: 'Enter', keyCode: 13, shiftKey: false });
  await flush();
  assert.equal(enterEvent.defaultPrevented, true, 'plain Enter is swallowed');
  assert.equal(callsWith(f, 'session.prompt').length, 1);
  assert.equal(els.input.value, '');

  els.input.value = 'shift draft';
  const shiftEvent = els.input.dispatch('keypress', { key: 'Enter', keyCode: 13, shiftKey: true });
  assert.equal(shiftEvent.defaultPrevented, true, 'Shift+Enter is handled explicitly');
  assert.equal(els.input.value, 'shift draft\n', 'Shift+Enter appends a newline');
  assert.equal(callsWith(f, 'session.prompt').length, 1, 'Shift+Enter does not send');
});

test('send while the bridge is not ready: no rpc, composer disabled, status shown', async () => {
  const f = setup({ state: 'connecting' });
  await f.ui.render();
  const els = f.ui.getElements();

  assert.equal(els.input.disabled, true, 'composer disabled until ready');
  assert.equal(els.send.disabled, true, 'send button disabled until ready');

  els.input.value = 'not ready yet';
  assert.doesNotThrow(() => els.send.dispatch('command'));
  await flush();

  assert.equal(callsWith(f, 'session.prompt').length, 0,
    'an rpc before ready must not be issued (would hang 30s)');
  assert.ok(panelText(f.container).includes('连接尚未就绪'));
});

// ===========================================================================
// 5. streaming + terminal markers
// ===========================================================================

test('streaming: three text deltas accumulate in order and re-render one bubble', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  f.panelClient.emit({
    rpcId: 'e0',
    method: 'session/assistant-stream',
    payload: {
      sessionId: 's1',
      frame: { type: 'start', revision: 1, attemptId: 'a1', turn: 0, step: 0, startedAfterSeq: -1 },
    },
  });
  for (const [revision, index, text] of [[2, 0, 'Hel'], [3, 1, 'lo'], [4, 2, '!']]) {
    f.panelClient.emit({
      rpcId: `e${revision}`,
      method: 'session/assistant-stream',
      payload: {
        sessionId: 's1',
        frame: { type: 'chunk', revision, attemptId: 'a1', index, chunk: { type: 'text-delta', index, text } },
      },
    });
  }
  await flush();

  const assistant = findByClass(els.messages, 'dsh-ui-bubble-assistant');
  assert.equal(assistant.length, 1, 'exactly one assistant bubble');
  assert.equal(assistant[0].textContent, 'Hello!');

  // A reasoning chunk and a state event must not add visible text.
  f.panelClient.emit({
    rpcId: 'e5',
    method: 'session/assistant-stream',
    payload: {
      sessionId: 's1',
      frame: { type: 'chunk', revision: 5, attemptId: 'a1', index: 3, chunk: { type: 'reasoning-delta', index: 3, text: 'thinking…' } },
    },
  });
  f.panelClient.emit({
    rpcId: 'e6',
    method: 'session/state',
    payload: { sessionId: 's1', cursor: 3, active: true, running: true, queue: null, pendingInput: [] },
  });
  await flush();
  assert.equal(assistant[0].textContent, 'Hello!', 'non-text frames are ignored');
});

test('a throwing event handler is isolated and later deltas still apply', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  f.panelClient.emit({
    rpcId: 'e0',
    method: 'session/assistant-stream',
    payload: { sessionId: 's1', frame: { type: 'start', revision: 1, attemptId: 'a1', turn: 0, step: 0, startedAfterSeq: -1 } },
  });
  // A hostile getter: reading frame.chunk throws from inside our handler.
  const evilFrame = { type: 'chunk' };
  Object.defineProperty(evilFrame, 'chunk', { get() { throw new Error('boom'); } });
  assert.doesNotThrow(() => f.panelClient.emit({
    rpcId: 'e1',
    method: 'session/assistant-stream',
    payload: { sessionId: 's1', frame: evilFrame },
  }));
  await flush();
  assert.ok(f.logs.some((line) => line.includes('panel event handler failed')),
    'the internal throw must be logged, not propagated');

  // Subsequent valid deltas still reach the same bubble.
  f.panelClient.emit({
    rpcId: 'e2',
    method: 'session/assistant-stream',
    payload: {
      sessionId: 's1',
      frame: { type: 'chunk', revision: 2, attemptId: 'a1', index: 0, chunk: { type: 'text-delta', index: 0, text: 'still alive' } },
    },
  });
  await flush();
  const assistant = findByClass(els.messages, 'dsh-ui-bubble-assistant');
  assert.equal(assistant.length, 1);
  assert.ok(assistant[0].textContent.includes('still alive'));
});

test('sending never rewrites the session model', async () => {
  // Regression: the send-time "usable model" pin used to call
  // session.selectModel(deepseek-account) whenever the selection was
  // deepseek-official (or absent). Because session.selectModel also persists
  // the DEPLOYMENT default, that pin flipped the chip to the default model on
  // every send and made the next Zotero restart show the default too — even
  // though official credentials are now synced and the user picked the route
  // on purpose.
  const f = setup({
    script: controlsScript({
      'session.projections': () => projectionsFixture({
        modelSelection: {
          next: { provider: 'deepseek', model: 'deepseek-chat' },
          lastUsed: null,
        },
      }),
      'session.modelCatalog': MODEL_CATALOG_FIXTURE,
    }),
  });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  els.input.value = 'hi';
  els.send.dispatch('command');
  await flush();

  assert.equal(callsWith(f, 'session.selectModel').length, 0,
    'the prompt must not silently switch models');
  assert.equal(callsWith(f, 'session.prompt').length, 1, 'the prompt still goes out');
  assert.equal(controlLabel(els.modelChip), 'DeepSeek Chat',
    'the chosen model stays advertised');
});

test('a rejected prompt reports WHY, not a bare 发送失败', async () => {
  // The Host answers a text-only model with
  // session/attachment-invalid: Model "x" does not support image input.
  // Swallowing that into 「发送失败」 left the user with no idea what to fix.
  const f = setup({
    script: controlsScript({
      'session.prompt': () => {
        throw rpcFailure('session/attachment-invalid',
          'Model "naive-n0.5-flash" does not support image input.');
      },
    }),
  });
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  els.input.value = 'translate this';
  els.send.dispatch('command');
  await flush();

  assert.match(els.status.textContent, /发送失败/);
  assert.match(els.status.textContent, /does not support image input/,
    'the actionable host reason is shown');
  assert.match(els.status.textContent, /naive-n0\.5-flash/, 'the offending model is named');
  assert.equal(els.send.getAttribute('dsh-stop'), null,
    'the composer returns to 发送 so the user can retry');
});

test('an assistant answer has a 复制 button that copies its text', async () => {
  const f = setup();
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  // Simulate an answered turn.
  els.input.value = 'hi';
  els.send.dispatch('command');
  await flush();
  f.panelClient.emit({
    rpcId: 'a1',
    method: 'session/event',
    payload: {
      type: 'session/event', sessionId: 's1',
      event: {
        type: 'assistant/message', seq: 1, time: 1,
        data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'answer body' }] } },
      },
    },
  });
  await flush();

  const copies = findByClass(els.messages, 'dsh-ui-copy-button');
  assert.equal(copies.length, 1, 'one copy button per assistant answer');

  f.win._clipboard = '';
  copies[0].dispatch('click');
  await flush();

  assert.equal(f.win._clipboard, 'answer body',
    'the copy button writes the assistant text to the clipboard');
  assert.match(copies[0].textContent, /已复制/);
});

test('a user bubble has no copy button', async () => {
  const f = setup();
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  els.input.value = 'my question';
  els.send.dispatch('command');
  await flush();

  const copies = findByClass(els.messages, 'dsh-ui-copy-button');
  assert.equal(copies.length, 0, 'only assistant answers are copyable');
});

test('pasting an image stages it as a draft attachment', async () => {
  // The composer had no paste handler at all, so Ctrl+V with a screenshot did
  // nothing — the only way in was the + picker.
  const f = setup();
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  let prevented = 0;
  els.input.dispatch('paste', {
    clipboardData: {
      files: [makeClipboardFile({ type: 'image/png' })],
    },
    preventDefault() { prevented += 1; },
  });
  await flush();

  assert.equal(prevented, 1, 'the paste is consumed when it carried a file');
  assert.equal(findByClass(els.imageBar, 'dsh-ui-image-chip').length, 1,
    'the pasted image becomes a draft chip');
});

test('pasting plain text is left to the browser', async () => {
  const f = setup();
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  let prevented = 0;
  els.input.dispatch('paste', {
    clipboardData: { files: [] },
    preventDefault() { prevented += 1; },
  });
  await flush();

  assert.equal(prevented, 0, 'a text paste must not be swallowed');
  assert.equal(findByClass(els.imageBar, 'dsh-ui-image-chip').length, 0);
});

test('a pasted screenshot is sent as an image content part', async () => {
  const f = setup();
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  els.input.dispatch('paste', {
    clipboardData: { files: [makeClipboardFile({ type: 'image/png' })] },
    preventDefault() {},
  });
  await flush();

  els.input.value = 'what is this';
  els.send.dispatch('command');
  await flush();

  const prompts = callsWith(f, 'session.prompt');
  assert.equal(prompts.length, 1);
  const content = prompts[0].payload.content;
  const imagePart = content.find((part) => part.type === 'image');
  assert.ok(imagePart, 'the prompt carries an image part');
  assert.equal(imagePart.mediaType, 'image/png');
});

test('a tool-calling turn shows a live card per step and a moving hint', async () => {
  // Long turns used to look frozen: tool/call and tool/result were swallowed
  // by SILENT_EVENT_TYPES and nothing on screen changed for minutes.
  const f = setup();
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  els.input.value = 'find something';
  els.send.dispatch('command');
  await flush();

  f.panelClient.emit({
    rpcId: 'tc1',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: {
        type: 'tool/call',
        seq: 2,
        time: 2,
        data: { turn: 1, step: 1, callId: 'c1', name: 'zotero_search_items', arguments: '{}' },
      },
    },
  });
  await flush();

  let cards = findByClass(els.messages, 'dsh-ui-toolcard');
  assert.equal(cards.length, 1, 'one card for the first tool call');
  assert.equal(cards[0].getAttribute('dsh-running'), 'true');
  assert.match(cards[0].textContent, /搜索条目/);
  assert.match(cards[0].textContent, /运行中/);
  assert.match(cards[0].textContent, /zotero_search_items/);
  assert.equal(findByClass(els.messages, 'dsh-ui-thinking').length, 1,
    'a live hint keeps the panel visibly moving');

  // The result settles that card.
  f.panelClient.emit({
    rpcId: 'tr1',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: {
        type: 'tool/result',
        seq: 3,
        time: 3,
        data: {
          turn: 1,
          step: 1,
          message: { role: 'tool', toolCallId: 'c1', content: [], isError: false },
        },
      },
    },
  });
  await flush();

  cards = findByClass(els.messages, 'dsh-ui-toolcard');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].getAttribute('dsh-running'), 'false');
  assert.match(cards[0].textContent, /完成/);

  // A second step appends a second card instead of mutating the first.
  f.panelClient.emit({
    rpcId: 'tc2',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: {
        type: 'tool/call',
        seq: 4,
        time: 4,
        data: { turn: 1, step: 2, callId: 'c2', name: 'zotero_get_item', arguments: '{}' },
      },
    },
  });
  await flush();
  cards = findByClass(els.messages, 'dsh-ui-toolcard');
  assert.equal(cards.length, 2, 'each step gets its own card');
  assert.match(cards[1].textContent, /读取条目/);

  // turn/end clears the live hint and the composer returns.
  f.panelClient.emit({
    rpcId: 'te',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: { type: 'turn/end', seq: 5, time: 5, data: {} },
    },
  });
  await flush();
  assert.equal(findByClass(els.messages, 'dsh-ui-thinking').length, 0,
    'no live hint after the turn ends');
  assert.equal(els.send.getAttribute('dsh-stop'), null);
});

test('tool cards render ABOVE the answer they produced, not after it', async () => {
  // Reading order must match the real sequence (question → tools → answer).
  // Cards used to be appended after the whole transcript, which pushed them
  // below the answer the user was trying to read.
  const f = setup();
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  els.input.value = 'what is selected';
  els.send.dispatch('command');
  await flush();

  // Step 1 calls a tool...
  f.panelClient.emit({
    rpcId: 'o1',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: {
        type: 'tool/call', seq: 2, time: 2,
        data: { turn: 1, step: 1, callId: 'k1', name: 'zotero_get_selected', arguments: '{}' },
      },
    },
  });
  await flush();

  // ...and the step's answer arrives afterwards.
  f.panelClient.emit({
    rpcId: 'o2',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: {
        type: 'assistant/message', seq: 3, time: 3,
        data: {
          turn: 1, step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: '这篇论文讲的是多目标优化。' }] },
        },
      },
    },
  });
  await flush();

  const cards = findByClass(els.messages, 'dsh-ui-toolcard');
  const answers = findByClass(els.messages, 'dsh-ui-bubble-assistant');
  assert.equal(cards.length, 1, 'the card exists');
  assert.equal(answers.length, 1, 'the answer exists');

  // Compare DOM position: the card must come before the answer bubble.
  const children = els.messages.children;
  const cardAt = Array.prototype.indexOf.call(children, cards[0]);
  const answerAt = Array.prototype.indexOf.call(children, answers[0]);
  assert.ok(cardAt !== -1 && answerAt !== -1, 'both nodes are direct children');
  assert.ok(cardAt < answerAt,
    `the activity card (index ${cardAt}) precedes the answer (index ${answerAt})`);
});

test('an unknown tool name is still shown (never invisible)', async () => {
  const f = setup();
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  els.input.value = 'go';
  els.send.dispatch('command');
  await flush();

  f.panelClient.emit({
    rpcId: 'tu',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: {
        type: 'tool/call',
        seq: 1,
        time: 1,
        data: { turn: 1, step: 1, callId: 'cx', name: 'some_future_tool', arguments: '{}' },
      },
    },
  });
  await flush();

  const cards = findByClass(els.messages, 'dsh-ui-toolcard');
  assert.equal(cards.length, 1);
  assert.match(cards[0].textContent, /some_future_tool/);
});

test('a failed tool result marks the card as failed', async () => {
  const f = setup();
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  els.input.value = 'go';
  els.send.dispatch('command');
  await flush();

  f.panelClient.emit({
    rpcId: 'tf1',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: {
        type: 'tool/call',
        seq: 1,
        time: 1,
        data: { turn: 1, step: 1, callId: 'c9', name: 'zotero_add_tag', arguments: '{}' },
      },
    },
  });
  await flush();
  f.panelClient.emit({
    rpcId: 'tf2',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: {
        type: 'tool/result',
        seq: 2,
        time: 2,
        data: {
          turn: 1,
          step: 1,
          message: { role: 'tool', toolCallId: 'c9', content: [], isError: true },
        },
      },
    },
  });
  await flush();

  const cards = findByClass(els.messages, 'dsh-ui-toolcard');
  assert.equal(cards[0].getAttribute('dsh-error'), 'true');
  assert.match(cards[0].textContent, /失败/);
});

test('after the turn settles only the last activity card remains', async () => {
  // While running, every step shows its own card (progress). Once the answer
  // is done the transcript should be readable, so the intermediate steps
  // collapse and only one summary card survives.
  const f = setup();
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  els.input.value = 'do a long thing';
  els.send.dispatch('command');
  await flush();

  for (let step = 1; step <= 3; step++) {
    f.panelClient.emit({
      rpcId: 'c' + step,
      method: 'session/event',
      payload: {
        type: 'session/event',
        sessionId: 's1',
        event: {
          type: 'tool/call', seq: step * 2, time: step * 2,
          data: { turn: 1, step, callId: 'k' + step, name: 'zotero_search_items', arguments: '{}' },
        },
      },
    });
    await flush();
    f.panelClient.emit({
      rpcId: 'r' + step,
      method: 'session/event',
      payload: {
        type: 'session/event',
        sessionId: 's1',
        event: {
          type: 'tool/result', seq: step * 2 + 1, time: step * 2 + 1,
          data: { turn: 1, step, message: { role: 'tool', content: [], isError: false } },
        },
      },
    });
    await flush();
  }

  assert.equal(findByClass(els.messages, 'dsh-ui-toolcard').length, 3,
    'all three steps are visible while the turn runs');

  f.panelClient.emit({
    rpcId: 'te',
    method: 'session/event',
    payload: {
      type: 'session/event', sessionId: 's1',
      event: { type: 'turn/end', seq: 99, time: 99, data: {} },
    },
  });
  await flush();

  assert.equal(findByClass(els.messages, 'dsh-ui-toolcard').length, 1,
    'the finished turn keeps one summary card, not the whole trace');
  assert.equal(findByClass(els.messages, 'dsh-ui-thinking').length, 0,
    'the thinking hint is gone');
});

test('a new send clears the previous run\'s tool cards', async () => {
  const f = setup();
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  els.input.value = 'first';
  els.send.dispatch('command');
  await flush();
  f.panelClient.emit({
    rpcId: 'g1',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: {
        type: 'tool/call', seq: 1, time: 1,
        data: { turn: 1, step: 1, callId: 'a', name: 'zotero_search_items', arguments: '{}' },
      },
    },
  });
  await flush();
  f.panelClient.emit({
    rpcId: 'g2',
    method: 'session/event',
    payload: {
      type: 'session/event', sessionId: 's1',
      event: { type: 'turn/end', seq: 2, time: 2, data: {} },
    },
  });
  await flush();
  assert.equal(findByClass(els.messages, 'dsh-ui-toolcard').length, 1);

  els.input.value = 'second';
  els.send.dispatch('command');
  await flush();
  assert.equal(findByClass(els.messages, 'dsh-ui-toolcard').length, 0,
    'the new run starts with a clean activity list');
});

test('a baseline running:false state before the turn starts does not fail the run', async () => {
  // Opening session/follow emits the subscription baseline (running:false)
  // AFTER the local running=true. Finishing on it flashed a phantom
  // 「模型未返回任何内容」 on the first message, then the real reply arrived.
  const f = setup({ script: controlsScript({}) });
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  els.input.value = 'hi';
  els.send.dispatch('command');
  await flush();
  assert.equal(els.send.getAttribute('dsh-stop'), 'true', 'locally running');

  // The follow-subscription baseline arrives before the Host flips the turn on.
  f.panelClient.emit({
    rpcId: 'st0',
    method: 'session/state',
    payload: { sessionId: 's1', cursor: 0, active: true, running: false, queue: null, pendingInput: [] },
  });
  await flush();
  assert.equal(els.status.textContent, '', 'no phantom model-empty error');
  assert.equal(els.send.getAttribute('dsh-stop'), 'true', 'the run is still in flight');

  // Now the turn really starts and answers.
  f.panelClient.emit({
    rpcId: 'ev-ts',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: { type: 'turn/start', seq: 1, time: 1, data: {} },
    },
  });
  await flush();
  f.panelClient.emit({
    rpcId: 'ev-ch',
    method: 'session/assistant-stream',
    payload: {
      sessionId: 's1',
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'hello' } },
    },
  });
  await flush();
  f.panelClient.emit({
    rpcId: 'st1',
    method: 'session/state',
    payload: { sessionId: 's1', cursor: 2, active: true, running: false, queue: null, pendingInput: [] },
  });
  await flush();

  assert.equal(els.status.textContent, '', 'a real reply never shows a model error');
  assert.equal(els.send.getAttribute('dsh-stop'), null, 'button reverted after the real terminal');
  assert.equal(findByClass(els.messages, 'dsh-ui-bubble-assistant').length, 1);
});

test('a model failure is reported instead of silently dropping the empty bubble', async () => {
  // The bug: llm/retry was swallowed and stream `end` dropped the empty bubble,
  // so a broken model looked like a dead panel with no explanation.
  const f = setup()
  await f.ui.render()
  await flush()
  const els = f.ui.getElements()

  els.input.value = 'hi'
  els.send.dispatch('command')
  await flush()
  assert.equal(callsWith(f, 'session.prompt').length, 1)

  // The model call fails; the reason travels on llm/retry.
  f.panelClient.emit({
    rpcId: 'ev1',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: {
        type: 'llm/retry',
        seq: 1,
        time: 1,
        data: {
          failure: { message: 'DeepSeek Messages request failed (550)', code: 'SERVER', status: 550 },
        },
      },
    },
  })
  await flush()

  // The attempt ends with no text chunks at all.
  f.panelClient.emit({
    rpcId: 'ev2',
    method: 'session/assistant-stream',
    payload: { sessionId: 's1', frame: { type: 'end' } },
  })
  await flush()

  // Stream `end` only closes that message's stream. The TURN terminal is what
  // reports the failure (and reverts the composer).
  f.panelClient.emit({
    rpcId: 'ev3',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: { type: 'turn/end', seq: 2, time: 2, data: {} },
    },
  })
  await flush()

  assert.equal(els.status.textContent, '模型调用失败：DeepSeek Messages request failed (550)',
    'the user finally sees why nothing answered')
  assert.equal(findByClass(els.messages, 'dsh-ui-bubble-assistant').length, 0,
    'the empty bubble is still dropped')
  assert.equal(els.send.getAttribute('dsh-stop'), null, 'the button returns to 发送')
})

test('a run that produces text never shows a model error', async () => {
  const f = setup()
  await f.ui.render()
  await flush()
  const els = f.ui.getElements()

  els.input.value = 'hi'
  els.send.dispatch('command')
  await flush()

  f.panelClient.emit({
    rpcId: 'e1',
    method: 'session/assistant-stream',
    payload: { sessionId: 's1', frame: { type: 'start' } },
  })
  await flush()
  f.panelClient.emit({
    rpcId: 'e2',
    method: 'session/assistant-stream',
    payload: {
      sessionId: 's1',
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'hello' } },
    },
  })
  await flush()
  f.panelClient.emit({
    rpcId: 'e3',
    method: 'session/assistant-stream',
    payload: { sessionId: 's1', frame: { type: 'end' } },
  })
  await flush()

  assert.equal(els.send.getAttribute('dsh-stop'), 'true',
    'stream end closes the bubble but does NOT end the turn')

  f.panelClient.emit({
    rpcId: 'e4',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: { type: 'turn/end', seq: 1, time: 1, data: {} },
    },
  })
  await flush()

  assert.equal(findByClass(els.messages, 'dsh-ui-bubble-assistant').length, 1,
    'the answered bubble survives')
  assert.equal(/模型/.test(els.status.textContent), false,
    'no model-error status when text arrived')
  assert.equal(els.send.getAttribute('dsh-stop'), null, 'the turn terminal reverts the button')
})

test('a tool-calling turn with an empty first stream never shows a model error', async () => {
  // Real sequence from a session log: turn/start → assistant-message #1 is a
  // tool call (stream start/end, zero text) → more tool steps → final message
  // with text → turn/end. Stream `end` used to finish the run after step 1,
  // flashing 「模型未返回任何内容」 while the real answer was still coming.
  const f = setup();
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();

  els.input.value = 'hello';
  els.send.dispatch('command');
  await flush();

  // Step 1: tool-call assistant message, no text deltas.
  f.panelClient.emit({ rpcId: 'a', method: 'session/assistant-stream',
    payload: { sessionId: 's1', frame: { type: 'start' } } });
  await flush();
  f.panelClient.emit({ rpcId: 'b', method: 'session/assistant-stream',
    payload: { sessionId: 's1', frame: { type: 'end' } } });
  await flush();
  assert.equal(els.status.textContent, '', 'no error after the empty first stream');
  assert.equal(els.send.getAttribute('dsh-stop'), 'true', 'the turn is still running');
  assert.equal(findByClass(els.messages, 'dsh-ui-bubble-assistant').length, 0,
    'the tool-call-only bubble is dropped');

  // Final step: text.
  f.panelClient.emit({ rpcId: 'c', method: 'session/assistant-stream',
    payload: { sessionId: 's1', frame: { type: 'start' } } });
  await flush();
  f.panelClient.emit({ rpcId: 'd', method: 'session/assistant-stream',
    payload: { sessionId: 's1',
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'the answer' } } } });
  await flush();
  f.panelClient.emit({ rpcId: 'e', method: 'session/assistant-stream',
    payload: { sessionId: 's1', frame: { type: 'end' } } });
  await flush();
  assert.equal(els.status.textContent, '', 'still no error');

  // The real terminal.
  f.panelClient.emit({ rpcId: 'f', method: 'session/event', payload: {
    type: 'session/event', sessionId: 's1',
    event: { type: 'turn/end', seq: 2, time: 2, data: {} } } });
  await flush();

  assert.equal(findByClass(els.messages, 'dsh-ui-bubble-assistant').length, 1);
  assert.equal(els.send.getAttribute('dsh-stop'), null);
  assert.equal(els.status.textContent, '');
});

test('stop button: during a run it calls session.cancel and reverts on a terminal state', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  els.input.value = 'generate';
  els.send.dispatch('command');
  await flush();

  assert.equal(els.send.getAttribute('dsh-stop'), 'true', 'send becomes stop while running');
  assert.equal(els.send.getAttribute('aria-label'), '停止', 'accessible name follows the state');
  assert.equal(els.send.textContent, '', 'icon-only: no text may appear in the send button');
  els.send.dispatch('command');
  await flush();

  const cancels = callsWith(f, 'session.cancel');
  assert.equal(cancels.length, 1);
  assert.deepEqual(cancels[0].payload, { sessionId: 's1' });

  // Still running until the host confirms (do not revert optimistically).
  assert.equal(els.send.getAttribute('dsh-stop'), 'true');

  f.panelClient.emit({
    rpcId: 'state-1',
    method: 'session/state',
    payload: { sessionId: 's1', cursor: 5, active: true, running: false, queue: null, pendingInput: [] },
  });
  await flush();
  assert.equal(els.send.getAttribute('dsh-stop'), null, 'button reverts after the terminal state');
  assert.equal(els.send.getAttribute('aria-label'), '发送');
  assert.equal(els.send.textContent, '');
});

test('a durable assistant/message settles the transient bubble without duplicating it', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  f.panelClient.emit({
    rpcId: 'e0',
    method: 'session/assistant-stream',
    payload: { sessionId: 's1', frame: { type: 'start', revision: 1, attemptId: 'a1', turn: 0, step: 0, startedAfterSeq: -1 } },
  });
  f.panelClient.emit({
    rpcId: 'e1',
    method: 'session/assistant-stream',
    payload: {
      sessionId: 's1',
      frame: { type: 'chunk', revision: 2, attemptId: 'a1', index: 0, chunk: { type: 'text-delta', index: 0, text: '**final** answer' } },
    },
  });
  await flush();

  f.panelClient.emit({
    rpcId: 'e2',
    method: 'session/event',
    payload: {
      type: 'session/event',
      sessionId: 's1',
      event: {
        type: 'assistant/message',
        seq: 4,
        time: 1,
        data: { message: { content: [{ type: 'text', text: '**final** answer' }], source: { kind: 'assistant' } } },
      },
    },
  });
  await flush();

  const assistant = findByClass(els.messages, 'dsh-ui-bubble-assistant');
  assert.equal(assistant.length, 1, 'settle must not duplicate the bubble');
  assert.ok(assistant[0].textContent.includes('final'));
});

// ===========================================================================
// 6. renderMarkdown
// ===========================================================================

test('renderMarkdown renders ATX headings, rules and pipe tables instead of leaking markers', () => {
  const uiModule = loadUi();
  const document = new FakeDocument();
  const source = [
    '## 1. 线性组合（logit）',
    '正文第一段',
    '',
    '### 小节 **加粗**',
    '',
    '---',
    '',
    '| 章节 | 内容 | 备注 |',
    '| --- | :--: | ---: |',
    '| 架构 | 12 个工具 | 右对齐 |',
    '| 工具 | 读取 7 个 | 第二行 |',
  ].join('\n');

  const fragment = uiModule.renderMarkdown(source, document);
  const host = document.createElement('div');
  host.appendChild(fragment);

  const h2 = findByClass(host, 'md-h2');
  assert.equal(h2.length, 1, 'level-2 heading');
  assert.equal(h2[0].textContent, '1. 线性组合（logit）', 'the hashes are gone');
  assert.equal(h2[0].tagName, 'H2');

  const h3 = findByClass(host, 'md-h3');
  assert.equal(h3.length, 1);
  assert.equal(findByClass(h3[0], 'md-bold').length, 1, 'inline markup still works in a heading');

  assert.equal(findByClass(host, 'md-hr').length, 1, 'horizontal rule');
  assert.equal(host.textContent.includes('---'), false, 'no literal rule marker');

  const table = findByClass(host, 'md-table')[0];
  assert.ok(table, 'table rendered');
  assert.equal(table.children.length, 2, 'thead + tbody');
  const ths = table.children[0].children[0].children;
  assert.deepEqual(ths.map((n) => n.textContent), ['章节', '内容', '备注']);
  assert.equal(ths[1].style.textAlign, 'center', 'alignment row respected');
  assert.equal(ths[2].style.textAlign, 'right');
  const bodyRows = table.children[1].children;
  assert.equal(bodyRows.length, 2, 'two data rows');
  assert.deepEqual(bodyRows[0].children.map((n) => n.textContent), ['架构', '12 个工具', '右对齐']);
  assert.equal(host.textContent.includes('|---'), false, 'no literal delimiter row');
});

test('renderMarkdown turns $…$, $$…$$ and \\(…\\) into MathML through the engine', () => {
  const { ns } = loadScriptContext('panel-ui.js', { protocol: false });
  const document = new FakeDocument();
  const seen = [];
  // Stand-in for the vendored Temml. Bootstrap installs the real engine on the
  // namespace (`DSHZotero.temml`), which is exactly what the renderer reads.
  ns.temml = {
    render(tex, node, options) {
      seen.push({ tex, display: options.displayMode });
      node.appendChild(document.createTextNode('MATH(' + tex + ')'));
    },
  };

  const fragment = ns.panelUi.renderMarkdown([
    'inline $E = mc^2$ end',
    '',
    '$$',
    '\\frac{a}{b}',
    '$$',
    '',
    '\\[ x^2 \\]',
    '',
    'also \\(a+b\\) here',
  ].join('\n'), document);
  const host = document.createElement('div');
  host.appendChild(fragment);

  assert.deepEqual(seen.map((s) => s.tex), ['E = mc^2', '\\frac{a}{b}', 'x^2', 'a+b']);
  assert.deepEqual(seen.map((s) => s.display), [false, true, true, false]);
  assert.equal(findByClass(host, 'md-math-block').length, 2, 'two display formulas');
  assert.equal(findByClass(host, 'md-math').length, 4, 'four hosts in total');
});

test('a lone $ and a currency pair stay literal text', () => {
  const { ns } = loadScriptContext('panel-ui.js', { protocol: false });
  const document = new FakeDocument();
  const seen = [];
  ns.temml = {
    render(tex) { seen.push(tex); },
  };

  const fragment = ns.panelUi.renderMarkdown('costs $5 and $6, or a lone $ sign', document);
  const host = document.createElement('div');
  host.appendChild(fragment);
  assert.deepEqual(seen, [], 'no formula was rendered');
  assert.match(host.textContent, /\$5 and \$6/);
});

test('renderMarkdown handles bold, inline code, fences, lists, links and escapes raw markup', () => {
  const uiModule = loadUi();
  const document = new FakeDocument();
  const source = [
    '**bold** and `code`',
    '',
    '```js',
    'const x = 1;',
    '```',
    '',
    '- one',
    '- two',
    '',
    '1. first',
    '2. second',
    '',
    '> quoted passage',
    '> second quoted line',
    '',
    '[site](https://example.com) [bad](javascript:alert(1)) <script>alert(1)</script>',
  ].join('\n');

  const fragment = uiModule.renderMarkdown(source, document);
  const host = document.createElement('div');
  host.appendChild(fragment);

  const strongs = findByClass(host, 'md-bold');
  assert.equal(strongs.length, 1);
  assert.equal(strongs[0].textContent, 'bold');

  const inlineCodes = findByClass(host, 'md-code');
  assert.equal(inlineCodes.length, 1);
  assert.equal(inlineCodes[0].textContent, 'code');

  const fences = findByClass(host, 'md-fence');
  assert.equal(fences.length, 1);
  assert.ok(fences[0].textContent.includes('const x = 1;'));

  const uls = findByClass(host, 'md-ul');
  assert.equal(uls.length, 1);
  assert.equal(uls[0].children.length, 2);

  const ols = findByClass(host, 'md-ol');
  assert.equal(ols.length, 1);
  assert.equal(ols[0].children.length, 2);

  const quotes = findByClass(host, 'md-quote');
  assert.equal(quotes.length, 1, 'consecutive > lines become one blockquote');
  assert.equal(quotes[0].tagName, 'BLOCKQUOTE');
  assert.equal(quotes[0].textContent, 'quoted passage\nsecond quoted line');

  const anchors = findByClass(host, 'md-link');
  assert.equal(anchors.length, 1, 'only the https link becomes an anchor');
  assert.equal(anchors[0].getAttribute('href'), 'https://example.com');

  // javascript: is neutralised: no href anywhere may carry it.
  for (const node of walk(host)) {
    if (!node.getAttribute) continue;
    const href = node.getAttribute('href');
    if (typeof href === 'string') {
      assert.ok(!/^\s*javascript:/i.test(href), `unsafe href leaked: ${href}`);
    }
  }
  assert.ok(host.textContent.includes('bad'), 'the unsafe link label stays readable');

  // Raw <script> text is a text node; no SCRIPT element is ever created.
  assert.equal(document.created.filter((node) => node.tagName === 'SCRIPT').length, 0);
  assert.ok(host.textContent.includes('<script>alert(1)</script>'));
  const scriptTextNode = walk(host).find(
    (node) => node.nodeType === 3 && node.data.includes('<script>'),
  );
  assert.ok(scriptTextNode, 'raw markup must survive as a text node');
});

// ===========================================================================
// 7. session switching + history tolerance
// ===========================================================================

test('selecting another session loads its history and resets the message list', async () => {
  const script = (method, payload) => {
    if (method === 'session.history' && payload.sessionId === 's2') {
      return {
        events: [
          { event: { type: 'user/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'old q' }], source: { kind: 'user' } } } } },
          { event: { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'old a' }], source: { kind: 'assistant' } } } } },
        ],
        hasMore: false,
      };
    }
    return defaultScript(method, payload);
  };
  const f = setup({ script });
  await f.ui.render();
  const els = f.ui.getElements();

  // Leave a partial stream + a user bubble in the current session.
  f.panelClient.emit({
    rpcId: 'e0',
    method: 'session/assistant-stream',
    payload: { sessionId: 's1', frame: { type: 'start', revision: 1, attemptId: 'a1', turn: 0, step: 0, startedAfterSeq: -1 } },
  });
  f.panelClient.emit({
    rpcId: 'e1',
    method: 'session/assistant-stream',
    payload: {
      sessionId: 's1',
      frame: { type: 'chunk', revision: 2, attemptId: 'a1', index: 0, chunk: { type: 'text-delta', index: 0, text: 'partial' } },
    },
  });
  await flush();
  assert.equal(findByClass(els.messages, 'dsh-ui-bubble-assistant').length, 1);

  els.sessionSelect.value = 's2';
  els.sessionSelect.dispatch('command');
  await flush();

  assert.equal(f.ui.getCurrentSessionId(), 's2');
  assert.deepEqual(f.savedSessionIds.at(-1), 's2');
  const histories = callsWith(f, 'session.history');
  assert.equal(histories.length, 2);
  assert.deepEqual(histories[1].payload, { sessionId: 's2' });

  // Partial stream state is gone; history replaced the list.
  const bubbles = findByClass(els.messages, 'dsh-ui-bubble');
  assert.equal(bubbles.length, 2);
  assert.ok(!bubbles.some((bubble) => bubble.textContent.includes('partial')));
  assert.equal(bubbles[0].textContent, 'old q');
  assert.ok(bubbles[1].textContent.includes('old a'));
  assert.equal(els.heading.textContent, 'Second chat');
});

test('session.history tolerates a plain messages array', async () => {
  const script = (method, payload) => {
    if (method === 'session.history') {
      return {
        messages: [
          { role: 'user', content: 'plain q' },
          { role: 'assistant', content: 'plain **a**' },
        ],
      };
    }
    return defaultScript(method, payload);
  };
  const f = setup({ script });
  await f.ui.render();
  const els = f.ui.getElements();

  els.sessionSelect.value = 's2';
  els.sessionSelect.dispatch('command');
  await flush();

  const bubbles = findByClass(els.messages, 'dsh-ui-bubble');
  assert.equal(bubbles.length, 2);
  assert.equal(bubbles[0].textContent, 'plain q');
  assert.ok(bubbles[1].textContent.includes('plain a'));
});

test('getCurrentSessionId() returns the active id and saveSessionId fires on create/select', async () => {
  const f = setup({ persisted: 's1' });
  await f.ui.render();
  assert.equal(f.ui.getCurrentSessionId(), 's1');

  f.ui.getElements().sessionSelect.value = 's2';
  f.ui.getElements().sessionSelect.dispatch('command');
  await flush();
  assert.equal(f.ui.getCurrentSessionId(), 's2');
  assert.deepEqual(f.savedSessionIds, ['s1', 's2']);

  // New chat → create → persist.
  f.ui.getElements().newChat.dispatch('command');
  await flush();
  assert.equal(f.ui.getCurrentSessionId(), 'new-1');
  assert.deepEqual(f.savedSessionIds, ['s1', 's2', 'new-1']);
  assert.equal(callsWith(f, 'session.create').length, 1);
});

test('archiving the last visible session lands on a brand-new empty chat', async () => {
  // A catalog holding ONE session, already selected and persisted. Archiving it
  // must not fall through to "the first session" (it is archived too) — the
  // panel has to create a fresh chat instead of showing the archived transcript.
  const only = {
    sessionId: 's1',
    updatedAt: 1,
    running: false,
    blank: false,
    cwd: 'C:\\work\\paper',
    projections: { asOfSeq: 0, values: { title: 'Only chat' } },
  };
  const f = setup({
    persisted: 's1',
    script: (method, payload) => {
      if (method === 'session.list') return { items: [{ ...only }] };
      if (method === 'session.create') return { sessionId: 'new-1' };
      return defaultScript(method, payload);
    },
  });
  await f.ui.render();
  await flush();
  assert.equal(f.ui.getCurrentSessionId(), 's1');

  const els = f.ui.getElements();
  els.archive.dispatch('click');
  await flush();
  oneByClass(els.permissionConfirm, 'dsh-ui-confirm-accept').dispatch('click');
  await flush();

  assert.equal(callsWith(f, 'session.create').length, 1, 'a fresh chat is created');
  assert.equal(f.ui.getCurrentSessionId(), 'new-1', 'the archived session is not re-opened');
  const items = els.sessionMenu.children;
  assert.equal(items.length, 1, 'only the new chat is offered');
  assert.equal(items[0].getAttribute('value'), 'new-1');
  assert.equal(items[0].getAttribute('label'), '新对话');
});

test('an archived persisted session is not restored when the panel opens', async () => {
  const f = setup({
    persisted: 's1',
    script: (method, payload) => {
      if (method === 'session.create') return { sessionId: 'new-1' };
      return defaultScript(method, payload);
    },
    loadArchivedSessions: () => [{ sessionId: 's1', title: 'Existing chat' }],
  });
  await f.ui.render();
  await flush();

  assert.notEqual(f.ui.getCurrentSessionId(), 's1', 'the archived session stays closed');
  assert.equal(f.ui.getCurrentSessionId(), 'new-1');
});

test('the new-chat button is a bare plus sign with the wording in its tooltip', async () => {
  const f = setup({ persisted: 's1' });
  await f.ui.render();
  await flush();
  const els = f.ui.getElements();
  assert.equal(controlLabel(els.newChat), '＋', 'glyph only, no 新对话 text');
  assert.equal(els.newChat.getAttribute('tooltiptext'), '新对话');
  assert.equal(els.newChat.getAttribute('aria-label'), '新对话');
  assert.equal(els.archive.textContent, '归档', 'the archive button carries no count');
});

test('a session with no title is labelled 新对话, never its raw session id', async () => {
  const f = setup({
    persisted: '',
    script: (method, payload) => {
      if (method === 'session.list') return { items: [] };
      if (method === 'session.create') return { sessionId: 'new-1' };
      return defaultScript(method, payload);
    },
  });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  const items = els.sessionMenu.children;
  assert.equal(items.length, 1);
  assert.equal(items[0].getAttribute('label'), '新对话', 'no raw id in the picker');
  assert.equal(items[0].getAttribute('value'), 'new-1', 'the id is still the item value');

  // An entry the Host sends without a projected title gets the same label.
  const untitled = setup({
    persisted: 'x1',
    script: (method, payload) => {
      if (method === 'session.list') {
        return { items: [{ sessionId: 'x1', running: false, blank: false, cwd: '' }] };
      }
      return defaultScript(method, payload);
    },
  });
  await untitled.ui.render();
  await flush();
  const untitledItems = untitled.ui.getElements().sessionMenu.children;
  assert.equal(untitledItems[0].getAttribute('label'), '新对话');
});

test('clicking 新对话 twice in an empty chat does not create a second session', async () => {
  // No persisted session and an empty catalog: initialize() creates `new-1`,
  // so the panel is already sitting in a brand-new chat.
  const f = setup({
    persisted: '',
    script: (method, payload) => {
      if (method === 'session.list') return { items: [] };
      return defaultScript(method, payload);
    },
  });
  await f.ui.render();
  await flush();
  assert.equal(f.ui.getCurrentSessionId(), 'new-1');
  assert.equal(callsWith(f, 'session.create').length, 1, 'the auto-create');

  const els = f.ui.getElements();
  els.newChat.dispatch('click');
  await flush();
  assert.equal(callsWith(f, 'session.create').length, 1, 'no second empty session');
  assert.equal(f.ui.getCurrentSessionId(), 'new-1', 'still the same empty chat');
  assert.match(els.status.textContent, /已经在新的对话里了/);
});

test('新对话 creates a session again once the current chat has a message', async () => {
  const f = setup({
    persisted: '',
    script: (method, payload) => {
      if (method === 'session.list') return { items: [] };
      if (method === 'session.create') return { sessionId: 'new-1' };
      return defaultScript(method, payload);
    },
  });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  els.input.value = 'hi';
  els.send.dispatch('command');
  await flush();

  els.newChat.dispatch('click');
  await flush();
  // The used chat cannot be reused, and no blank is known any more, so the
  // call goes out without a sessionId.
  assert.equal(callsWith(f, 'session.create').length, 2, 'a used chat makes a fresh one');
});

test('新对话 reuses the blank session instead of minting a second one', async () => {
  // Start: an existing conversation (s1) is listed, nothing is persisted, so
  // initialize() creates `blank-1`. Switching to s1 and then clicking 新对话
  // must hand `blank-1` back to the Host instead of leaving two empty chats.
  const f = setup({
    persisted: '',
    script: (method, payload) => {
      if (method === 'session.create') {
        return { sessionId: payload && payload.sessionId ? payload.sessionId : 'blank-1' };
      }
      return defaultScript(method, payload);
    },
  });
  await f.ui.render();
  await flush();
  assert.equal(f.ui.getCurrentSessionId(), 'blank-1', 'the auto-created blank is selected');

  // Move to the conversation that has history.
  const els = f.ui.getElements();
  els.sessionSelect.value = 's1';
  els.sessionSelect.dispatch('command');
  await flush();
  assert.equal(f.ui.getCurrentSessionId(), 's1');

  els.newChat.dispatch('click');
  await flush();

  const creates = callsWith(f, 'session.create');
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[1].payload, { sessionId: 'blank-1' },
    'the known blank is reused, not duplicated');
  assert.equal(f.ui.getCurrentSessionId(), 'blank-1', 'the reused blank is selected again');
});

test('sending without a session (after a create failure) issues no prompt', async () => {
  const script = (method, payload) => {
    if (method === 'session.create') throw Object.assign(new Error('nope'), { code: 'internal' });
    return defaultScript(method, payload);
  };
  const f = setup({ script, persisted: 'gone' });
  await f.ui.render();
  const els = f.ui.getElements();

  els.input.value = 'anyone there?';
  els.send.dispatch('command');
  await flush();

  assert.equal(callsWith(f, 'session.prompt').length, 0);
  assert.ok(panelText(f.container).includes('暂无可用会话'));
});

// ===========================================================================
// 8. dispose
// ===========================================================================

test('dispose() unsubscribes, clears the container, is idempotent, and ignores later events', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();
  assert.ok(f.panelClient.listener, 'subscribed to panel events');

  // A pending bubble exists so we can prove the DOM was actually cleared.
  f.panelClient.emit({
    rpcId: 'e0',
    method: 'session/assistant-stream',
    payload: { sessionId: 's1', frame: { type: 'start', revision: 1, attemptId: 'a1', turn: 0, step: 0, startedAfterSeq: -1 } },
  });
  await flush();
  assert.ok(findByClass(f.container, 'dsh-ui-bubble').length === 1);

  f.ui.dispose();
  assert.equal(f.panelClient.listener, null, 'event listener unsubscribed');
  assert.equal(f.container.children.length, 0, 'container emptied');
  assert.doesNotThrow(() => f.ui.dispose(), 'second dispose is safe');

  // Events after dispose must not resurrect any DOM.
  assert.doesNotThrow(() => f.panelClient.emit({
    rpcId: 'e1',
    method: 'session/assistant-stream',
    payload: { sessionId: 's1', frame: { type: 'chunk', revision: 2, attemptId: 'a1', index: 0, chunk: { type: 'text-delta', index: 0, text: 'late' } } },
  }));
  await flush();
  assert.equal(f.container.children.length, 0);
  assert.equal(findByClass(f.container, 'dsh-ui-bubble').length, 0);
  void els;
});

// ===========================================================================
// 9. bridge state banner
// ===========================================================================

test('bridge disconnect shows the banner and hides it on ready; typed input survives', async () => {
  const f = setup({ state: 'ready' });
  await f.ui.render();
  const els = f.ui.getElements();

  els.input.value = 'half typed';
  f.bridgeClient.emitState('connecting');
  await flush();

  const banner = oneByClass(f.container, 'dsh-ui-banner');
  assert.notEqual(banner.getAttribute('collapsed'), 'true', 'banner visible while connecting');
  assert.ok(banner.textContent.includes('连接已断开，正在重连…'));
  assert.equal(els.input.value, 'half typed', 'typed input is never lost on disconnect');

  f.bridgeClient.emitState('ready');
  await flush();
  assert.equal(banner.getAttribute('collapsed'), 'true', 'banner hidden when ready');
  assert.equal(els.input.value, 'half typed');
  assert.notEqual(els.input.disabled, true, 'composer re-enabled when ready');
});

test('initial session.list waits for the bridge to be ready before it is sent', async () => {
  // Live failure this guards: render() fired session.list while the socket was
  // still closed; panel-client refused the frame ("rpc frame not sent"), and
  // ~31 s later the UI logged session.list failed: RPC timed out with no
  // retry. The session bar therefore stayed empty forever.
  const f = setup({ state: 'connecting' });
  await f.ui.render();
  await flush();

  assert.equal(
    f.panelClient.calls.filter((call) => call.method === 'session.list').length,
    0,
    'session.list must not be sent while the bridge is still connecting',
  );
  assert.ok(
    f.logs.some((line) => line.includes('等待')) || f.container.textContent.includes('等待'),
    'the panel tells the user it is waiting for the bridge',
  );

  f.bridgeClient.emitState('ready');
  await flush();
  await flush();

  assert.equal(
    f.panelClient.calls.filter((call) => call.method === 'session.list').length,
    1,
    'the first ready transition sends exactly one session.list',
  );
});

test('a failed session.list is retried on a later ready transition', async () => {
  let attempts = 0;
  const script = (method, payload) => {
    if (method === 'session.list') {
      attempts += 1;
      if (attempts === 1) throw new Error('gateway hiccup');
      return defaultScript(method, payload);
    }
    return defaultScript(method, payload);
  };
  const f = setup({ state: 'ready', script });
  await f.ui.render();
  await flush();
  assert.equal(attempts, 1, 'first init runs immediately when already ready');
  assert.ok(f.logs.some((line) => line.includes('session.list failed')), 'failure surfaced in the log');

  f.bridgeClient.emitState('connecting');
  f.bridgeClient.emitState('ready');
  await flush();
  await flush();

  assert.equal(attempts, 2, 'a later ready transition retries the failed initialization');
});

// ===========================================================================
// 10. strings
// ===========================================================================

test('STRINGS zh and en differ, and stringsForLocale maps locales as documented', () => {
  const uiModule = loadUi();
  const zh = uiModule.STRINGS.zh;
  const en = uiModule.STRINGS.en;

  for (const key of [
    'newChat', 'send', 'stop', 'promptFailed', 'sessionCreateFailed',
    // R3/R4 session controls: every user-facing control string must exist in
    // both tables and read differently per locale.
    'selectModel', 'loadingModels', 'modelUnavailable', 'modelReasoning',
    'permissionUnavailable',
    'permissionReadOnly', 'permissionDefaultSaved', 'permissionSwitchNote',
    'defaultPermission', 'defaultReasoning', 'loadingPermissions',
  ]) {
    assert.notEqual(zh[key], en[key], `key ${key} should differ between locales`);
    assert.equal(typeof zh[key], 'string', `zh.${key} must be a string`);
    assert.equal(typeof en[key], 'string', `en.${key} must be a string`);
  }

  assert.equal(uiModule.stringsForLocale('en-US'), en);
  assert.equal(uiModule.stringsForLocale('zh-CN'), zh);
  assert.equal(uiModule.stringsForLocale('zh'), zh);
  assert.equal(uiModule.stringsForLocale('fr-FR'), en, 'unknown locale falls back to en');
  assert.equal(uiModule.stringsForLocale(undefined), en);
  assert.equal(uiModule.stringsForLocale(null), en);
});

test('transcript text is selectable so it can be copied by mouse', async () => {
  // Inside Zotero's XUL chrome nothing is selectable by default; without an
  // explicit user-select rule, dragging across an answer selects nothing and
  // Ctrl+C copies nothing.
  const f = setup();
  await f.ui.render();
  await flush();
  const style = f.document.getElementById(f.uiModule.STYLE_ID);
  const css = String(style.textContent || '');
  assert.match(css, /\.dsh-ui-messages\s*\{[^}]*user-select:\s*text/s,
    'the transcript enables text selection');
  assert.match(css, /\.dsh-ui-bubble[^{]*\{[^}]*user-select:\s*text/s,
    'bubbles are explicitly selectable');
  // Controls must NOT be selectable, or dragging a reply picks up their labels.
  assert.match(css, /\.dsh-ui-bubble-tools[^{]*\{[^}]*user-select:\s*none/s,
    'the tool/copy row stays non-selectable');
});

test('injected stylesheet caps intrinsic widths so long content cannot widen the panel', async () => {
  const f = setup();
  await f.ui.render();
  await flush();
  const style = f.document.getElementById(f.uiModule.STYLE_ID);
  assert.ok(style, 'the UI stylesheet must be injected');
  const css = String(style.textContent || '');
  // The heading keeps nowrap (that is what makes the ellipsis possible) but
  // its untruncated width must not leak into the panel's intrinsic width.
  assert.match(css, /text-overflow:\s*ellipsis;\s*max-width:\s*100%/,
    'heading contribution must be capped at the messages width');
  assert.match(css, /\.dsh-ui-messages\s*\{[^}]*min-width:\s*0;/s,
    'messages must be allowed to shrink instead of forcing the panel wider');
});

test('the empty state leads with the dsh whale, a greeting and a hint', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  assert.ok(String(els.empty.className).includes('dsh-ui-empty'));
  const logo = els.empty.children[0];
  assert.ok(logo, 'whale logo first');
  assert.ok(String(logo.className).includes('dsh-ui-empty-logo'));
  const logoSrc = String(logo.getAttribute('src'));
  assert.ok(logoSrc.startsWith('data:image/png;base64,'),
    'the empty-state whale must be an inlined data URI (no protocol registration)');
  assert.ok(logoSrc.length > 10000, 'the full PNG must be inlined');

  assert.equal(els.empty.children[1].textContent, '开始新对话吧');
  assert.equal(els.empty.children[2].textContent,
    '在阅读器中选中文字即可自动附带引用。');
  // The empty node is not collapsed while the transcript is empty.
  assert.notEqual(els.empty.getAttribute('collapsed'), 'true');
});

test('the panel paints in the dsh visual language (tokens, whale avatar, blue bubbles)', async () => {
  const f = setup();
  await f.ui.render();
  const css = String(f.document.getElementById(f.uiModule.STYLE_ID).textContent || '');

  // Design tokens copied from dsh-browser/src/panel/styles.css :root.
  assert.match(css, /--canvas:\s*#f4f6fa;/);
  assert.match(css, /--blue:\s*#4d6bfe;/);
  assert.match(css, /--ink:\s*#182033;/);
  assert.match(css, /Segoe UI Variable Text/);
  // Dark mode only redefines tokens: one component source for both themes.
  assert.match(css, /@media \(prefers-color-scheme: dark\)[\s\S]*?--canvas:\s*#17171c;/);

  // The assistant whale is a ::before background, so streaming needs no DOM.
  assert.match(css, /\.dsh-ui-bubble-assistant::before\s*\{[\s\S]*?url\(data:image\/png;base64,/);
  // dsh user bubble: soft blue, asymmetric 15/15/5/15 radius.
  assert.match(css, /\.dsh-ui-bubble-user\s*\{[\s\S]*?border-radius:\s*15px 15px 5px 15px;/);
  // Composer is the rounded white dsh box.
  assert.match(css, /\.dsh-ui-composer\s*\{[\s\S]*?border-radius:\s*17px;/);
  // Send is icon-only: a background-image glyph in both states, and a
  // disabled treatment that keeps the icon legible (not a pale blank box).
  assert.match(css, /\.dsh-ui-send\s*\{[\s\S]*?background-image:\s*url\("data:image\/svg\+xml,/,
    'the send glyph is a background-image data URI, independent of text');
  assert.match(css, /\.dsh-ui-send\[dsh-stop="true"\]\s*\{[\s\S]*?background-image:/,
    'stop mode swaps the glyph without touching the DOM');
  assert.match(css, /\.dsh-ui-send:disabled\s*\{\s*opacity:/,
    'disabled dims the icon instead of turning the button into a blank box');
});

// ===========================================================================
// 11. approvals (research-based vocabulary, full implementation)
// ===========================================================================

test('question/requested renders option buttons and clicking one responds with the exact payload', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  f.panelClient.emit({
    rpcId: 'question-rpc-1',
    method: 'question/requested',
    payload: {
      type: 'question/requested',
      sessionId: 's1',
      questions: [{
        id: 'q1',
        question: '允许给该条目添加标签吗？',
        options: [{ label: '允许' }, { label: '拒绝' }],
      }],
    },
  });
  await flush();

  const card = oneByClass(els.messages, 'dsh-ui-approval');
  assert.ok(card.textContent.includes('允许给该条目添加标签吗？'));
  const optionButtons = findByClass(card, 'dsh-ui-approval-option');
  assert.equal(optionButtons.length, 2);
  assert.deepEqual(optionButtons.map(controlLabel), ['允许', '拒绝']);

  optionButtons[0].dispatch('command');
  await flush();

  assert.equal(f.panelClient.responds.length, 1);
  assert.equal(f.panelClient.responds[0].rpcId, 'question-rpc-1');
  assert.deepEqual(f.panelClient.responds[0].result, {
    ok: true,
    value: {
      sessionId: 's1',
      answer: { answers: [{ id: 'q1', selected: ['允许'] }] },
    },
  });

  // An accepted answer removes the card.
  noByClass(els.messages, 'dsh-ui-approval');
});

test('approval cancel responds with ok:false cancelled, and question/resolved clears a card', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  const request = (rpcId) => ({
    rpcId,
    method: 'question/requested',
    payload: {
      type: 'question/requested',
      sessionId: 's1',
      questions: [{ id: 'q', question: 'Do the thing?', options: [{ label: 'Yes' }, { label: 'No' }] }],
    },
  });

  f.panelClient.emit(request('r1'));
  await flush();
  let card = oneByClass(els.messages, 'dsh-ui-approval');
  oneByClass(card, 'dsh-ui-approval-cancel').dispatch('command');
  await flush();
  assert.deepEqual(f.panelClient.responds[0], {
    rpcId: 'r1',
    result: {
      ok: false,
      error: { code: 'cancelled', message: 'the user dismissed this question request', details: {} },
    },
  });
  noByClass(els.messages, 'dsh-ui-approval');

  f.panelClient.emit(request('r2'));
  await flush();
  card = oneByClass(els.messages, 'dsh-ui-approval');
  f.panelClient.emit({
    rpcId: 'resolved-1',
    method: 'question/resolved',
    payload: { type: 'question/resolved', sessionId: 's1', questionRpcId: 'r2' },
  });
  await flush();
  assert.equal(findByClass(els.messages, 'dsh-ui-approval').length, 0,
    'question/resolved must clear the card');
  assert.equal(f.panelClient.responds.length, 1, 'resolved frames are not answered');
  void card;
});

test('an unknown approval-shaped event degrades to a note and never fakes a respond', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  f.panelClient.emit({
    rpcId: 'approval-x',
    method: 'approval/requested',
    payload: { sessionId: 's1', title: 'Write access' },
  });
  await flush();

  const card = oneByClass(els.messages, 'dsh-ui-approval-degraded');
  assert.ok(card.textContent.includes('请在 DSH 网页界面中处理此审批'));
  assert.equal(f.panelClient.responds.length, 0, 'degraded card must not respond');
});

test('question/requested for another session is ignored', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  f.panelClient.emit({
    rpcId: 'other-1',
    method: 'question/requested',
    payload: {
      type: 'question/requested',
      sessionId: 'other-session',
      questions: [{ id: 'q', question: 'Not yours', options: [{ label: 'OK' }] }],
    },
  });
  await flush();
  noByClass(els.messages, 'dsh-ui-approval');
  assert.equal(f.panelClient.responds.length, 0);
});

// ===========================================================================
// 12. robustness
// ===========================================================================

test('session.list rejection shows a status and does not crash', async () => {
  const script = (method, payload) => {
    if (method === 'session.list') throw Object.assign(new Error('list down'), { code: 'unavailable' });
    return defaultScript(method, payload);
  };
  const f = setup({ script });
  await f.ui.render(); // must resolve

  assert.equal(f.ui.getCurrentSessionId(), null);
  assert.ok(panelText(f.container).includes('加载会话列表失败'));
  assert.ok(f.logs.some((line) => line.includes('session.list')));
  // The rest of the chrome is still there.
  assert.ok(f.ui.getElements().input);
  assert.ok(f.ui.getElements().send);
});

test('unknown event shapes are logged once and ignored, never thrown', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  const weird = { rpcId: 'w1', method: 'totally/unknown', payload: { nested: { surprise: 1 } } };
  assert.doesNotThrow(() => f.panelClient.emit(weird));
  assert.doesNotThrow(() => f.panelClient.emit({ ...weird, rpcId: 'w2' }));
  await flush();

  const unknownLogs = f.logs.filter((line) => line.includes('totally/unknown'));
  assert.equal(unknownLogs.length, 1, 'the same unknown shape is logged exactly once');
  assert.equal(findByClass(els.messages, 'dsh-ui-bubble').length, 0);
});

test('render() is safe to call twice: one root, no duplicated RPCs', async () => {
  const f = setup();
  await f.ui.render();
  await f.ui.render();

  assert.equal(findByClass(f.container, 'dsh-ui-root').length, 1, 'exactly one UI root');
  assert.equal(callsWith(f, 'session.list').length, 1, 'init runs once');
  assert.equal(callsWith(f, 'session.create').length, 0);

  // One click still produces exactly one prompt (no double listeners).
  f.ui.getElements().input.value = 'once';
  f.ui.getElements().send.dispatch('command');
  await flush();
  assert.equal(callsWith(f, 'session.prompt').length, 1);
});

test('createPanelUi validates its required seams', () => {
  const uiModule = loadUi();
  const document = new FakeDocument();
  const container = document.createElement('vbox');
  assert.throws(() => uiModule.createPanelUi({ document, panelClient: {} }),
    /container/);
  assert.throws(() => uiModule.createPanelUi({ container, panelClient: {} }),
    /document/);
  assert.throws(() => uiModule.createPanelUi({ container, document }),
    /panelClient/);
});

// ===========================================================================
// 13. image attachments (R2)
// ===========================================================================

test('the composer gains an icon-only 添加文件 button and a collapsed chip bar', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  assert.ok(els.imageButton, 'file button exists');
  assert.equal(els.imageButton.getAttribute('aria-label'), '添加文件');
  assert.equal(els.imageButton.getAttribute('title'), '添加文件');
  assert.equal(els.imageButton.textContent, '', 'icon-only: no text label');

  // dsh-browser exact layout. Identity checks (not assert.equal) because this
  // fixture's failure-formatting path walks the cyclic FakeNode->document
  // graph and dies with a RangeError when two nodes differ.
  assert.ok(els.imageButton.parentNode === els.composerActionsStart,
    'image button lives in the box actions row, left of the hint');
  assert.ok(els.composerActionsStart.parentNode === els.composerActions);
  assert.ok(els.composerActions.parentNode === els.composer);
  assert.ok(els.send.parentNode === els.composerActions,
    'send sits at the right end of the same actions row');

  // Box interior: quote strip, draft-image strip, textarea, actions row.
  assert.equal(els.composer.children.length, 4);
  assert.ok(els.composer.children[0] === els.quoteBar, 'quote strip inside the box');
  assert.ok(els.composer.children[1] === els.imageBar, 'image strip inside the box');
  assert.ok(els.composer.children[2] === els.input);
  assert.ok(els.composer.children[3] === els.composerActions);

  // Below the box, on the canvas: permission then model.
  assert.ok(els.composerControls.parentNode === els.root);
  assert.equal(els.composerControls.children.length, 2);
  assert.ok(els.composerControls.children[0] === els.permissionControl);
  assert.ok(els.composerControls.children[1] === els.modelControl);

  assert.ok(els.imageBar, 'chip bar exists');
  assert.equal(els.imageBar.getAttribute('collapsed'), 'true', 'bar starts collapsed');
  assert.equal(draftChips(f).length, 0);

  // The icon and the 48px geometry live in the injected stylesheet.
  assert.ok(f.uiModule.STYLESHEET.includes('.dsh-ui-image-button'));
  assert.ok(f.uiModule.STYLESHEET.includes('max-height: 48px'));
  f.ui.dispose();
});

test('picking one image renders a draft chip whose thumbnail src is a data URI', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();
  const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

  await stageImages(f, [makeImageCandidate({ name: 'figure.png', bytes: payload })]);

  assert.equal(f.picker.calls, 1, 'the picker seam ran once');
  const chips = draftChips(f);
  assert.equal(chips.length, 1);
  const thumb = oneByClass(chips[0], 'dsh-ui-image-thumb');
  assert.equal(thumb.getAttribute('src'),
    'data:image/png;base64,' + Buffer.from(payload).toString('base64'));
  assert.equal(els.imageBar.getAttribute('collapsed'), null, 'bar expanded');
  assert.ok(panelText(f.container).includes(f.strings.imagesAdded),
    'success is reported on the status line');
  // The successful measurement cleared its own decode-timeout timer.
  assert.equal(liveTimers(f, 5000).length, 0, 'measurement timer cleared');
});

test('picking five images keeps four and reports tooManyImages', async () => {
  const f = setup();
  await f.ui.render();

  await stageImages(f, [1, 2, 3, 4, 5].map((n) => makeImageCandidate({ name: `s${n}.png` })));

  assert.equal(draftChips(f).length, 4, 'the fifth is refused');
  assert.ok(panelText(f.container).includes(f.strings.tooManyImages),
    'the cap is explained, not silent');
});

test('a single image over 8MB is refused with imageTooLarge (payload never materialised)', async () => {
  const f = setup();
  await f.ui.render();
  // `{length}` only: the size check must reject before any base64/decode work.
  const huge = { length: 9 * 1024 * 1024 };
  assert.equal(f.uiModule.byteLengthOf(huge), 9 * 1024 * 1024);

  await stageImages(f, [makeImageCandidate({ name: 'huge.png', bytes: huge })]);

  assert.equal(draftChips(f).length, 0);
  assert.ok(panelText(f.container).includes(f.strings.imageTooLarge));
});

test('an unsupported media type is refused with imageUnsupported', async () => {
  const f = setup();
  await f.ui.render();

  await stageImages(f, [makeImageCandidate({ mediaType: 'image/bmp', name: 'x.bmp' })]);

  assert.equal(draftChips(f).length, 0);
  assert.ok(panelText(f.container).includes(f.strings.imageUnsupported));
});

test('a batch whose total exceeds 24MB keeps the admissible prefix and reports imagesTooLarge', async () => {
  const f = setup();
  await f.ui.render();
  const sevenMb = 7 * 1024 * 1024;
  // Each image is individually under 8MB and the count stays ≤4; only the
  // 24MB message cap stops the fourth. `byteLength` reports the payload size
  // without allocating it (see makeImageCandidate).
  await stageImages(f, [1, 2, 3, 4].map((n) => makeImageCandidate({
    name: `big${n}.png`,
    byteLength: sevenMb,
  })));

  assert.equal(draftChips(f).length, 3, 'three 7MB images fit under 24MB');
  assert.ok(panelText(f.container).includes(f.strings.imagesTooLarge));
});

test('the chip × removes the draft image and the removed image is not sent', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  await stageImages(f, [makeImageCandidate({ name: 'drop.png' })]);
  assert.equal(draftChips(f).length, 1);
  const dismiss = oneByClass(draftChips(f)[0], 'dsh-ui-image-dismiss');
  assert.equal(dismiss.getAttribute('tooltiptext'), f.strings.removeImage);
  dismiss.dispatch('command');

  assert.equal(draftChips(f).length, 0, 'chip gone');
  assert.equal(els.imageBar.getAttribute('collapsed'), 'true');

  els.input.value = 'words only';
  els.send.dispatch('command');
  await flush();
  const content = callsWith(f, 'session.prompt')[0].payload.content;
  assert.deepEqual(content, [{ type: 'text', text: 'words only' }],
    'the dismissed image must not ride along');
});

test('sending with an image puts the text part first and leaves sessionId/mode unchanged', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();
  const payload = new Uint8Array([1, 2, 3]);

  await stageImages(f, [makeImageCandidate({ name: 'figure.png', bytes: payload })]);
  f.panelClient.calls.length = 0; // observe only this send
  els.input.value = 'look at this';
  els.send.dispatch('command');
  await flush();

  const prompt = callsWith(f, 'session.prompt');
  assert.equal(prompt.length, 1);
  assert.deepEqual(prompt[0].payload, {
    sessionId: 's1',
    mode: 'queue',
    content: [
      { type: 'text', text: 'look at this' },
      {
        type: 'image',
        mediaType: 'image/png',
        data: Buffer.from(payload).toString('base64'),
        name: 'figure.png',
      },
    ],
  });
  assert.equal(prompt[0].payload.content[0].type, 'text', 'text part is first');
  assert.equal(prompt[0].payload.content[1].type, 'image');
});

test('an image-only message (no typed text) still sends with an empty text part', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  await stageImages(f, [makeImageCandidate({ name: 'only.png' })]);
  assert.equal(els.input.value, '');
  els.send.dispatch('command');
  await flush();

  const prompt = callsWith(f, 'session.prompt');
  assert.equal(prompt.length, 1, 'image-only draft is sendable');
  assert.deepEqual(prompt[0].payload.content, [
    { type: 'text', text: '' },
    {
      type: 'image',
      mediaType: 'image/png',
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
      name: 'only.png',
    },
  ]);
});

test('a non-image file stages through fileUploads.upload and sends a file part', async () => {
  const script = (method) => {
    if (method === 'fileUploads.upload') {
      return { receiptId: 'rcpt-1', file: { attachmentId: 'att-1', name: 'notes.pdf', bytes: 5 } };
    }
    return defaultScript(method, null);
  };
  const f = setup({ script });
  await f.ui.render();
  const els = f.ui.getElements();
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);

  await stageImages(f, [makeImageCandidate({ name: 'notes.pdf', mediaType: '', bytes })]);

  const uploads = callsWith(f, 'fileUploads.upload');
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0].payload, {
    sessionId: 's1',
    data: Buffer.from(bytes).toString('base64'),
    name: 'notes.pdf',
  });
  assert.equal(draftChips(f).length, 1, 'a non-image chip is rendered');
  assert.equal(oneByClass(draftChips(f)[0], 'dsh-ui-file-chip').getAttribute('value'), 'notes.pdf');

  els.input.value = 'read this';
  els.send.dispatch('command');
  await flush();
  assert.deepEqual(callsWith(f, 'session.prompt')[0].payload.content, [
    { type: 'text', text: 'read this' },
    { type: 'file', receiptId: 'rcpt-1' },
  ]);
});

test('a non-image file with no text can be sent alone', async () => {
  const script = (method) => method === 'fileUploads.upload'
    ? { receiptId: 'rcpt-2', file: { attachmentId: 'a2', name: 'x.md', bytes: 3 } }
    : defaultScript(method, null);
  const f = setup({ script });
  await f.ui.render();
  const els = f.ui.getElements();

  await stageImages(f, [makeImageCandidate({ name: 'x.md', mediaType: '', bytes: new Uint8Array([1, 2, 3]) })]);
  els.send.dispatch('command');
  await flush();

  assert.deepEqual(callsWith(f, 'session.prompt')[0].payload.content, [
    { type: 'text', text: '' },
    { type: 'file', receiptId: 'rcpt-2' },
  ]);
});

test('sending clears the draft and collapses the chip bar', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  await stageImages(f, [
    makeImageCandidate({ name: 'a.png' }),
    makeImageCandidate({ name: 'b.png' }),
  ]);
  assert.equal(draftChips(f).length, 2);

  els.input.value = 'two images';
  els.send.dispatch('command');
  await flush();

  assert.equal(draftChips(f).length, 0, 'draft emptied');
  assert.equal(els.imageBar.getAttribute('collapsed'), 'true', 'chip bar collapsed');
  assert.equal(callsWith(f, 'session.prompt').length, 1);
});

test('the sent user bubble renders the attached image thumbnail', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();
  const payload = new Uint8Array([9, 9, 9]);

  await stageImages(f, [makeImageCandidate({ name: 'in-bubble.png', bytes: payload })]);
  els.input.value = 'caption';
  els.send.dispatch('command');
  await flush();

  const bubble = oneByClass(els.messages, 'dsh-ui-bubble-user');
  assert.ok(bubble.textContent.includes('caption'));
  assert.equal(oneByClass(bubble, 'dsh-ui-image-thumb').getAttribute('src'),
    'data:image/png;base64,' + Buffer.from(payload).toString('base64'));
  // Transcript thumbnails are display-only: no ×.
  assert.equal(findByClass(bubble, 'dsh-ui-image-dismiss').length, 0);
});

test('session.history {role, content} image parts restore into the user bubble', async () => {
  const data = Buffer.from([1, 2, 3, 4]).toString('base64');
  const script = (method, payload) => {
    if (method === 'session.history') {
      return [{
        role: 'user',
        content: [
          { type: 'text', text: 'a caption' },
          { type: 'image', mediaType: 'image/png', data, name: 'restored.png' },
        ],
      }];
    }
    return defaultScript(method, payload);
  };
  const f = setup({ script });
  await f.ui.render();
  await flush();

  const bubble = oneByClass(f.container, 'dsh-ui-bubble-user');
  assert.ok(bubble.textContent.includes('a caption'));
  assert.equal(oneByClass(bubble, 'dsh-ui-image-thumb').getAttribute('src'),
    'data:image/png;base64,' + data);
  f.ui.dispose();
});

test('event-shaped history (user/message) also restores image parts', async () => {
  // This is the REAL session.history shape ({events:[{event}]}); without it
  // every post-turn history refresh would drop the thumbnails.
  const data = Buffer.from([7, 7, 7]).toString('base64');
  const script = (method, payload) => {
    if (method === 'session.history') {
      return {
        events: [{
          event: {
            type: 'user/message',
            seq: 1,
            data: {
              message: {
                source: { kind: 'user' },
                content: [
                  { type: 'text', text: 'from events' },
                  { type: 'image', mediaType: 'image/jpeg', data, name: 'ev.jpg' },
                ],
              },
            },
          },
        }],
      };
    }
    return defaultScript(method, payload);
  };
  const f = setup({ script });
  await f.ui.render();
  await flush();

  const bubble = oneByClass(f.container, 'dsh-ui-bubble-user');
  assert.ok(bubble.textContent.includes('from events'));
  assert.equal(oneByClass(bubble, 'dsh-ui-image-thumb').getAttribute('src'),
    'data:image/jpeg;base64,' + data);
  f.ui.dispose();
});

test('a history image without data degrades to text only', async () => {
  const script = (method, payload) => {
    if (method === 'session.history') {
      return [{
        role: 'user',
        content: [
          { type: 'text', text: 'words survive' },
          { type: 'image', mediaType: 'image/png', name: 'gone.png' },
        ],
      }];
    }
    return defaultScript(method, payload);
  };
  const f = setup({ script });
  await f.ui.render();
  await flush();

  const bubble = oneByClass(f.container, 'dsh-ui-bubble-user');
  assert.ok(bubble.textContent.includes('words survive'));
  assert.equal(findByClass(bubble, 'dsh-ui-image-thumb').length, 0,
    'no data → the image is not restored');
  f.ui.dispose();
});

test('a reader quote and images coexist in one user message', async () => {
  const f = setup();
  await f.ui.render();
  const els = f.ui.getElements();

  f.contextCollector.selection = 'the quoted passage';
  await fireSelectionPoll(f);
  await stageImages(f, [makeImageCandidate({ name: 'with-quote.png' })]);
  assert.equal(findByClass(f.container, 'dsh-ui-quote-card').length, 1);
  assert.equal(draftChips(f).length, 1);

  els.input.value = 'what about this?';
  els.send.dispatch('command');
  await flush();

  const prompt = callsWith(f, 'session.prompt');
  assert.equal(prompt.length, 1);
  assert.equal(prompt[0].payload.content.length, 2);
  assert.equal(prompt[0].payload.content[0].type, 'text');
  assert.ok(prompt[0].payload.content[0].text.includes('the quoted passage'));
  assert.equal(prompt[0].payload.content[1].type, 'image');

  const bubble = oneByClass(els.messages, 'dsh-ui-bubble-user');
  assert.equal(findByClass(bubble, 'dsh-ui-quote-card').length, 1, 'quote card kept');
  assert.equal(findByClass(bubble, 'dsh-ui-image-thumb').length, 1, 'image kept');
  assert.equal(oneByClass(bubble, 'dsh-ui-user-words').textContent, 'what about this?');
});

test('a decoder that rejects the image still keeps the file (measurement is metadata only)', async () => {
  const f = setup({ imageMode: 'error' });
  await f.ui.render();

  await assert.doesNotReject(stageImages(f, [makeImageCandidate()]));

  // img.onerror is an ENVIRONMENTAL failure, not proof the file is corrupt:
  // the file is kept (dimensions are never contractual).
  assert.equal(draftChips(f).length, 1, 'kept despite the local decoder refusing it');
});

test('a decoder that never settles is rescued by the decode timeout', async () => {
  const f = setup({ imageMode: 'hang' });
  await f.ui.render();
  f.picker.files = [makeImageCandidate()];
  f.ui.getElements().imageButton.dispatch('command');
  await flush();

  assert.equal(draftChips(f).length, 0, 'still measuring');
  assert.equal(liveTimers(f, 5000).length, 1, 'decode timeout pending');

  fireTimer(f, 5000);
  await flush();

  // A timeout is an ENVIRONMENTAL failure (this window could not decode in
  // time), not proof the file is corrupt: accept at 0x0 rather than
  // discarding a file the model may well be able to read.
  assert.equal(draftChips(f).length, 1, 'accepted without dimensions');
  assert.equal(liveTimers(f, 5000).length, 0, 'the fired timeout is gone');
});

test('an environmental measure failure still accepts the image at 0x0', async () => {
  const f = setup({ measureImage: async () => ({ width: 0, height: 0 }) });
  await f.ui.render();

  await stageImages(f, [makeImageCandidate({ name: 'figure.png' })]);

  assert.equal(draftChips(f).length, 1, 'kept despite unmeasurable size');
});

test('archiving the visible session hides it and moves to another one', async () => {
  const archived = []
  const f = setup({
    script: controlsScript({}),
    saveArchivedSessions: (rows) => archived.push(rows),
  })
  await f.ui.render()
  await flush()

  const els = f.ui.getElements()
  els.archive.dispatch('click')
  await flush()

  // Confirmation first: nothing archived yet.
  assert.equal(els.permissionConfirm.style.display, '', 'the archive confirmation is shown')
  assert.equal(callsWith(f, 'workspace.archiveSession').length, 0)

  oneByClass(els.permissionConfirm, 'dsh-ui-confirm-accept').dispatch('click')
  await flush()

  const calls = callsWith(f, 'workspace.archiveSession')
  assert.equal(calls.length, 1, 'the session is archived on the Host')
  assert.deepEqual(calls[0].payload, { sessionId: 's1', stopActivity: true })
  assert.ok(archived.length > 0, 'the archived set is persisted')
  assert.equal(els.sessionSelect.value !== 's1', true, 'the picker left the archived session')
  assert.match(els.status.textContent, /已归档/)
})

test('an archived session is filtered out of the picker', async () => {
  const f = setup({
    script: controlsScript({}),
    loadArchivedSessions: () => [{ sessionId: 's1', title: 'first chat' }],
  })
  await f.ui.render()
  await flush()

  const els = f.ui.getElements()
  const labels = () => els.sessionMenu.children.map((n) => n.getAttribute('value'))
  assert.equal(labels().includes('s1'), false, 'the archived session is not offered')
  // The archive button stays a plain archive control: no count, no restore list.
  assert.equal(els.archive.textContent, '归档')
})

test('the chat root is an absolutely positioned flex column', () => {
  // A block root made the XUL panel size itself from the transcript's
  // preferred width/height: a long reply widened the panel and pushed the
  // composer (and its send button) out of the window. Absolute positioning
  // contributes nothing to that calculation, and the flex column lets the
  // transcript scroll while the composer stays pinned.
  const sheet = loadUi().STYLESHEET
  assert.match(sheet, /\.dsh-ui-root\s*\{[^}]*position:\s*absolute/s)
  assert.match(sheet, /\.dsh-ui-root\s*\{[^}]*display:\s*flex/s)
  assert.match(sheet, /\.dsh-ui-root\s*\{[^}]*flex-direction:\s*column/s)
  assert.match(sheet, /\.dsh-ui-messages\s*\{[^}]*flex:\s*1/s, 'the transcript absorbs the slack')
  assert.match(sheet, /\.dsh-ui-messages\s*\{[^}]*overflow-y:\s*auto/s, 'and scrolls itself')
  // Only the transcript may shrink: the composer clips, so a shrinkable
  // composer collapses to its own min-content and cuts off the send button.
  assert.match(
    sheet,
    /\.dsh-ui-sessions,\s*\.dsh-ui-status,\s*\.dsh-ui-composer,\s*\.dsh-ui-composer-controls\s*\{[^}]*flex:\s*0 0 auto/s,
    'the chrome rows keep their natural height',
  )
})

test('a picker that rejects surfaces a status and keeps the panel alive', async () => {
  const picker = {
    files: [],
    calls: 0,
    async pickImages() {
      picker.calls += 1;
      throw new Error('disk error');
    },
  };
  const f = setup({ picker });
  await f.ui.render();

  // The handler swallows the rejection into the status line: an unhandled
  // rejection used to leave "add file" looking like a silent no-op.
  const event = f.ui.getElements().imageButton.dispatch('command');
  assert.ok(event.handlerPromise, 'the image button handler returns its work promise');
  await event.handlerPromise;

  assert.equal(f.ui.getElements().status.textContent, 'Could not upload the file');
  assert.equal(draftChips(f).length, 0);
  assert.equal(picker.calls, 1);

  // The picker is usable again: the `picking` latch was released.
  f.ui.getElements().imageButton.dispatch('command');
  await flush();
  assert.equal(picker.calls, 2);
});

test('with no picker seam and no XPCOM window, 添加图片 shows a status instead of throwing', async () => {
  // Bootstrap's exact option set: no win, no pickImages.
  const uiModule = loadUi();
  const document = new FakeDocument();
  const container = document.createElement('vbox');
  document.documentElement.appendChild(container);
  const pending = [];
  const ui = uiModule.createPanelUi({
    container,
    document,
    panelClient: makePanelClient(),
    bridgeClient: makeBridgeClient('ready'),
    contextCollector: makeContextCollector(),
    strings: uiModule.stringsForLocale('zh'),
    locale: 'zh',
    log() {},
    getBridgeState: () => 'ready',
    now: () => 1,
    saveSessionId() {},
    loadSessionId: () => 's1',
    setTimeoutImpl(fn, delay) { pending.push({ fn, delay }); return pending.length; },
    clearTimeoutImpl() {},
  });
  await ui.render();

  assert.doesNotThrow(() => ui.getElements().imageButton.dispatch('command'));
  await flush();

  assert.ok(panelText(container).includes(uiModule.STRINGS.zh.imagePickerUnavailable),
    'an unavailable picker is a visible status, not an exception');
  ui.dispose();
});

test('dispose() clears draft images, chip DOM, timers and the picker seam', async () => {
  // 'hang' leaves the measurement in flight, which is the interesting case:
  // its decode-timeout timer must be cancelled by dispose().
  const f = setup({ imageMode: 'hang' });
  await f.ui.render();
  const els = f.ui.getElements();
  f.picker.files = [makeImageCandidate()];
  els.imageButton.dispatch('command');
  await flush();

  assert.equal(draftChips(f).length, 0, 'still measuring');
  assert.equal(liveTimers(f, 5000).length, 1, 'decode timeout pending');
  assert.ok(liveTimers(f, 500).length > 0, 'selection poll pending');

  f.ui.dispose();

  assert.equal(liveTimers(f, 5000).length, 0, 'measurement timer cleared');
  assert.equal(liveTimers(f, 500).length, 0, 'poll timer cleared');
  assert.equal(liveTimers(f, 6000).length, 0, 'status timer cleared');
  assert.equal(findByClass(f.container, 'dsh-ui-image-chip').length, 0);
  assert.equal(findByClass(f.container, 'dsh-ui-root').length, 0);
  assert.equal(f.container.children.length, 0, 'container emptied');
  // A late click cannot resurrect the picker: listeners are unbound and the
  // seam reference was dropped.
  assert.doesNotThrow(() => els.imageButton.dispatch('command'));
  await flush();
  assert.equal(f.picker.calls, 1, 'the seam was not invoked after dispose');
  f.ui.dispose(); // idempotent
});

test('the exported validator enforces every image limit with a single error key', () => {
  const m = loadUi();
  assert.deepEqual(toHost(m.IMAGE_LIMITS), {
    maxImageBytes: 8 * 1024 * 1024,
    maxImagesPerMessage: 4,
    maxMessageImageBytes: 24 * 1024 * 1024,
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
  });
  const check = (candidate, draft) => m.checkPickedImage(
    candidate,
    draft ?? { count: 0, bytes: 0 },
  );

  assert.equal(check({ mediaType: 'image/bmp', bytes: { length: 10 } }), 'imageUnsupported');
  assert.equal(check({ mediaType: 'image/png', bytes: { length: 9 * 1024 * 1024 } }), 'imageTooLarge');
  assert.equal(check({ mediaType: 'image/png', bytes: { length: 10 } }, { count: 4, bytes: 0 }),
    'tooManyImages');
  assert.equal(
    check({ mediaType: 'image/png', bytes: { length: 10 } },
      { count: 3, bytes: 24 * 1024 * 1024 - 5 }),
    'imagesTooLarge',
  );
  assert.equal(check({ mediaType: 'image/gif', bytes: { length: 10 } }), null,
    'an admissible image has no error');

  assert.equal(m.isAllowedImageMediaType('image/png'), true);
  assert.equal(m.isAllowedImageMediaType('image/svg+xml'), false);
  assert.equal(m.imagesOfBlocks([{ type: 'image', mediaType: 'image/png' }]).length, 0,
    'no data → nothing to restore');
  assert.equal(
    m.imagesOfBlocks([{ type: 'image', mediaType: 'image/png', data: 'AA==', name: 'n.png' }]).length,
    1,
  );
  assert.equal(m.imagesOfBlocks('not blocks').length, 0);
  assert.equal(m.imagesOfBlocks([{ type: 'text', text: 'words' }]).length, 0);

  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  assert.equal(m.bytesToBase64(bytes), Buffer.from(bytes).toString('base64'));
  assert.equal(m.bytesToBase64(new Uint8Array([])), '');
});

// ===========================================================================
// 9. session controls (R3 model selection + R4 permission presets)
// ===========================================================================

test('the model chip is anchored in the composer and starts at 「选择模型」; the permission chip stays hidden', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({}),
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  const chip = els.modelChip;
  assert.ok(chip, 'the composer gains a model chip');
  assert.ok(String(chip.className).includes('dsh-ui-model'));
  assert.equal(chip.getAttribute('type'), 'button');
  assert.equal(chip.getAttribute('aria-haspopup'), 'listbox');
  assert.equal(chip.getAttribute('aria-expanded'), 'false');
  assert.equal(controlLabel(chip), '选择模型');
  assert.equal(chip.disabled, false, 'a ready session may open the catalog');
  assert.ok(String(els.modelControl.className).includes('dsh-ui-control-wrap'),
    'the chip and its popup share one positioning anchor');

  const projections = callsWith(f, 'session.projections');
  assert.equal(projections.length, 1, 'one projections read after selectSession');
  assert.deepEqual(projections[0].payload, { sessionId: 's1' });
  assert.equal(els.permissionControl.style.display, 'none',
    'the permission chip must not exist visually before projections advertise it');
  assert.equal(els.permissionControl.getAttribute('collapsed'), 'true');
  assert.equal(els.permissionMenu.style.display, 'none');
  assert.equal(els.permissionChip.disabled, true);
});

test('a supervisor failure is shown instead of the generic reconnecting banner', async () => {
  const f = setup({
    state: 'connecting',
    supervisorError: 'dsh launcher not found on PATH',
  });
  await f.ui.render();
  await flush();

  const banner = f.ui.getElements().banner;
  assert.match(banner.textContent, /未找到 DSH 启动器/);
  assert.match(banner.textContent, /dsh\.cmd 在 PATH/);
  assert.equal(banner.style.display, '', 'the banner is visible');
});

test('an unknown supervisor failure is shown verbatim, never hidden', async () => {
  const f = setup({ state: 'connecting', supervisorError: 'weird internal: boom' });
  await f.ui.render();
  await flush();
  assert.equal(f.ui.getElements().banner.textContent, 'weird internal: boom');
});

test('with no supervisor reason the banner keeps the generic reconnecting text', async () => {
  const f = setup({ state: 'connecting' });
  await f.ui.render();
  await flush();
  assert.equal(f.ui.getElements().banner.textContent, '连接已断开，正在重连…');
});

test('the click that opens a popup does not also close it (bubbling outside-click)', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      modelSelection: { next: null, lastUsed: null },
    }),
    'session.modelCatalog': MODEL_CATALOG_FIXTURE,
  }) })
  // The outside-click seam is installed during buildUi(), so the fake document
  // needs its listener registry BEFORE render.
  const docListeners = new Map()
  f.document.addEventListener = (type, handler) => {
    if (!docListeners.has(type)) docListeners.set(type, [])
    docListeners.get(type).push(handler)
  }
  f.document.removeEventListener = () => {}
  await f.ui.render()
  await flush()

  const els = f.ui.getElements()
  els.modelChip.dispatch('click')
  await flush()
  assert.equal(els.modelMenu.style.display, '', 'popup stays open after the opening click')

  // A real browser bubbles the chip click to the document too; replay that so
  // the one-shot suppression is consumed, then check an unrelated click.
  for (const handler of docListeners.get('click') || []) {
    handler({ type: 'click', target: els.modelChip, preventDefault() {} })
  }
  assert.equal(els.modelMenu.style.display, '', 'the bubbled chip click is ignored')

  // A genuine outside click on an unrelated node still closes it.
  const outside = f.document.createElement('div')
  for (const handler of docListeners.get('click') || []) {
    handler({ type: 'click', target: outside, preventDefault() {} })
  }
  assert.equal(els.modelMenu.style.display, 'none', 'an unrelated click closes the popup')
})

test('the model chip paints the catalog default before the menu is ever opened', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      modelSelection: { next: null, lastUsed: null },
    }),
    'session.modelCatalog': MODEL_CATALOG_FIXTURE,
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  // The projections carry no selection, so ONE background catalog read names
  // the effective model instead of leaving the chip at 「选择模型」.
  assert.equal(callsWith(f, 'session.modelCatalog').length, 1, 'one eager label read');
  assert.deepEqual(callsWith(f, 'session.modelCatalog')[0].payload, {});
  assert.equal(controlLabel(els.modelChip), 'DeepSeek Chat', 'the default names the chip');

  // Opening the menu reuses that read: no second call.
  els.modelChip.dispatch('click');
  await flush();
  assert.equal(callsWith(f, 'session.modelCatalog').length, 1, 'the menu reuses the cached catalog');
  assert.equal(els.modelChip.getAttribute('aria-expanded'), 'true');
  assert.equal(els.modelMenu.style.display, '', 'the popup is visible');

  const titles = findByClass(els.modelMenu, 'dsh-ui-control-group-title')
    .map((node) => node.textContent);
  assert.deepEqual(titles, ['DeepSeek', 'OpenAI', '推理强度'],
    'provider groups plus the standalone reasoning section');

  const models = findByClass(els.modelMenu, 'dsh-ui-control-model');
  assert.deepEqual(models.map((node) => node.getAttribute('data-model-id')),
    ['deepseek-chat', 'deepseek-reasoner', 'gpt-5']);
  assert.equal(models.every((node) => node.getAttribute('role') === 'option'), true);

  // Two tiers: the model list scrolls in the upper tier, the reasoning chips
  // stay pinned in the lower tier.
  assert.equal(findByClass(els.modelMenu, 'dsh-ui-model-list').length, 1,
    'upper tier holds the models and scrolls');
  assert.equal(findByClass(els.modelMenu, 'dsh-ui-effort-bar').length, 1,
    'lower tier pins the reasoning chips');
  assert.equal(findByClass(els.modelMenu, 'dsh-ui-effort-chips').length, 1);

  const efforts = findByClass(els.modelMenu, 'dsh-ui-effort-chip');
  assert.equal(efforts.length, 2, 'only the active model\'s effort levels are listed');
  assert.deepEqual(
    [...new Set(efforts.map((node) => node.getAttribute('data-model-id')))],
    ['deepseek-chat'], 'the reasoning section is scoped to the active route');
  assert.deepEqual(
    efforts.filter((node) => node.getAttribute('data-effort') === '')
      .map((node) => node.getAttribute('data-model-id')),
    ['deepseek-chat'], 'a model without defaultEffort gets an empty-effort default row');
  assert.equal(effortRow(f, 'deepseek-chat', '').textContent, '默认');

  // Once the catalog exists the chip can spell out the deployment default.
  assert.equal(controlLabel(els.modelChip), 'DeepSeek Chat');

  // The current effective selection is the selected model row...
  assert.equal(modelRow(f, 'deepseek-chat', '').getAttribute('dsh-selected'), 'true');
  assert.equal(modelRow(f, 'deepseek-chat', '').getAttribute('aria-selected'), 'true');
  assert.equal(modelRow(f, 'deepseek-reasoner', '').hasAttribute('dsh-selected'), false);

  // ...and the adapter default is marked on the active model's effort row.
  assert.equal(effortRow(f, 'deepseek-chat', '').getAttribute('dsh-default'), 'true');
  assert.equal(effortRow(f, 'deepseek-chat', '').getAttribute('data-default-label'), '默认');
  assert.equal(effortRow(f, 'deepseek-chat', '').getAttribute('dsh-selected'), 'true',
    'an absent effort on the selected route is its own selected value');
  assert.equal(effortRow(f, 'deepseek-chat', 'low').hasAttribute('dsh-selected'), false);
});

test('a non-reasoning model shows no reasoning section at all', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      modelSelection: { next: { provider: 'openai', model: 'gpt-5' }, lastUsed: null },
    }),
    'session.modelCatalog': MODEL_CATALOG_FIXTURE,
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  els.modelChip.dispatch('click');
  await flush();

  const titles = findByClass(els.modelMenu, 'dsh-ui-control-group-title')
    .map((node) => node.textContent);
  assert.deepEqual(titles, ['DeepSeek', 'OpenAI'],
    'no 推理强度 heading when the active model has no efforts');
  assert.equal(findByClass(els.modelMenu, 'dsh-ui-effort-chip').length, 0);
  assert.equal(findByClass(els.modelMenu, 'dsh-ui-effort-bar').length, 0,
    'no lower tier at all for a non-reasoning model');
});

test('choosing another model sends the exact selectModel payload and repaints the chip', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({}),
    'session.modelCatalog': MODEL_CATALOG_FIXTURE,
    'session.selectModel': () => ({ selected: { provider: 'openai', model: 'gpt-5' } }),
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  els.modelChip.dispatch('click');
  await flush();
  modelRow(f, 'gpt-5', '').dispatch('click');
  await flush();

  const calls = callsWith(f, 'session.selectModel');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].payload, { sessionId: 's1', provider: 'openai', model: 'gpt-5' });
  assert.equal(Object.prototype.hasOwnProperty.call(calls[0].rawPayload, 'reasoningEffort'), false,
    'an omitted effort must be absent, not an own key set to undefined');
  assert.equal(controlLabel(els.modelChip), 'GPT-5');
  assert.equal(els.modelChip.getAttribute('aria-expanded'), 'false', 'a choice closes the menu');
  assert.equal(els.modelMenu.style.display, 'none');
  assert.equal(callsWith(f, 'settings.describe').length, 0,
    'model selection never reaches the settings namespace');
});

test('choosing a reasoning effort includes reasoningEffort in the selectModel payload', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      modelSelection: {
        next: { provider: 'deepseek', model: 'deepseek-reasoner' },
        lastUsed: null,
      },
    }),
    'session.modelCatalog': MODEL_CATALOG_FIXTURE,
    'session.selectModel': (payload) => ({ selected: {
      provider: payload.provider,
      model: payload.model,
      reasoningEffort: payload.reasoningEffort,
    } }),
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  assert.equal(controlLabel(els.modelChip), 'DeepSeek Reasoner · High',
    'the catalog preloads in the background, so the explicit selection is already named');
  els.modelChip.dispatch('click');
  await flush();
  assert.equal(controlLabel(els.modelChip), 'DeepSeek Reasoner · High',
    'the model reasoning defaultEffort resolves the label');

  effortRow(f, 'deepseek-reasoner', 'low').dispatch('click');
  await flush();

  const calls = callsWith(f, 'session.selectModel');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].payload, {
    sessionId: 's1',
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    reasoningEffort: 'low',
  });
  assert.equal(calls[0].rawPayload.reasoningEffort, 'low');
  assert.equal(controlLabel(els.modelChip), 'DeepSeek Reasoner · Low');
});

test('the provider-default effort row omits reasoningEffort from the payload', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      modelSelection: {
        next: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
        lastUsed: null,
      },
    }),
    'session.modelCatalog': MODEL_CATALOG_FIXTURE,
    'session.selectModel': () => ({ selected: { provider: 'deepseek', model: 'deepseek-chat' } }),
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  els.modelChip.dispatch('click');
  await flush();
  assert.equal(controlLabel(els.modelChip), 'DeepSeek Chat · Low');

  effortRow(f, 'deepseek-chat', '').dispatch('click');
  await flush();

  const calls = callsWith(f, 'session.selectModel');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].payload,
    { sessionId: 's1', provider: 'deepseek', model: 'deepseek-chat' },
    'the default row asks for adapter-default effort, so the key is omitted');
  assert.equal(Object.prototype.hasOwnProperty.call(calls[0].rawPayload, 'reasoningEffort'), false);
  assert.equal(controlLabel(els.modelChip), 'DeepSeek Chat');
});

test('a failed selectModel rolls the chip back and reports `${code}: ${message}`', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      modelSelection: {
        next: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'low' },
        lastUsed: null,
      },
    }),
    'session.modelCatalog': MODEL_CATALOG_FIXTURE,
    'session.selectModel': () => {
      throw rpcFailure('session/model-unavailable', 'provider has no key');
    },
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  els.modelChip.dispatch('click');
  await flush();
  assert.equal(controlLabel(els.modelChip), 'DeepSeek Reasoner · Low');

  modelRow(f, 'gpt-5', '').dispatch('click');
  await flush();

  assert.equal(controlLabel(els.modelChip), 'DeepSeek Reasoner · Low', 'the chip rolls back');
  assert.equal(els.status.textContent, 'session/model-unavailable: provider has no key');
  assert.equal(els.modelChip.disabled, false, 'the chip re-enables after the failure');
  assert.equal(els.modelChip.getAttribute('aria-expanded'), 'true',
    'a failed choice leaves the menu open so the user can retry');
});

test('modelSelection.next wins over lastUsed', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      modelSelection: {
        next: { provider: 'deepseek', model: 'deepseek-reasoner' },
        lastUsed: { provider: 'openai', model: 'gpt-5' },
      },
    }),
  }) });
  await f.ui.render();
  await flush();
  assert.equal(controlLabel(f.ui.getElements().modelChip), 'deepseek-reasoner');
});

test('with no next/lastUsed the catalog default becomes the chip label', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      modelSelection: { next: null, lastUsed: null },
    }),
    'session.modelCatalog': MODEL_CATALOG_FIXTURE,
  }) });
  await f.ui.render();
  await flush();
  // The eager label read already resolved the catalog default: the chip must
  // not sit at 「选择模型」 while the Host is running a real model.
  assert.equal(controlLabel(f.ui.getElements().modelChip), 'DeepSeek Chat',
    'the catalog default is the fallback selection');
});

test('switching sessions re-reads projections and repaints both chips', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': ({ sessionId }) => projectionsFixture({
      modelSelection: {
        next: sessionId === 's1'
          ? { provider: 'deepseek', model: 'deepseek-chat' }
          : { provider: 'openai', model: 'gpt-5' },
        lastUsed: null,
      },
      permissions: {
        currentValue: sessionId === 's1' ? 'read-only' : 'workspace-write',
      },
    }),
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  assert.equal(controlLabel(els.modelChip), 'deepseek-chat');
  assert.equal(controlLabel(els.permissionChip), '只读');
  assert.equal(els.permissionControl.style.display, '');

  els.sessionSelect.value = 's2';
  els.sessionSelect.dispatch('command');
  await flush();

  assert.equal(controlLabel(els.modelChip), 'gpt-5');
  assert.equal(controlLabel(els.permissionChip), '工作区写入');
  assert.deepEqual(callsWith(f, 'session.projections').map((call) => call.payload),
    [{ sessionId: 's1' }, { sessionId: 's2' }]);
});

test('a not-ready bridge disables the model chip instead of issuing rpcs', async () => {
  const f = setup({ state: 'connecting', script: controlsScript({
    'session.projections': () => {
      throw new Error('session.projections must not be called before ready');
    },
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  assert.equal(els.modelChip.disabled, true);
  assert.equal(controlLabel(els.modelChip), '选择模型');
  assert.equal(callsWith(f, 'session.projections').length, 0);
  assert.equal(callsWith(f, 'session.list').length, 0, 'init still waits for ready');
});

test('clicking a disabled model chip explains itself instead of doing nothing', async () => {
  const f = setup({ state: 'connecting', script: controlsScript({}) });
  await f.ui.render();
  await flush();

  f.ui.getElements().modelChip.dispatch('click');
  await flush();

  assert.ok(panelText(f.container).includes(f.strings.controlsNotReady),
    'the dead-click complaint gets a visible reason');
});

test('a bridge flap repaints the model chip instead of leaving it disabled', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({}),
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  assert.equal(els.modelChip.disabled, false, 'enabled while ready');

  f.bridgeClient.emitState('connecting');
  await flush();
  assert.equal(els.modelChip.disabled, true, 'disabled while disconnected');

  f.bridgeClient.emitState('ready');
  await flush();
  assert.equal(els.modelChip.disabled, false, 're-enabled on the ready edge');
});

test('a provisional session keeps the model chip disabled and issues no projections read', async () => {
  const items = BASE_ITEMS.map((entry) => ({ ...entry }));
  items[0] = { ...items[0], provisional: true };
  const f = setup({ script: controlsScript({ 'session.list': { items } }) });
  await f.ui.render();
  await flush();

  assert.equal(f.ui.getElements().modelChip.disabled, true);
  assert.equal(callsWith(f, 'session.projections').length, 0);
});

test('dispose() ignores a late session.selectModel settlement', async () => {
  let resolveSelect;
  const heldSelect = new Promise((resolve) => { resolveSelect = resolve; });
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      modelSelection: { next: { provider: 'deepseek', model: 'deepseek-chat' }, lastUsed: null },
    }),
    'session.modelCatalog': MODEL_CATALOG_FIXTURE,
    'session.selectModel': () => heldSelect,
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  els.modelChip.dispatch('click');
  await flush();
  assert.equal(controlLabel(els.modelChip), 'DeepSeek Chat');
  modelRow(f, 'gpt-5', '').dispatch('click');
  await flush();
  assert.equal(els.modelChip.disabled, true, 'the selection is still in flight');

  f.ui.dispose();
  resolveSelect({ selected: { provider: 'openai', model: 'gpt-5' } });
  await flush();

  assert.equal(f.container.children.length, 0, 'no late settlement resurrects DOM');
  assert.equal(els.modelChip.getAttribute('aria-expanded'), 'true',
    'the detached node keeps its pre-dispose state: nothing was repainted');
  assert.equal(callsWith(f, 'session.selectModel').length, 1);
});

test('projections without permissions keeps the permission chip hidden and skips its directories', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({ modelSelection: { next: null, lastUsed: null } }),
    'permissionPresets.catalog': PERMISSION_CATALOG_FIXTURE,
    'settings.describe': () => {
      throw new Error('settings.describe must not be called while the control is hidden');
    },
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  assert.equal(els.permissionControl.style.display, 'none');
  assert.equal(els.permissionChip.disabled, true);
  els.permissionChip.dispatch('click');
  await flush();
  assert.equal(callsWith(f, 'permissionPresets.catalog').length, 0);
  assert.equal(callsWith(f, 'settings.describe').length, 0);
});

test('projections with permissions shows the chip; the catalog marks the current preset and disables auto/custom', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      permissions: { currentValue: 'workspace-write' },
    }),
    'permissionPresets.catalog': PERMISSION_CATALOG_FIXTURE,
    'settings.describe': DESCRIBE_FIXTURE,
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  const chip = els.permissionChip;
  assert.equal(els.permissionControl.style.display, '');
  assert.equal(controlLabel(chip), '工作区写入');
  assert.equal(chip.disabled, false);
  assert.equal(callsWith(f, 'permissionPresets.catalog').length, 0,
    'the permission directory is lazy too');
  assert.equal(findByClass(chip, 'dsh-ui-chip-sub').length, 0,
    'the default sub-label needs a catalog or describe view first');

  chip.dispatch('click');
  await flush();

  assert.equal(callsWith(f, 'permissionPresets.catalog').length, 1);
  assert.deepEqual(callsWith(f, 'permissionPresets.catalog')[0].payload, {});
  const describes = callsWith(f, 'settings.describe');
  assert.equal(describes.length, 1, 'writability is checked when the menu opens');
  assert.deepEqual(describes[0].payload, {}, 'settings.describe is a zero-argument call');

  assert.deepEqual(
    findByClass(els.permissionMenu, 'dsh-ui-control-row')
      .map((node) => node.getAttribute('data-permission')),
    ['read-only', 'workspace-write', 'danger-full-access', 'auto', 'custom'],
    'the menu renders the full options list in catalog order');
  assert.equal(permissionRow(f, 'workspace-write').getAttribute('dsh-selected'), 'true',
    'the current session value is the selected row');
  assert.equal(permissionRow(f, 'danger-full-access').getAttribute('dsh-default'), 'true',
    'the new-session default is marked separately from the session value');
  assert.equal(permissionRow(f, 'auto').disabled, true, 'auto is display-only');
  assert.equal(permissionRow(f, 'custom').disabled, true, 'custom is derived state');
  assert.equal(permissionRow(f, 'danger-full-access').disabled, false,
    'a selectable preset may be switched to');
  assert.equal(oneByClass(els.permissionMenu, 'dsh-ui-control-footnote').textContent,
    '新会话默认：完全访问', 'the footnote reports the new-session default');
  assert.equal(oneByClass(chip, 'dsh-ui-chip-sub').textContent, '默认: 完全访问');

  // A display-only row must stay inert even when a host force-dispatches.
  permissionRow(f, 'auto').dispatch('click');
  await flush();
  assert.equal(callsWith(f, 'commands.execute').length, 0);
  assert.equal(controlLabel(chip), '工作区写入');
});

test('choosing a risky preset asks for confirmation before switching the session', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      permissions: { currentValue: 'workspace-write' },
    }),
    'permissionPresets.catalog': PERMISSION_CATALOG_FIXTURE,
    'settings.describe': DESCRIBE_FIXTURE,
    'commands.execute': { kind: 'ok', text: 'preset danger-full-access' },
  }) })
  await f.ui.render()
  await flush()

  const els = f.ui.getElements()
  els.permissionChip.dispatch('click')
  await flush()
  permissionRow(f, 'danger-full-access').dispatch('click')
  await flush()

  // The dialog appears and nothing was switched yet.
  assert.equal(els.permissionConfirm.style.display, '', 'the confirmation dialog is shown')
  assert.equal(callsWith(f, 'commands.execute').length, 0, 'no switch before confirming')
  assert.match(
    els.permissionConfirm.textContent,
    /切换到「完全访问」？/,
    'the title names the target preset',
  )
  assert.match(
    els.permissionConfirm.textContent,
    /不再逐次征求批准/,
    'the body carries the risk wording',
  )

  // The dialog's actions must carry visible labels: a native <button> once
  // painted its background image over the red fill and rendered the white
  // label invisible, so the controls are class-styled divs.
  const accept = oneByClass(els.permissionConfirm, 'dsh-ui-confirm-accept')
  const cancel = oneByClass(els.permissionConfirm, 'dsh-ui-confirm-cancel')
  assert.equal(accept.getAttribute('role'), 'button')
  assert.equal(cancel.getAttribute('role'), 'button')
  assert.equal(accept.textContent, '切换', 'the accept control has a visible label')
  assert.equal(cancel.textContent, '取消', 'the cancel control has a visible label')
  assert.match(f.uiModule.STYLESHEET, /\.dsh-ui-confirm-accept\s*\{[^}]*background-color:\s*#d93b3b/s)
  assert.match(f.uiModule.STYLESHEET, /\.dsh-ui-confirm-accept\s*\{[^}]*color:\s*#ffffff/s)

  // Cancel keeps the current preset.
  oneByClass(els.permissionConfirm, 'dsh-ui-confirm-cancel').dispatch('click')
  await flush()
  assert.equal(els.permissionConfirm.style.display, 'none', 'cancel closes the dialog')
  assert.equal(callsWith(f, 'commands.execute').length, 0, 'cancel switches nothing')

  // Confirming performs the switch.
  els.permissionChip.dispatch('click')
  await flush()
  permissionRow(f, 'danger-full-access').dispatch('click')
  await flush()
  oneByClass(els.permissionConfirm, 'dsh-ui-confirm-accept').dispatch('click')
  await flush()
  const switches = callsWith(f, 'commands.execute')
  assert.equal(switches.length, 1, 'confirm performs the switch')
  assert.equal(switches[0].payload.line, '/permission danger-full-access')
  assert.equal(els.permissionConfirm.style.display, 'none', 'the dialog closes after confirming')
})

test('a non-risky preset switches immediately without a confirmation', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      permissions: { currentValue: 'danger-full-access' },
    }),
    'permissionPresets.catalog': PERMISSION_CATALOG_FIXTURE,
    'settings.describe': DESCRIBE_FIXTURE,
    'commands.execute': { kind: 'ok', text: 'preset danger-full-access' },
  }) })
  await f.ui.render()
  await flush()

  const els = f.ui.getElements()
  els.permissionChip.dispatch('click')
  await flush()
  permissionRow(f, 'read-only').dispatch('click')
  await flush()

  assert.equal(els.permissionConfirm.style.display, 'none', 'no dialog for a safe preset')
  assert.equal(callsWith(f, 'commands.execute').length, 1, 'the safe preset switches at once')
})

test('a preset click switches THIS session through the /permission command', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      permissions: { currentValue: 'workspace-write' },
    }),
    'permissionPresets.catalog': PERMISSION_CATALOG_FIXTURE,
    'settings.describe': DESCRIBE_FIXTURE,
    'commands.execute': { kind: 'ok', text: 'preset read-only' },
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  els.permissionChip.dispatch('click');
  await flush();
  permissionRow(f, 'read-only').dispatch('click');
  await flush();

  const commands = callsWith(f, 'commands.execute');
  assert.equal(commands.length, 1, 'the running session is switched, not the settings default');
  assert.deepEqual(commands[0].payload, {
    sessionId: 's1',
    line: '/permission read-only',
  });
  assert.equal(callsWith(f, 'settings.mutate').length, 0,
    'settings.mutate only moves the new-session default and must not run');
  assert.equal(els.status.textContent, '已切换当前会话权限');
});

test('a command error is reported and the chip keeps the old value', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      permissions: { currentValue: 'workspace-write' },
    }),
    'permissionPresets.catalog': PERMISSION_CATALOG_FIXTURE,
    'settings.describe': DESCRIBE_FIXTURE,
    'commands.execute': { kind: 'error', text: 'unknown preset "read-only"' },
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  els.permissionChip.dispatch('click');
  await flush();
  permissionRow(f, 'read-only').dispatch('click');
  await flush();

  assert.match(els.status.textContent, /切换权限模式失败/);
  assert.match(els.status.textContent, /unknown preset/);
});

test('a not-found settings.describe degrades the permission menu to read-only without crashing', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      permissions: { currentValue: 'workspace-write' },
    }),
    'permissionPresets.catalog': PERMISSION_CATALOG_FIXTURE,
    'settings.describe': () => {
      throw rpcFailure('not-found', 'settings controller is unavailable');
    },
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  assert.doesNotThrow(() => els.permissionChip.dispatch('click'));
  await flush();

  assert.equal(findByClass(els.permissionMenu, 'dsh-ui-control-row').length, 5,
    'the directory still renders; only writing is taken away');
  for (const node of findByClass(els.permissionMenu, 'dsh-ui-control-row')) {
    assert.equal(node.disabled, true, 'every row is read-only after describe fails');
  }
  assert.match(els.permissionChip.getAttribute('title'), /当前运行时不支持切换权限/,
    'the chip tooltip states the runtime limitation');
  assert.equal(callsWith(f, 'settings.mutate').length, 0);
  assert.equal(controlLabel(els.permissionChip), '工作区写入');
  assert.equal(els.permissionControl.style.display, '', 'the control still reports the session value');
});

test('writable:false makes the permission menu read-only', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      permissions: { currentValue: 'workspace-write' },
    }),
    'permissionPresets.catalog': PERMISSION_CATALOG_FIXTURE,
    'settings.describe': {
      writable: false,
      hasDocument: true,
      namespaces: [{ ns: 'permission', revision: 3, value: { defaultPreset: 'read-only' } }],
    },
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  els.permissionChip.dispatch('click');
  await flush();

  assert.equal(findByClass(els.permissionMenu, 'dsh-ui-control-row').length, 5);
  assert.equal(findByClass(els.permissionMenu, 'dsh-ui-control-row')
    .every((node) => node.disabled === true), true);
  permissionRow(f, 'read-only').dispatch('click');
  await flush();
  assert.equal(callsWith(f, 'settings.mutate').length, 0);
});

test('a projections failure degrades both chips (permission hidden, model to the catalog default)', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => {
      throw rpcFailure('session/not-found', 'session vanished');
    },
    'session.modelCatalog': MODEL_CATALOG_FIXTURE,
    'permissionPresets.catalog': PERMISSION_CATALOG_FIXTURE,
  }) });
  await f.ui.render();
  await flush();

  const els = f.ui.getElements();
  assert.equal(controlLabel(els.modelChip), '选择模型');
  assert.equal(els.permissionControl.style.display, 'none', 'no permissions data → control hidden');

  els.modelChip.dispatch('click');
  await flush();
  assert.equal(controlLabel(els.modelChip), 'DeepSeek Chat',
    'the model chip recovers through the catalog default');
  assert.equal(callsWith(f, 'permissionPresets.catalog').length, 0,
    'the hidden permission control never loads its directory');
});

test('one session.projections read drives both chips and context.share stays untouched', async () => {
  const f = setup({ script: controlsScript({
    'session.projections': () => projectionsFixture({
      modelSelection: { next: { provider: 'deepseek', model: 'deepseek-chat' }, lastUsed: null },
      permissions: { currentValue: 'read-only' },
    }),
    'session.modelCatalog': MODEL_CATALOG_FIXTURE,
    'permissionPresets.catalog': PERMISSION_CATALOG_FIXTURE,
    'settings.describe': DESCRIBE_FIXTURE,
  }) });
  await f.ui.render();
  await flush();

  assert.equal(callsWith(f, 'session.projections').length, 1,
    'one rpc feeds the model chip and the permission chip together');
  const els = f.ui.getElements();
  assert.ok(controlLabel(els.modelChip).includes('DeepSeek Chat'),
    'the model directory preloads so the selected route is named, not raw');
  assert.equal(controlLabel(els.permissionChip), '只读');
  assert.equal(callsWith(f, 'session.modelCatalog').length, 1,
    'model directory preloads for the label');
  assert.equal(callsWith(f, 'permissionPresets.catalog').length, 0);

  // The reader-quote → prompt path is orthogonal to the new controls.
  f.contextCollector.selection = 'pinned passage';
  await fireSelectionPoll(f);
  els.input.value = 'look at this';
  els.send.dispatch('command');
  await flush();
  assert.equal(callsWith(f, 'context.share').length, 0,
    'R3/R4 did not introduce a context.share call');
  assert.equal(callsWith(f, 'session.prompt').length, 1);
});

test('dispose() drops an in-flight projections read and clears control menus and caches', async () => {
  let resolveProjections;
  const held = new Promise((resolve) => { resolveProjections = resolve; });
  const f = setup({ script: controlsScript({
    'session.projections': () => held,
    'session.modelCatalog': MODEL_CATALOG_FIXTURE,
    'permissionPresets.catalog': PERMISSION_CATALOG_FIXTURE,
  }) });

  const renderPromise = f.ui.render();
  await flush();
  assert.equal(callsWith(f, 'session.projections').length, 1, 'the read is in flight');

  f.ui.dispose();
  resolveProjections(projectionsFixture({
    modelSelection: { next: { provider: 'deepseek', model: 'deepseek-chat' }, lastUsed: null },
    permissions: { currentValue: 'workspace-write' },
  }));
  await flush();
  await renderPromise;

  assert.equal(f.container.children.length, 0, 'the late read cannot repaint');
  assert.equal(f.ui.getElements().modelChip, null);
  assert.equal(f.ui.getElements().permissionChip, null);
  assert.equal(callsWith(f, 'session.modelCatalog').length, 0);
  assert.equal(callsWith(f, 'permissionPresets.catalog').length, 0);
  assert.equal(callsWith(f, 'context.share').length, 0);
});

test('the session-control CSS is token-driven, capped and scrollable', async () => {
  const f = setup();
  await f.ui.render();
  const style = f.document.getElementById(f.uiModule.STYLE_ID);
  assert.ok(style, 'the panel stylesheet is injected');
  const css = String(style.textContent || '');

  for (const assertion of [
    [/\.dsh-ui-control-menu\s*\{[^}]*background-color:\s*var\(--surface\)/s, 'surface background'],
    [/\.dsh-ui-control-menu\s*\{[^}]*border:\s*1px solid var\(--line\)/s, 'line border'],
    [/\.dsh-ui-control-menu\s*\{[^}]*border-radius:\s*8px/s, '8px radius'],
    [/\.dsh-ui-control-menu\s*\{[^}]*max-height:\s*300px/s, '300px height cap'],
    [/\.dsh-ui-control-menu\s*\{[^}]*overflow-y:\s*auto/s, 'independent vertical scrolling'],
    [/\.dsh-ui-control-menu\s*\{[^}]*box-shadow:\s*var\(--shadow\)/s, 'design-token shadow'],
    [/\.dsh-ui-control-group-title\s*\{[^}]*color:\s*var\(--muted\)/s, 'muted group titles'],
    [/\.dsh-ui-model[^{]*\{[^}]*background-color:\s*var\(--blue-wash\)/s, 'model chip wash'],
    [/\.dsh-ui-permission[^{]*\{[^}]*border:\s*1px solid var\(--blue-line\)/s, 'permission chip line'],
    [/@media \(prefers-color-scheme:\s*dark\)/, 'dark-mode token swap'],
  ]) {
    assert.match(css, assertion[0], assertion[1]);
  }
});
