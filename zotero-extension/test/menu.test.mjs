/**
 * Unit tests for `src/menu.js` — the Zotero menubar controller.
 *
 * The controller is deliberately pure: every piece of host behaviour arrives
 * through injected callbacks (`getBridgeState`, `isEnabled`, `setEnabled`,
 * `getDiscoveredUrl`, `openPanel`) plus a strings object, and element creation
 * goes through the injected `document`. It never references `Zotero`, so these
 * tests drive it with a minimal fake document/window — plain objects exposing
 * only what the controller touches: `appendChild`, `removeChild`,
 * `addEventListener`, `removeEventListener`, `children`, `style`, `disabled`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { loadScriptContext } from './load-script.mjs';

// ---------------------------------------------------------------------------
// Minimal fake DOM
// ---------------------------------------------------------------------------

class FakeElement {
  constructor(document, tag) {
    this.ownerDocument = document;
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.style = {};
    this.disabled = false;
    this.listeners = new Map();
    this.textContent = '';
    // XUL reflects `label` (menuitem) and `value` (label) as properties; the
    // fake mirrors that so tests can read either the property or the attribute.
    this.label = '';
    this.value = '';
    this.id = '';
  }

  setAttribute(name, raw) {
    const text = String(raw);
    this.attributes.set(name, text);
    if (name === 'label') this.label = text;
    if (name === 'value') this.value = text;
    if (name === 'id') {
      this.id = text;
      if (this.ownerDocument) this.ownerDocument._ids.set(text, this);
    }
    if (name === 'disabled') this.disabled = text !== 'false' && text !== '0';
    if (name === 'class') this.className = text;
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
    if (name === 'label') this.label = '';
    if (name === 'value') this.value = '';
  }

  appendChild(child) {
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

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }

  removeEventListener(type, handler) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(handler);
    if (index !== -1) list.splice(index, 1);
  }

  dispatch(type, event = {}) {
    const list = this.listeners.has(type) ? [...this.listeners.get(type)] : [];
    for (const handler of list) handler({ type, target: this, ...event });
  }
}

class FakeDocument {
  constructor() {
    this._ids = new Map();
    this.created = [];
  }

  createElement(tag) {
    const element = new FakeElement(this, tag);
    this.created.push(element);
    return element;
  }

  getElementById(id) {
    return this._ids.get(id) || null;
  }

  querySelector(selector) {
    return typeof selector === 'string' && selector.startsWith('#')
      ? this.getElementById(selector.slice(1))
      : null;
  }

  getElementsByTagName(tag) {
    const name = String(tag).toLowerCase();
    return this.created.filter((element) => element.tagName.toLowerCase() === name);
  }
}

/** A fake Zotero-like window whose document carries a `main-menubar`. */
function makeWindow() {
  const document = new FakeDocument();
  const menubar = document.createElement('menubar');
  document._ids.set('main-menubar', menubar);
  menubar.setAttribute('id', 'main-menubar');
  return { document, menubar };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * Build a controller over mutable status + a fake window.
 * `status` is mutated by tests to simulate live bridge transitions.
 */
function setup({
  strings,
  state = 'idle',
  enabled = true,
  discoveredUrl,
  panelVisible = false,
} = {}) {
  const { ns } = loadScriptContext('menu.js', { protocol: false });
  const status = { state, enabled, discoveredUrl, panelVisible };
  const calls = { setEnabled: [], openPanel: [], togglePanel: [] };
  const controller = ns.menu.createMenuController({
    strings: strings ?? ns.menu.STRINGS.en,
    getBridgeState: () => status.state,
    isEnabled: () => status.enabled,
    setEnabled: (value) => {
      calls.setEnabled.push(value);
      status.enabled = value;
    },
    getDiscoveredUrl: () => status.discoveredUrl,
    openPanel: (url) => {
      calls.openPanel.push(url);
    },
    // Simulates bootstrap's wiring to the panel shell: toggling flips the
    // observable state, exactly as shell.setVisible() + onToggleVisible do.
    isPanelVisible: () => status.panelVisible,
    togglePanel: () => {
      calls.togglePanel.push(true);
      status.panelVisible = !status.panelVisible;
    },
  });
  return { ns, controller, status, calls, win: makeWindow() };
}

/**
 * Navigate the mounted menu DOM: popup → the six contract children, then the
 * status row's dot / text / detail labels.
 */
function structure(record) {
  const popup = record.menu.children[0];
  const [statusRow, separator1, toggle, separator2, panel, panelToggle] = popup.children;
  const statusLine = statusRow.children[0];
  return {
    menu: record.menu,
    popup,
    statusRow,
    toggle,
    panel,
    panelToggle,
    separators: [separator1, separator2],
    dot: statusLine.children[0],
    text: statusLine.children[1],
    detail: statusRow.children[1],
  };
}

// ---------------------------------------------------------------------------
// 1. mount() structure
// ---------------------------------------------------------------------------

test('mount() appends a dsh-zotero menu to the menubar with six popup children', () => {
  const { controller, win, ns } = setup();
  const record = controller.mount(win);
  assert.ok(record, 'mount should return the per-window record');
  assert.equal(win.menubar.children.length, 1, 'menu must be appended to main-menubar');

  const menu = win.menubar.children[0];
  assert.equal(menu.tagName, 'MENU');
  assert.equal(menu.getAttribute('label'), 'dsh-zotero');
  assert.equal(menu.getAttribute('label'), ns.menu.STRINGS.en.menuTitle);

  const dom = structure(record);
  assert.equal(dom.popup.tagName, 'MENUPOPUP');
  assert.equal(
    dom.popup.children.length,
    6,
    'contract: status, separator, toggle, separator, openPanel, panelToggle',
  );
  assert.equal(dom.statusRow.tagName, 'VBOX', 'status is one display-only row');
  assert.equal(dom.statusRow.getAttribute('disabled'), 'true', 'status row is disabled');
  assert.equal(dom.statusRow.style.pointerEvents, 'none', 'status row is non-clickable');
  assert.equal(dom.separators[0].tagName, 'MENUSEPARATOR');
  assert.equal(dom.toggle.tagName, 'MENUITEM');
  assert.equal(dom.separators[1].tagName, 'MENUSEPARATOR');
  assert.equal(dom.panel.tagName, 'MENUITEM');
  assert.equal(dom.panelToggle.tagName, 'MENUITEM',
    'panel-visibility row sits immediately after the open-panel row');
});

test('mount() is idempotent per window and refresh() updates every mounted window', () => {
  const { controller, status, win } = setup({ state: 'ready' });
  const first = controller.mount(win);
  const second = controller.mount(win);
  assert.equal(first, second, 'second mount returns the same record');
  assert.equal(win.menubar.children.length, 1, 'no duplicate menubar entries');

  const secondWindow = makeWindow();
  const secondRecord = controller.mount(secondWindow);
  assert.equal(secondWindow.menubar.children.length, 1);

  status.state = 'paused';
  controller.refresh();
  assert.equal(structure(first).text.value, 'Paused');
  assert.equal(structure(secondRecord).text.value, 'Paused');
});

// ---------------------------------------------------------------------------
// 2. refresh() state mapping
// ---------------------------------------------------------------------------

test('refresh() maps every bridge state onto the correct status label', () => {
  const { controller, status, win } = setup({
    state: 'idle',
    enabled: false,
    discoveredUrl: 'ws://127.0.0.1:59025/zotero/bridge',
  });
  const dom = structure(controller.mount(win));

  const expectStatus = (state, expectedText) => {
    status.state = state;
    controller.refresh();
    assert.equal(dom.text.value, expectedText, `state ${state}`);
  };

  expectStatus('ready', 'Connected');
  assert.equal(dom.dot.value, '●');
  assert.equal(dom.dot.style.color, '#1a7f37', 'the ready dot is green');

  expectStatus('connecting', 'Connecting…');
  assert.equal(dom.dot.value, '○');
  expectStatus('authenticating', 'Connecting…');
  expectStatus('stopped', 'Not connected');
  expectStatus('idle', 'Not connected');
  expectStatus('paused', 'Paused');

  // Toggle label tracks isEnabled(): off → offer 启用连接.
  assert.equal(dom.toggle.label, 'Enable');
  status.enabled = true;
  controller.refresh();
  assert.equal(dom.toggle.label, 'Pause');
});

// ---------------------------------------------------------------------------
// 3. Toggle behaviour
// ---------------------------------------------------------------------------

test('clicking the toggle calls setEnabled(false) and flips the label; clicking again re-enables', () => {
  const { controller, calls, win } = setup({ enabled: true });
  const dom = structure(controller.mount(win));
  assert.equal(dom.toggle.label, 'Pause');

  dom.toggle.dispatch('command');
  assert.deepEqual(calls.setEnabled, [false]);
  assert.equal(dom.toggle.label, 'Enable', 'label flips to 启用连接/Enable');

  dom.toggle.dispatch('command');
  assert.deepEqual(calls.setEnabled, [false, true]);
  assert.equal(dom.toggle.label, 'Pause');
});

test('the toggle also works when the client starts paused', () => {
  const { controller, calls, win } = setup({ enabled: false, state: 'paused' });
  const dom = structure(controller.mount(win));
  assert.equal(dom.text.value, 'Paused');
  assert.equal(dom.toggle.label, 'Enable');

  dom.toggle.dispatch('command');
  assert.deepEqual(calls.setEnabled, [true]);
  assert.equal(dom.toggle.label, 'Pause');
});

// ---------------------------------------------------------------------------
// 4. unmount()
// ---------------------------------------------------------------------------

test('unmount() removes the menu and clears handlers; safe to repeat or to call for an unknown window', () => {
  const { controller, calls, win } = setup({ enabled: true });
  const record = controller.mount(win);
  const dom = structure(record);
  assert.equal(dom.toggle.listeners.get('command').length, 1);
  assert.equal(dom.panel.listeners.get('command').length, 1);
  assert.equal(dom.panelToggle.listeners.get('command').length, 1);

  controller.unmount(win);
  assert.equal(win.menubar.children.length, 0, 'menu removed from the menubar');
  assert.equal(dom.toggle.listeners.get('command').length, 0, 'toggle handler cleared');
  assert.equal(dom.panel.listeners.get('command').length, 0, 'panel handler cleared');
  assert.equal(dom.panelToggle.listeners.get('command').length, 0, 'panelToggle handler cleared');

  // Dispatching after unmount must be a no-op.
  dom.toggle.dispatch('command');
  assert.deepEqual(calls.setEnabled, [], 'stale handlers must not fire');

  assert.doesNotThrow(() => controller.unmount(win), 'second unmount is a no-op');
  assert.doesNotThrow(() => controller.unmount(makeWindow()), 'unknown window is a no-op');
  assert.doesNotThrow(() => controller.unmount(null));
});

test('unmount() does not throw when the menu was already detached from its parent', () => {
  const { controller, win } = setup();
  const record = controller.mount(win);
  win.menubar.removeChild(record.menu); // simulate a window torn down underneath us
  assert.doesNotThrow(() => controller.unmount(win));
  assert.equal(win.menubar.children.length, 0);
});

// ---------------------------------------------------------------------------
// 5. Localization
// ---------------------------------------------------------------------------

test('zh and en strings produce correctly localized labels', () => {
  const { ns } = loadScriptContext('menu.js', { protocol: false });

  const zhStatus = { state: 'ready', enabled: true, discoveredUrl: undefined };
  const zhCalls = { setEnabled: [], openPanel: [] };
  const zhController = ns.menu.createMenuController({
    strings: ns.menu.STRINGS.zh,
    getBridgeState: () => zhStatus.state,
    isEnabled: () => zhStatus.enabled,
    setEnabled: (value) => {
      zhCalls.setEnabled.push(value);
      zhStatus.enabled = value;
    },
    getDiscoveredUrl: () => zhStatus.discoveredUrl,
    openPanel: () => {},
  });
  const zhDom = structure(zhController.mount(makeWindow()));

  const en = setup({ state: 'ready', enabled: true });
  const enDom = structure(en.controller.mount(en.win));

  assert.equal(zhDom.text.value, '已连接');
  assert.equal(enDom.text.value, 'Connected');
  assert.equal(zhDom.toggle.label, '暂停连接');
  assert.equal(enDom.toggle.label, 'Pause');
  assert.equal(zhDom.panel.label, '打开 dsh 面板');
  assert.equal(enDom.panel.label, 'Open dsh panel');
  // Panel-visibility row: zh controller has no isPanelVisible dep → defaults
  // to hidden; setup() defaults panelVisible=false as well.
  assert.equal(zhDom.panelToggle.label, '显示助手面板');
  assert.equal(enDom.panelToggle.label, 'Show assistant panel');
  assert.equal(zhDom.detail.value, '未发现 dsh', 'detail uses the localized fallback');
  assert.equal(enDom.detail.value, 'No dsh found');

  zhStatus.state = 'paused';
  zhController.refresh();
  assert.equal(zhDom.text.value, '已暂停');
});

test('stringsForLocale picks Simplified Chinese for any zh* locale and English otherwise', () => {
  const { ns } = loadScriptContext('menu.js', { protocol: false });
  assert.equal(ns.menu.stringsForLocale('zh-CN'), ns.menu.STRINGS.zh);
  assert.equal(ns.menu.stringsForLocale('zh'), ns.menu.STRINGS.zh);
  assert.equal(ns.menu.stringsForLocale('zh-TW'), ns.menu.STRINGS.zh);
  assert.equal(ns.menu.stringsForLocale('en-US'), ns.menu.STRINGS.en);
  assert.equal(ns.menu.stringsForLocale('fr'), ns.menu.STRINGS.en);
  assert.equal(ns.menu.stringsForLocale(undefined), ns.menu.STRINGS.en);
});

// ---------------------------------------------------------------------------
// 6. Panel row + discovered URL
// ---------------------------------------------------------------------------

test('panel row is disabled with no discovery result and enabled once a ws URL arrives', () => {
  const { controller, status, calls, win } = setup({ discoveredUrl: undefined });
  const dom = structure(controller.mount(win));

  assert.equal(dom.panel.disabled, true, 'panel disabled when nothing was discovered');
  assert.equal(dom.panel.getAttribute('disabled'), 'true');
  dom.panel.dispatch('command');
  assert.deepEqual(calls.openPanel, [], 'disabled panel must not open anything');

  status.discoveredUrl = 'ws://127.0.0.1:59025/zotero/bridge';
  controller.refresh();
  assert.equal(dom.panel.disabled, false, 'panel enabled after discovery');
  assert.equal(dom.detail.value, 'ws://127.0.0.1:59025/zotero/bridge', 'detail line shows the bridge URL');

  dom.panel.dispatch('command');
  assert.deepEqual(calls.openPanel, ['http://127.0.0.1:59025']);
});

test('webUrlFromWsUrl derives the HTTP GUI origin and rejects unusable input', () => {
  const { ns } = loadScriptContext('menu.js', { protocol: false });
  const toWeb = ns.menu.webUrlFromWsUrl;
  assert.equal(toWeb('ws://127.0.0.1:59025/zotero/bridge'), 'http://127.0.0.1:59025');
  assert.equal(toWeb('ws://127.0.0.1:3080'), 'http://127.0.0.1:3080');
  assert.equal(toWeb('wss://127.0.0.1:443/zotero/bridge'), 'https://127.0.0.1:443');
  assert.equal(toWeb(undefined), undefined);
  assert.equal(toWeb(''), undefined);
  assert.equal(toWeb('not a url'), undefined);
});

// ---------------------------------------------------------------------------
// 7. Panel-visibility row (Task P6)
// ---------------------------------------------------------------------------

test('the panel-visibility row flips its label and calls togglePanel exactly once per click', () => {
  const { controller, calls, win } = setup({ panelVisible: false });
  const dom = structure(controller.mount(win));

  assert.equal(dom.panelToggle.label, 'Show assistant panel', 'hidden → offer to show');

  dom.panelToggle.dispatch('command');
  assert.equal(calls.togglePanel.length, 1, 'togglePanel called exactly once');
  assert.equal(dom.panelToggle.label, 'Hide assistant panel',
    'label re-read after the callback (bootstrap flips the shell)');

  dom.panelToggle.dispatch('command');
  assert.equal(calls.togglePanel.length, 2);
  assert.equal(dom.panelToggle.label, 'Show assistant panel');
});

test('zh strings label the panel row 显示助手面板 / 隐藏助手面板', () => {
  const { ns } = loadScriptContext('menu.js', { protocol: false });
  const status = { panelVisible: false };
  const calls = [];
  const controller = ns.menu.createMenuController({
    strings: ns.menu.STRINGS.zh,
    isPanelVisible: () => status.panelVisible,
    togglePanel: () => {
      calls.push(true);
      status.panelVisible = !status.panelVisible;
    },
  });
  const dom = structure(controller.mount(makeWindow()));

  assert.equal(dom.panelToggle.label, '显示助手面板');
  assert.equal(dom.panelToggle.getAttribute('label'), '显示助手面板');
  assert.equal(ns.menu.STRINGS.en.panelShow, 'Show assistant panel',
    'the two locales share the same key');
  assert.equal(ns.menu.STRINGS.en.panelHide, 'Hide assistant panel');

  dom.panelToggle.dispatch('command');
  assert.equal(calls.length, 1);
  assert.equal(dom.panelToggle.label, '隐藏助手面板');
});

test('the panel-visibility row is safe with no isPanelVisible / togglePanel deps', () => {
  const { ns } = loadScriptContext('menu.js', { protocol: false });
  const controller = ns.menu.createMenuController({
    strings: ns.menu.STRINGS.en,
    // deliberately omit both new deps
  });
  const dom = structure(controller.mount(makeWindow()));

  assert.equal(dom.panelToggle.label, 'Show assistant panel',
    'defaults to "hidden" so the first click shows the panel');
  assert.doesNotThrow(() => dom.panelToggle.dispatch('command'),
    'missing togglePanel must be a noop, not a throw');
  assert.equal(dom.panelToggle.listeners.get('command').length, 1);
});

// ---------------------------------------------------------------------------
// 8. Defensive mounting
// ---------------------------------------------------------------------------

test('mount() returns null when there is no window document or no menubar', () => {
  const { controller } = setup();
  assert.equal(controller.mount(null), null);
  assert.equal(controller.mount({}), null, 'window without a document');

  const documentOnly = new FakeDocument(); // no main-menubar registered
  assert.equal(controller.mount({ document: documentOnly }), null);
  assert.equal(documentOnly.created.length, 0, 'nothing created when mounting cannot proceed');
});
