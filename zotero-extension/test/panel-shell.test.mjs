/**
 * Unit tests for `src/panel-shell.js` — the docked assistant panel shell
 * (dsh-zotero Task P6).
 *
 * The shell is pure: every host behaviour arrives through injected callbacks
 * (`onToggleVisible`, `log`) plus a strings object, and all DOM work goes
 * through the injected document. It never references `Zotero`.
 *
 * The fake main window below mirrors the REAL Zotero 10 XUL skeleton read from
 * `D:\Zotero\app\omni.ja` → `chrome/content/zotero/zoteroPane.xhtml`:
 *
 *   <window id="main-window">          line 42   (no XHTML <head>)
 *     <menubar id="main-menubar">
 *     <hbox flex="1" id="browser">     line 1079  ← the dock parent
 *       <vbox id="appcontent" flex="1"> line 1080 (only child, 1080–1438)
 *         <stack id="zotero-pane-stack">
 *           <hbox>                     line 1085
 *             <deck id="tabs-deck">    line 1089
 *               <tab-content id="zotero-pane">  line 1090 (library tab only)
 *                 <hbox id="zotero-trees">
 *                   <box id="zotero-layout-switcher">
 *                     <item-pane id="zotero-item-pane">  line 1373
 *             <splitter id="zotero-context-splitter">    line 1379
 *             <box id="zotero-context-pane">             line 1394
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { loadScriptContext, runScriptInContext } from './load-script.mjs';

// ---------------------------------------------------------------------------
// Minimal fake DOM (plain objects; no jsdom)
// ---------------------------------------------------------------------------

class FakeElement {
  constructor(document, tag) {
    this.ownerDocument = document;
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.style = {};
    this.listeners = new Map();
    this.id = '';
    this.value = '';
    this.label = '';
    this.className = '';
    this.textContent = '';
    this.width = '';
    this.collapsed = false;
  }

  setAttribute(name, raw) {
    const text = String(raw);
    this.attributes.set(name, text);
    // XUL reflects these as properties; mirror that so tests can read either.
    if (name === 'id') this.id = text;
    if (name === 'value') this.value = text;
    if (name === 'label') this.label = text;
    if (name === 'class') this.className = text;
    if (name === 'width') this.width = text;
    if (name === 'collapsed') this.collapsed = text === 'true';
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
    if (name === 'label') this.label = '';
    if (name === 'collapsed') this.collapsed = false;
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
    // Zotero's `<window id="main-window">` (zoteroPane.xhtml lines 42–57)
    // has NO XHTML <head>, so the default is null — the shell must fall back
    // to documentElement, exactly like Zotero's own virtualized-table.js.
    this.head = null;
    this.documentElement = new FakeElement(this, 'window');
    this.children = [this.documentElement];
    this.created = [];
    // Real documents accept document-level listeners; the splitter drag relies
    // on them, so the fake has to offer the same surface.
    this.listeners = new Map();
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

  createElement(tag) {
    const element = new FakeElement(this, tag);
    this.created.push(element);
    return element;
  }

  createXULElement(tag) {
    return this.createElement(tag);
  }

  createElementNS(_namespace, tag) {
    return this.createElement(tag);
  }

  /** Real getElementById searches the live tree, never detached nodes. */
  getElementById(id) {
    let match = null;
    const walk = (node) => {
      if (match) return;
      if (node.attributes.get('id') === id) {
        match = node;
        return;
      }
      for (const child of node.children) walk(child);
    };
    walk(this.documentElement);
    return match;
  }
}

/**
 * Build a fake Zotero main window carrying the real XUL skeleton (ids from
 * `zoteroPane.xhtml`). `window` is the object passed to mount()/unmount().
 */
function makeMainWindow() {
  const document = new FakeDocument();
  const root = document.documentElement;

  const menubar = document.createElement('menubar');
  menubar.setAttribute('id', 'main-menubar');
  root.appendChild(menubar);

  const browser = document.createElement('hbox');
  browser.setAttribute('id', 'browser');
  browser.setAttribute('flex', '1');
  root.appendChild(browser);

  const appcontent = document.createElement('vbox');
  appcontent.setAttribute('id', 'appcontent');
  appcontent.setAttribute('flex', '1');
  browser.appendChild(appcontent);

  const stack = document.createElement('stack');
  stack.setAttribute('id', 'zotero-pane-stack');
  stack.setAttribute('flex', '1');
  appcontent.appendChild(stack);

  const contentHbox = document.createElement('hbox');
  stack.appendChild(contentHbox);

  const tabCover = document.createElement('div');
  contentHbox.appendChild(tabCover);

  const tabsDeck = document.createElement('deck');
  tabsDeck.setAttribute('id', 'tabs-deck');
  contentHbox.appendChild(tabsDeck);

  const tabContent = document.createElement('tab-content');
  tabContent.setAttribute('id', 'zotero-pane');
  tabsDeck.appendChild(tabContent);

  const trees = document.createElement('hbox');
  trees.setAttribute('id', 'zotero-trees');
  tabContent.appendChild(trees);

  const layoutSwitcher = document.createElement('box');
  layoutSwitcher.setAttribute('id', 'zotero-layout-switcher');
  layoutSwitcher.setAttribute('orient', 'horizontal');
  trees.appendChild(layoutSwitcher);

  const itemPane = document.createElement('item-pane');
  itemPane.setAttribute('id', 'zotero-item-pane');
  layoutSwitcher.appendChild(itemPane);

  const contextSplitter = document.createElement('splitter');
  contextSplitter.setAttribute('id', 'zotero-context-splitter');
  contentHbox.appendChild(contextSplitter);

  const contextPane = document.createElement('box');
  contextPane.setAttribute('id', 'zotero-context-pane');
  contextPane.setAttribute('collapsed', 'true');
  contentHbox.appendChild(contextPane);

  return {
    window: { document },
    document,
    root,
    menubar,
    browser,
    appcontent,
    stack,
    contentHbox,
    tabsDeck,
    itemPane,
    contextPane,
  };
}

/** Give a document an XHTML `<head>` (the XHTML-dialog variant). */
function attachHead(win) {
  const head = win.document.createElement('head');
  win.document.head = head;
  win.document.documentElement.appendChild(head);
  return head;
}

/** Collect every element with the given id below `root` (tree walk). */
function collectById(root, id) {
  const found = [];
  const walk = (node) => {
    if (node.attributes.get('id') === id) found.push(node);
    for (const child of node.children) walk(child);
  };
  walk(root);
  return found;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Load menu.js + panel-shell.js in one vm context (shared DSHZotero ns). */
function loadNs() {
  const { ns, ctx } = loadScriptContext('menu.js', { protocol: false });
  runScriptInContext(ctx, 'panel-shell.js');
  return ns;
}

/**
 * Build a shell with recording defaults. `toggles` collects every
 * `(window, bool)` the shell reports; `logs` collects diagnostics.
 */
function createShell(ns, { strings, onToggleVisible, log } = {}) {
  const toggles = [];
  const logs = [];
  const shell = ns.panelShell.createPanelShell({
    strings: strings ?? ns.menu.STRINGS.en,
    onToggleVisible: onToggleVisible ?? ((win, visible) => toggles.push([win, visible])),
    log: log ?? ((message) => logs.push(String(message))),
  });
  return { shell, toggles, logs };
}

// ---------------------------------------------------------------------------
// 1. mount() structure + docking point
// ---------------------------------------------------------------------------

test('mount() appends splitter + panel as the last children of #browser', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();

  const record = shell.mount(win);
  assert.ok(record, 'mount returns the per-window record');

  // The dock parent is #browser — NOT #zotero-item-pane (per-tab) and NOT
  // the unnamed #zotero-pane-stack > hbox (covered by the busy overlay).
  assert.equal(record.dockParent, win.browser);
  assert.equal(win.browser.children.length, 3, 'appcontent, splitter, panel');
  assert.equal(win.browser.children[0], win.appcontent, 'existing content untouched');
  assert.equal(win.browser.children.at(-1), record.panel, 'panel is the LAST child');

  const [splitter, panel] = win.browser.children.slice(1);
  assert.equal(record.splitter, splitter);
  assert.equal(record.panel, panel);

  assert.equal(splitter.tagName, 'SPLITTER');
  assert.equal(splitter.getAttribute('id'), 'dsh-zotero-panel-splitter');
  assert.equal(splitter.getAttribute('orient'), 'horizontal');
  // resizebefore=none + resizeafter=sibling resizes ONLY our panel; the
  // flex=1 #appcontent absorbs the difference (Gecko's tested splitter-after
  // pattern in layout/xul/test/test_splitter_sibling.xhtml).
  assert.equal(splitter.getAttribute('resizebefore'), 'none');
  // Native resize is OFF: the panel is pinned with inline width/min/max, so a
  // Gecko splitter drag would be clamped and look dead. `beginDrag` in the
  // shell performs the resize instead.
  assert.equal(splitter.getAttribute('resizeafter'), 'none');

  assert.equal(panel.tagName, 'VBOX');
  assert.equal(panel.getAttribute('id'), 'dsh-zotero-panel');
  assert.equal(panel.getAttribute('class'), 'dsh-zotero-panel');
  assert.equal(panel.getAttribute('flex'), '0', 'width-based box, like Zotero item pane');
  assert.equal(panel.getAttribute('width'), '360');
  assert.equal(panel.getAttribute('minwidth'), '240');
  assert.equal(panel.getAttribute('dsh-width'), '360');
  assert.equal(panel.parentNode, win.browser);

  // The info pane is scoped to the library tab; the panel must not go there.
  assert.equal(win.itemPane.children.length, 0, 'info pane left untouched');
});

test('mount() opens the panel at 25% of the dock area when nothing was persisted', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();
  win.browser.getBoundingClientRect = () => ({ x: 0, y: 0, width: 1600, height: 900 });

  const record = shell.mount(win);
  assert.equal(record.panel.getAttribute('width'), '400', '1600 * 0.25');
  assert.equal(record.panel.getAttribute('dsh-width'), '400');
});

test('mount() keeps a persisted drag width instead of the 25% default', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();
  win.browser.getBoundingClientRect = () => ({ x: 0, y: 0, width: 1600, height: 900 });
  win.document.documentElement.attributes.set('dsh-zotero-panel-width', '720');

  const record = shell.mount(win);
  assert.equal(record.panel.getAttribute('width'), '720', 'the user drag wins over the default');
});

test('mount() pins the width as an inline width/min/max triple so XUL cannot drift it', () => {
  // The `width` attribute alone is not authoritative in a XUL box (measured:
  // attribute 384px, layout 240px, later 669px), while `max-width` clamped the
  // panel exactly, so the intended width is pinned inline.
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();
  win.browser.getBoundingClientRect = () => ({ x: 0, y: 0, width: 1600, height: 900 });

  const record = shell.mount(win);
  assert.equal(record.panel.style.width, '400px');
  assert.equal(record.panel.style.minWidth, '400px');
  assert.equal(record.panel.style.maxWidth, '400px');
});

test('mount() ignores a saved width that is just the CSS minimum', () => {
  // Gecko reports the CSS minimum when it failed to apply the attribute, so a
  // saved 240px is not a real user choice and must not stick.
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();
  win.browser.getBoundingClientRect = () => ({ x: 0, y: 0, width: 1600, height: 900 });
  win.document.documentElement.attributes.set('dsh-zotero-panel-width', '240');

  const record = shell.mount(win);
  assert.equal(record.panel.getAttribute('width'), '400', 'the 25% default is used instead');
});

test('dragging the splitter resizes the pinned panel', () => {
  // The native splitter resize is disabled, so the shell must move the width
  // itself — a pinned max-width would otherwise refuse to grow.
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();
  win.browser.getBoundingClientRect = () => ({ x: 0, y: 0, width: 1600, height: 900 });

  const record = shell.mount(win);
  assert.equal(record.panel.style.width, '400px');

  // Press the grip at x=800, then drag LEFT by 200px → the panel grows.
  record.splitter.dispatch('mousedown', { screenX: 800 });
  win.document.dispatch('mousemove', { screenX: 600 });
  win.document.dispatch('mouseup', { screenX: 600 });

  assert.equal(record.panel.getAttribute('width'), '600', 'drag left widens the panel');
  assert.equal(record.panel.style.width, '600px', 'the pin follows the drag');
  assert.equal(record.panel.style.maxWidth, '600px');

  // And right again, but never below the CSS minimum.
  record.splitter.dispatch('mousedown', { screenX: 800 });
  win.document.dispatch('mousemove', { screenX: 1600 });
  win.document.dispatch('mouseup', { screenX: 1600 });
  assert.equal(record.panel.getAttribute('width'), '240', 'clamped at the CSS minimum');
});

test('mount() recovers when the host detaches the panel nodes after an early mount', () => {
  const ns = loadNs();
  const { shell, logs } = createShell(ns);
  const win = makeMainWindow();

  // The early mount (startup step 5, before uiReady) succeeds and records.
  const first = shell.mount(win);
  assert.ok(first, 'early mount succeeds');
  assert.equal(first.panel.parentNode, win.browser);

  // Zotero finishes constructing its main-window XUL after uiReady and drops
  // dynamically appended children; the Map now holds a stale record.
  win.browser.removeChild(first.splitter);
  win.browser.removeChild(first.panel);
  assert.equal(first.panel.parentNode, null);

  // The post-uiReady retry must validate liveness, not trust the Map.
  const second = shell.mount(win);
  assert.ok(second, 'retry remounts');
  assert.notEqual(second.panel, first.panel, 'fresh nodes, not the detached ones');
  assert.notEqual(second.splitter, first.splitter);
  assert.equal(second.panel.parentNode, win.browser);
  assert.equal(second.splitter.parentNode, win.browser);
  assert.equal(shell.isVisible(win), true, 'live panel reports visible');
  assert.ok(logs.some((line) => line.includes('detached')), 'recovery is logged');
});

test('mount() stays idempotent while the nodes remain attached', () => {
  const ns = loadNs();
  const { shell, logs } = createShell(ns);
  const win = makeMainWindow();
  const first = shell.mount(win);
  const second = shell.mount(win);
  assert.equal(second, first, 'same record while attached');
  assert.equal(
    win.browser.children.filter((child) => child.getAttribute('id') === 'dsh-zotero-panel').length,
    1,
    'no duplicate panel',
  );
  assert.ok(!logs.some((line) => line.includes('detached')));
});

test('isVisible()/getBody() refuse to speak for a detached record', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();
  const record = shell.mount(win);
  win.browser.removeChild(record.panel);
  win.browser.removeChild(record.splitter);
  assert.equal(shell.isVisible(win), false, 'orphan is not "shown"');
  assert.equal(shell.getBody(win), null, 'panel-ui must not mount into an orphan');
  assert.equal(shell.setVisible(win, false), false, 'toggle cannot act on an orphan');
});

test('mount() builds a header (whale + title + ×) and a body with a placeholder label', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const record = shell.mount(makeMainWindow());

  const panel = record.panel;
  assert.equal(panel.children.length, 2, 'header + body');
  const [header, body] = panel.children;

  assert.equal(header.tagName, 'HBOX');
  assert.equal(header.getAttribute('class'), 'dsh-zotero-panel-header');
  assert.equal(header.children.length, 4, 'whale, title, flexible spacer, close button');
  const [whale, title, spacer, close] = header.children;

  // The dsh whale anchors the header to the product identity.
  assert.equal(whale.tagName, 'IMAGE');
  assert.equal(whale.getAttribute('class'), 'dsh-zotero-panel-whale');
  const whaleSrc = whale.getAttribute('src');
  assert.ok(String(whaleSrc).startsWith('data:image/png;base64,'),
    'the header whale must be an inlined data URI (chrome:// and resource:// both fail on this host)');
  assert.ok(String(whaleSrc).length > 10000, 'the full PNG must be inlined');

  assert.equal(title.tagName, 'LABEL');
  assert.equal(title.getAttribute('class'), 'dsh-zotero-panel-title');
  assert.equal(title.getAttribute('value'), 'dsh Assistant');
  assert.equal(title.value, 'dsh Assistant');

  assert.equal(spacer.tagName, 'SPACER');
  assert.equal(spacer.getAttribute('flex'), '1', 'pushes the close button right');

  assert.equal(close.tagName, 'TOOLBARBUTTON');
  assert.equal(close.getAttribute('class'), 'dsh-zotero-panel-close');
  assert.equal(close.getAttribute('label'), '×');
  assert.equal(close.getAttribute('tooltiptext'), 'Close panel');
  assert.equal(record.closeButton, close);

  assert.equal(body.tagName, 'VBOX');
  assert.equal(body.getAttribute('class'), 'dsh-zotero-panel-body');
  assert.equal(body.getAttribute('flex'), '1');
  assert.equal(record.body, body);

  // The body holds an HTML surface (div) plus the placeholder label. The
  // surface exists so the chat UI lives in HTML and selections can be copied.
  const surface = body.children[0];
  assert.ok(surface, 'the body holds an HTML chat surface');
  assert.equal(surface.tagName, 'DIV', 'the surface is HTML, not XUL');
  assert.equal(surface.getAttribute('class'), 'dsh-zotero-panel-surface');
  assert.equal(record.surface, surface);

  const placeholder = body.children[1];
  assert.equal(placeholder.tagName, 'LABEL');
  assert.equal(placeholder.getAttribute('value'), 'Panel loading soon…');
  assert.equal(record.placeholder, placeholder);
});

test('getBody(window) exposes the HTML chat surface for the chat UI, and is null when unmounted', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();

  // Before mount there is no body to hand out.
  assert.equal(shell.getBody(win), null);
  assert.equal(shell.getBody(null), null);

  const record = shell.mount(win);
  const surface = shell.getBody(win);
  assert.ok(surface, 'getBody returns the chat surface element');
  // The chat UI is mounted into the HTML surface (not the XUL vbox) so a
  // selected reply can be copied with Ctrl+C.
  assert.equal(surface, record.surface, 'the HTML surface, not the XUL body');
  assert.equal(surface.getAttribute('class'), 'dsh-zotero-panel-surface');

  // It is an additive read-only seam: toggling visibility must not unmount,
  // so the chat UI keeps its container.
  shell.setVisible(win, false);
  assert.equal(shell.getBody(win), surface, 'surface survives setVisible(false)');

  shell.unmount(win);
  assert.equal(shell.getBody(win), null, 'surface gone after unmount');
  assert.doesNotThrow(() => shell.getBody(win), 'repeated reads are safe');
});

test('mount() is idempotent: a second mount does not duplicate splitter/panel', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();

  const first = shell.mount(win);
  const second = shell.mount(win);
  assert.equal(first, second, 'second mount returns the same record');
  assert.equal(win.browser.children.length, 3, 'still exactly one splitter + panel');
  assert.equal(collectById(win.root, 'dsh-zotero-panel').length, 1);
  assert.equal(collectById(win.root, 'dsh-zotero-panel-splitter').length, 1);
});

// ---------------------------------------------------------------------------
// 2. stylesheet injection
// ---------------------------------------------------------------------------

test('mount() injects exactly one stylesheet (#dsh-zotero-panel-style) on documentElement', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow(); // head === null, like the real Zotero window

  shell.mount(win);
  const styles = collectById(win.root, 'dsh-zotero-panel-style');
  assert.equal(styles.length, 1, 'one stylesheet per window');
  const style = styles[0];
  assert.equal(style.tagName, 'STYLE');
  assert.equal(style.getAttribute('type'), 'text/css');
  // Zotero's <window> has no <head>, so the style lands on documentElement —
  // the same target Zotero's own virtualized-table.js uses
  // (document.children[0].appendChild(style)).
  assert.equal(style.parentNode, win.document.documentElement);
  assert.match(style.textContent, /\.dsh-zotero-panel\s*\{/);
  assert.match(style.textContent, /\.dsh-zotero-panel-close:hover/);
  assert.match(style.textContent, /@media \(prefers-color-scheme: dark\)/);
  assert.match(style.textContent, /max-width:\s*85%/,
    'the panel needs a width ceiling for content, but it must sit above any '
    + 'draggable width so the splitter can widen the panel');
  assert.match(style.textContent, /\.dsh-zotero-panel\s*\{[^}]*overflow:\s*hidden/s,
    'the panel must clip: a XUL box that is not a scroll container sizes '
    + 'itself from its content and a streaming reply would widen it');
  assert.match(style.textContent, /\.dsh-zotero-panel-body\s*\{[^}]*overflow:\s*hidden/s,
    'the body must clip too: otherwise the transcript height/width leaks into '
    + 'the XUL box and pushes the composer out while widening the panel');
  assert.match(style.textContent, /\.dsh-zotero-panel-whale\s*\{/,
    'the header whale needs its own sizing rule');
  assert.match(style.textContent, /rgba\(255, 255, 255, 0\.96\)/,
    'the header uses the dsh translucent-white surface');

  shell.mount(win);
  assert.equal(collectById(win.root, 'dsh-zotero-panel-style').length, 1,
    'double mount must not duplicate the stylesheet');
});

test('mount() puts the stylesheet in <head> when the document exposes one', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();
  const head = attachHead(win);

  shell.mount(win);
  const style = win.document.getElementById('dsh-zotero-panel-style');
  assert.ok(style);
  assert.equal(style.parentNode, head);
});

// ---------------------------------------------------------------------------
// 3. visibility
// ---------------------------------------------------------------------------

test('setVisible(false) collapses splitter AND panel; isVisible() reflects it', () => {
  const ns = loadNs();
  const { shell, toggles } = createShell(ns);
  const win = makeMainWindow();
  const record = shell.mount(win);

  assert.equal(shell.isVisible(win), true, 'panel starts visible');
  assert.equal(toggles.length, 0, 'mount does not report a toggle');

  const result = shell.setVisible(win, false);
  assert.equal(result, false);
  assert.equal(record.splitter.getAttribute('collapsed'), 'true');
  assert.equal(record.panel.getAttribute('collapsed'), 'true');
  assert.equal(record.splitter.collapsed, true, 'property mirrors the attribute');
  assert.equal(record.panel.collapsed, true);
  assert.equal(shell.isVisible(win), false);

  assert.equal(toggles.length, 1, 'onToggleVisible fired exactly once');
  assert.equal(toggles[0][0], win, 'first arg is the window');
  assert.equal(toggles[0][1], false, 'second arg is the new visibility');
});

test('setVisible(true) reveals the panel and reports (window, true)', () => {
  const ns = loadNs();
  const { shell, toggles } = createShell(ns);
  const win = makeMainWindow();
  const record = shell.mount(win);

  shell.setVisible(win, false);
  shell.setVisible(win, true);

  assert.equal(record.splitter.hasAttribute('collapsed'), false);
  assert.equal(record.panel.hasAttribute('collapsed'), false);
  assert.equal(shell.isVisible(win), true);
  assert.deepEqual(toggles.map(([, visible]) => visible), [false, true]);
});

test('the close (×) button calls setVisible(window, false)', () => {
  const ns = loadNs();
  const { shell, toggles } = createShell(ns);
  const win = makeMainWindow();
  const record = shell.mount(win);

  assert.equal(record.closeButton.listeners.get('command').length, 1);
  record.closeButton.dispatch('command');

  assert.equal(shell.isVisible(win), false);
  assert.equal(record.panel.getAttribute('collapsed'), 'true');
  assert.equal(toggles.length, 1);
  assert.equal(toggles[0][0], win);
  assert.equal(toggles[0][1], false);
});

test('setVisible() only toggles collapsed — it does not unmount; body state survives', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();
  const record = shell.mount(win);

  // Simulate P8 having filled the body.
  const marker = record.body.ownerDocument.createElement('label');
  marker.setAttribute('value', 'streamed message #1');
  record.body.appendChild(marker);

  shell.setVisible(win, false);
  shell.setVisible(win, true);

  assert.equal(record.panel.parentNode, win.browser, 'panel still docked');
  assert.equal(win.browser.children.length, 3, 'splitter still present');
  assert.equal(record.body.children.length, 3,
    'surface + placeholder + appended marker are all preserved across hide/show');
  assert.equal(record.body.children[2], marker);
});

// ---------------------------------------------------------------------------
// 4. unmount()
// ---------------------------------------------------------------------------

test('unmount() removes splitter, panel and stylesheet; safe to repeat', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();
  const record = shell.mount(win);

  shell.unmount(win);

  assert.equal(win.browser.children.length, 1, 'only appcontent remains');
  assert.equal(win.browser.children[0], win.appcontent);
  assert.equal(collectById(win.root, 'dsh-zotero-panel').length, 0);
  assert.equal(collectById(win.root, 'dsh-zotero-panel-splitter').length, 0);
  assert.equal(collectById(win.root, 'dsh-zotero-panel-style').length, 0,
    'injected stylesheet removed too');
  assert.equal(win.document.getElementById('dsh-zotero-panel'), null);
  assert.equal(shell.isVisible(win), false, 'unmounted = not visible');
  assert.equal(record.closeButton.listeners.get('command').length, 0, 'handlers cleared');

  assert.doesNotThrow(() => shell.unmount(win), 'second unmount is a no-op');
  assert.doesNotThrow(() => shell.unmount(makeMainWindow().window),
    'unknown window is a no-op');
  assert.doesNotThrow(() => shell.unmount(null));
});

test('mount() after unmount() re-creates exactly one panel + stylesheet', () => {
  const ns = loadNs();
  const { shell, toggles } = createShell(ns);
  const win = makeMainWindow();

  shell.mount(win);
  shell.unmount(win);
  const record = shell.mount(win);

  assert.equal(win.browser.children.length, 3);
  assert.equal(collectById(win.root, 'dsh-zotero-panel').length, 1);
  assert.equal(collectById(win.root, 'dsh-zotero-panel-style').length, 1);
  assert.equal(record.panel.getAttribute('width'), '360',
    'fresh mount uses the default width when nothing was persisted');
  assert.equal(shell.isVisible(win), true);
  // Applying visibility after remount is the caller's job (bootstrap).
  assert.equal(toggles.length, 0, 'mount itself stays silent');
});

// ---------------------------------------------------------------------------
// 5. width persistence (element attributes only — no pref in the shell)
// ---------------------------------------------------------------------------

test('mount() gives a 360px default and mirrors splitter resizes into dsh-width', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();
  const record = shell.mount(win);

  assert.equal(record.panel.getAttribute('width'), '360');
  assert.equal(record.panel.getAttribute('dsh-width'), '360');

  // The splitter writes the width attribute while dragging; Gecko also fires
  // `command`, which we use to keep the snapshot attribute fresh.
  record.panel.setAttribute('width', '512');
  record.splitter.dispatch('command');
  assert.equal(record.panel.getAttribute('dsh-width'), '512');
});

test('the last width is kept in element attributes and restored on the next mount', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();
  const first = shell.mount(win);

  first.panel.setAttribute('width', '512');
  shell.unmount(win);

  // unmount persists the live width onto the window root (per-window, no pref).
  assert.equal(win.document.documentElement.getAttribute('dsh-zotero-panel-width'), '512');

  const second = shell.mount(win);
  assert.equal(second.panel.getAttribute('width'), '512', 'saved width restored');
  assert.equal(second.panel.getAttribute('dsh-width'), '512');
});

// ---------------------------------------------------------------------------
// 6. defensive behaviour
// ---------------------------------------------------------------------------

test('refresh(window) is a harmless no-op placeholder (P8 will extend it)', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);
  const win = makeMainWindow();
  const record = shell.mount(win);
  const before = win.browser.children.slice();

  assert.doesNotThrow(() => shell.refresh(win));
  assert.doesNotThrow(() => shell.refresh(), 'optional window arg');
  assert.doesNotThrow(() => shell.refresh(null));
  assert.deepEqual(win.browser.children, before, 'no DOM churn');
  assert.equal(record.panel.children.length, 2, 'body untouched');
});

test('mount() returns null and creates nothing when the window is not dockable', () => {
  const ns = loadNs();
  const { shell } = createShell(ns);

  assert.equal(shell.mount(null), null);
  assert.equal(shell.mount({}), null, 'window without a document');
  assert.doesNotThrow(() => shell.setVisible(null, false));
  assert.equal(shell.isVisible(null), false);
  assert.doesNotThrow(() => shell.refresh(null));

  // Document with a root but none of #browser / #tabs-deck / #appcontent.
  const document = new FakeDocument();
  const createdBefore = document.created.length;
  assert.equal(shell.mount({ document }), null, 'no dock parent found');
  assert.equal(document.created.length, createdBefore, 'nothing created on failure');
  assert.doesNotThrow(() => shell.unmount({ document }));
});

test('the shell works without onToggleVisible / log dependencies', () => {
  const ns = loadNs();
  const win = makeMainWindow();
  const shell = ns.panelShell.createPanelShell({
    strings: ns.menu.STRINGS.en,
    // no onToggleVisible, no log
  });

  assert.doesNotThrow(() => shell.mount(win));
  assert.doesNotThrow(() => shell.setVisible(win, false));
  assert.equal(shell.isVisible(win), false);
  assert.doesNotThrow(() => shell.setVisible(win, true));
  assert.doesNotThrow(() => shell.unmount(win));
});

// ---------------------------------------------------------------------------
// 7. localization
// ---------------------------------------------------------------------------

test('zh and en strings drive the panel title, placeholder and close tooltip', () => {
  const ns = loadNs();

  const zhWin = makeMainWindow();
  const zh = ns.panelShell.createPanelShell({ strings: ns.menu.STRINGS.zh });
  const zhRecord = zh.mount(zhWin);
  assert.equal(zhRecord.title.getAttribute('value'), 'dsh 助手');
  assert.equal(zhRecord.placeholder.getAttribute('value'), '面板即将载入…');
  assert.equal(zhRecord.closeButton.getAttribute('tooltiptext'), '关闭面板');

  const enWin = makeMainWindow();
  const en = ns.panelShell.createPanelShell({ strings: ns.menu.STRINGS.en });
  const enRecord = en.mount(enWin);
  assert.equal(enRecord.title.getAttribute('value'), 'dsh Assistant');
  assert.equal(enRecord.placeholder.getAttribute('value'), 'Panel loading soon…');
  assert.equal(enRecord.closeButton.getAttribute('tooltiptext'), 'Close panel');
});
