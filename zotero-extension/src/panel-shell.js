/**
 * dsh Zotero bridge — assistant panel shell (Zotero side, Task P6).
 *
 * Pure module: this file never references `Zotero`. Everything it needs is
 * injected through `createPanelShell(options)`:
 *
 *   - `document`                     optional fallback document; normally each
 *                                     window's own `window.document`
 *   - `strings`                       one table from `src/menu.js` STRINGS
 *                                     (`panelTitle`, `panelPlaceholder`,
 *                                     `panelClose`)
 *   - `onToggleVisible(window, bool)` reports every visibility change
 *   - `log(msg)`                       diagnostic sink
 *
 * Public surface:
 *
 *   mount(window)                 insert splitter + panel (idempotent)
 *   unmount(window)               remove everything this shell injected
 *   isVisible(window)             reads the panel's collapsed state
 *   setVisible(window, bool)      toggle collapsed; does NOT unmount
 *   getBody(window)               the body vbox (P8's chat-UI container)
 *   refresh(window)               no-op placeholder (P8 extends it)
 *
 * A `Map` keyed by window holds one record each, mirroring `src/menu.js`, so
 * Zotero's multi-window lifecycle and shutdown can reach every mount.
 *
 * ---------------------------------------------------------------------------
 * Docking point — evidence from the REAL Zotero 10 main-window XUL
 * ---------------------------------------------------------------------------
 * `D:\Zotero\omni.ja` contains no `zoteroPane.xhtml`; the main window is in
 * `D:\Zotero\app\omni.ja` → `chrome/content/zotero/zoteroPane.xhtml`:
 *
 *   line   42  <window id="main-window" ...>   (XUL ns; NO XHTML <head>)
 *   line 1079  <hbox flex="1" id="browser">    ← main horizontal box
 *   line 1080    <vbox id="appcontent" flex="1"> ← ONLY child (1080–1438)
 *   line 1081      <stack id="zotero-pane-stack" flex="1">
 *   line 1083        <box id="zotero-reader-sidebar-pane" .../>
 *   line 1085        <hbox>                      ← parent of #tabs-deck
 *   line 1089          <deck id="tabs-deck">
 *   line 1090            <tab-content id="zotero-pane">   ← library tab only
 *   line 1189              <hbox id="zotero-trees">
 *   line 1241                <box id="zotero-layout-switcher">
 *   line 1373                  <item-pane id="zotero-item-pane"> ← info pane
 *   line 1379          <splitter id="zotero-context-splitter">
 *   line 1394          <box id="zotero-context-pane" collapsed="true">
 *   line 1439  </hbox>
 *
 * The task's first choice — "dock to the RIGHT of the existing right-hand
 * info tabbox (between content and info pane)" — has NO clean parent in
 * Zotero 10: there is no `<tabbox>` in zoteroPane.xhtml at all, and
 * `#zotero-item-pane` sits INSIDE the per-tab `<tab-content id="zotero-pane">`,
 * so a panel docked there would vanish the moment the user opens a reader or
 * note tab. The unnamed `#zotero-pane-stack > hbox` (line 1085) IS horizontal,
 * but its last child `#zotero-context-pane` is `min-width: 357px`
 * (`chrome/content/zotero-platform/win/zotero.css`) and the whole hbox is
 * inside the stack that `#zotero-pane-overlay` (the busy overlay) covers.
 *
 * We therefore take the task's fallback — append splitter + panel as the LAST
 * children of the main horizontal box `#browser` (line 1079), which has exactly
 * one child (`#appcontent`, flex=1). The splitter is
 * `resizebefore="none" resizeafter="sibling"`: Gecko resizes only the box
 * AFTER the splitter (our panel, width-based like Zotero's own
 * `#zotero-item-pane`), and `#appcontent`'s flex=1 absorbs the difference.
 * That is Gecko's own tested topology —
 * `layout/xul/test/test_splitter_sibling.xhtml`, `ltr-splitter-after`:
 * `<vbox flex="1"/> <splitter resizeafter="sibling" resizebefore="none"/>
 *  <vbox width="40"/>`.
 *
 * Width lives on the panel element itself (`width`, mirrored to `dsh-width`),
 * exactly how Zotero persists `#zotero-collections-pane` (`zotero-persist="width"`
 * is read from attributes in `zoteroPane.js`) — no pref. The last width is
 * additionally stashed on the window root so it survives unmount/remount.
 *
 * Styles: one `<style id="dsh-zotero-panel-style">` per window, appended to
 * `document.head` when the document exposes one, otherwise to
 * `documentElement` — the real Zotero `<window>` has no `<head>`, and
 * `chrome/content/zotero/components/virtualized-table.js` proves the latter
 * target works (`document.children[0].appendChild(style)`).
 */

(function attachPanelShell(root) {
  'use strict';

  if (!root) return;
  var ns = (root.DSHZotero = root.DSHZotero || {});

  // ---------------------------------------------------------------------------
  // Contract constants
  // ---------------------------------------------------------------------------

  var SPLITTER_ID = 'dsh-zotero-panel-splitter';
  var PANEL_ID = 'dsh-zotero-panel';
  var STYLE_ID = 'dsh-zotero-panel-style';
  /** Last width for this window, stashed on `documentElement` (no pref). */
  var ROOT_WIDTH_ATTR = 'dsh-zotero-panel-width';

  var DEFAULT_WIDTH = '360';
  /** Single source of truth for the narrowest usable panel, in px. */
  var MIN_WIDTH_NUMBER = 240;
  var MIN_WIDTH = String(MIN_WIDTH_NUMBER);
  var MAX_WIDTH_NUMBER = 1200;
  /** First-mount width: this share of the dock area, before any drag. */
  var DEFAULT_WIDTH_RATIO = 0.25;
  /** Hardest the panel may ever get, as a share of the dock area. */
  var MAX_WIDTH_RATIO = 0.85;

  var FALLBACK_TITLE = 'dsh Assistant';
  var FALLBACK_PLACEHOLDER = 'Panel loading soon…';
  var FALLBACK_CLOSE = 'Close panel';

  /**
   * The dsh whale in the panel header, delivered as an inlined PNG data URI.
   *
   * chrome:// (registerChrome content package) and resource://
   * (setSubstitution) both failed to serve this asset on the live host —
   * convertChromeURL and the image loader reported FILE_NOT_FOUND despite a
   * correct jar: rootURI — while `data:image/png;base64` needs no
   * registration at all. The canonical file also ships at
   * chrome/content/deepseek-256.png.
   */
  var WHALE_BASE64 = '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';
  var WHALE_URL = 'data:image/png;base64,' + WHALE_BASE64;

  // ---------------------------------------------------------------------------
  // Small safe DOM helpers (attribute-first, so they work for XUL and fakes)
  // ---------------------------------------------------------------------------

  /** Stable text for any thrown value; never throws itself. */
  function messageOf(error) {
    if (error && typeof error.message === 'string') return error.message;
    try {
      return String(error);
    } catch (_error) {
      return 'unknown error';
    }
  }

  /** Set an attribute without ever throwing. */
  function setAttributeSafe(element, name, value) {
    try {
      element.setAttribute(name, String(value));
    } catch (_error) {
      // a torn-down element needs no further updates
    }
  }

  /** Read an attribute; null (or '') on any failure. */
  function getAttributeSafe(element, name) {
    if (!element || typeof element.getAttribute !== 'function') return null;
    try {
      return element.getAttribute(name);
    } catch (_error) {
      return null;
    }
  }

  /** Remove an attribute without ever throwing. */
  function removeAttributeSafe(element, name) {
    if (!element) return;
    try {
      if (typeof element.removeAttribute === 'function') {
        element.removeAttribute(name);
      } else {
        element.setAttribute(name, 'false');
      }
    } catch (_error) {
      // best effort
    }
  }

  /** Create an element, preferring XUL (`createXULElement`) over HTML. */
  function makeElement(document, tag) {
    if (document && typeof document.createXULElement === 'function') {
      try {
        return document.createXULElement(tag);
      } catch (_error) {
        // fall through to the generic factory
      }
    }
    return document.createElement(tag);
  }

  /**
   * Create an HTML element, never XUL.
   *
   * Text inside a XUL container is not wired to the browser's copy pipeline:
   * a drag shows a selection but Ctrl+C copies nothing. The chat body only
   * needs to be a positioning/clipping box, so it is plain HTML — and its
   * descendants inherit HTML selection + clipboard behaviour.
   */
  function makeHtmlElement(document, tag) {
    return document.createElement(tag);
  }

  /** Text of a XUL `<label>`: the `value` attribute, reflected as a property. */
  function setLabelText(element, text) {
    var value = String(text);
    setAttributeSafe(element, 'value', value);
    try {
      element.value = value;
    } catch (_error) {
      // the attribute above is enough
    }
  }

  /** Label of a XUL `<toolbarbutton>`: the `label` attribute. */
  function setButtonLabel(element, text) {
    var value = String(text);
    setAttributeSafe(element, 'label', value);
    try {
      element.label = value;
    } catch (_error) {
      // the attribute above is enough
    }
  }

  /** Append a node, returning false instead of throwing when it cannot. */
  function appendSafe(parent, child) {
    try {
      parent.appendChild(child);
      return true;
    } catch (_error) {
      return false;
    }
  }

  /** Detach a node from its parent; safe when absent or already detached. */
  function removeSafe(element) {
    if (!element) return;
    try {
      if (element.parentNode && typeof element.parentNode.removeChild === 'function') {
        element.parentNode.removeChild(element);
      }
    } catch (_error) {
      // a parent that already vanished needs no further cleanup
    }
  }

  /** `getElementById`, never throwing. */
  function byId(document, id) {
    if (!document || typeof document.getElementById !== 'function') return null;
    try {
      return document.getElementById(id);
    } catch (_error) {
      return null;
    }
  }

  /**
   * Bounding client rect as a plain JSON-safe array; `null` when the element
   * cannot report geometry (detached nodes and the test double both can).
   * Diagnostic aid for "mounted but not laid out" triage.
   * @param {object} element - candidate element.
   * @returns {Array<number>|null} `[x, y, width, height]` or null.
   */
  function rectOf(element) {
    if (!element || typeof element.getBoundingClientRect !== 'function') return null;
    try {
      var r = element.getBoundingClientRect();
      if (!r) return null;
      return [r.x !== undefined ? r.x : r.left, r.y !== undefined ? r.y : r.top, r.width, r.height];
    } catch (_error) {
      return null;
    }
  }

  /** Collapse/expand an element via the XUL `collapsed` attribute. */
  function setCollapsed(element, collapsed) {
    if (!element) return;
    if (collapsed) {
      setAttributeSafe(element, 'collapsed', 'true');
    } else {
      removeAttributeSafe(element, 'collapsed');
    }
  }

  /** Whether an element carries `collapsed="true"`. */
  function isCollapsed(element) {
    return getAttributeSafe(element, 'collapsed') === 'true';
  }

  // ---------------------------------------------------------------------------
  // Strings
  // ---------------------------------------------------------------------------

  /** Pick a localized string, falling back to the English default. */
  function stringFrom(strings, key, fallback) {
    var value = strings && typeof strings[key] === 'string' ? strings[key] : '';
    return value !== '' ? value : fallback;
  }

  // ---------------------------------------------------------------------------
  // Controller
  // ---------------------------------------------------------------------------

  /**
   * Build the panel shell.
   *
   * @param {object} [options]
   * @param {object} [options.document] - fallback document for mount().
   * @param {object} [options.strings] - a `src/menu.js` STRINGS table.
   * @param {Function} [options.onToggleVisible] - `(window, bool) => void`.
   * @param {Function} [options.log] - diagnostic sink.
   * @returns {{mount: Function, unmount: Function, isVisible: Function,
   *            setVisible: Function, getBody: Function, refresh: Function}}
   */
  function createPanelShell(options) {
    var opts = options || {};
    var fallbackDocument = opts.document;
    var strings = opts.strings && typeof opts.strings === 'object'
      ? opts.strings
      : {};
    var onToggleVisible = typeof opts.onToggleVisible === 'function'
      ? opts.onToggleVisible
      : function () {};
    var log = typeof opts.log === 'function' ? opts.log : function () {};

    /** window -> mounted panel record. The only long-lived structure here. */
    var mounted = new Map();

    // -- dock parent ---------------------------------------------------------

    /**
     * Locate the horizontal box that should host the right dock. Candidates in
     * priority order (see the module comment for the XUL evidence).
     *
     * @param {object} document - target document.
     * @returns {object|null} a container with appendChild, or null.
     */
    function findDockParent(document) {
      var candidates = [
        // Real Zotero 10: <hbox flex="1" id="browser">, sole child #appcontent.
        function () {
          return byId(document, 'browser');
        },
        // Fallback: the <hbox> (line 1085) that wraps #tabs-deck.
        function () {
          var deck = byId(document, 'tabs-deck');
          return deck ? deck.parentNode : null;
        },
        // Last resort: whatever horizontal box wraps #appcontent.
        function () {
          var app = byId(document, 'appcontent');
          return app ? app.parentNode : null;
        },
      ];
      for (var i = 0; i < candidates.length; i++) {
        var found = null;
        try {
          found = candidates[i]();
        } catch (_error) {
          found = null;
        }
        if (found && typeof found.appendChild === 'function') return found;
      }
      return null;
    }

    /**
     * Whether a mount record's elements are still in the live document.
     *
     * Zotero builds much of its main-window XUL lazily; a mount performed
     * before `uiReadyPromise` can be silently detached when the host finishes
     * constructing `#browser`'s children. `mount()`'s Map is an idempotency
     * contract, not a liveness certificate — returning such a record would
     * make the designed post-uiReady retry a no-op and leave the menu
     * reporting a phantom panel. Gecko's `isConnected` is used when present;
     * the parentNode walk is the fallback for older Gecko and for the
     * unit-test double, which models the documentElement as `win.browser`'s
     * ancestor.
     *
     * @param {object|null} record - one entry from the `mounted` Map.
     * @returns {boolean} true when `record.panel` reaches the document root.
     */
    function isRecordAttached(record) {
      if (!record || !record.panel) return false;
      try {
        if (typeof record.panel.isConnected === 'boolean') return record.panel.isConnected;
      } catch (_error) {
        // fall through to the walk
      }
      var document = record.document;
      var node = record.panel;
      var guard = 0;
      while (node && guard < 256) {
        if (document && (node === document || node === document.documentElement)) return true;
        node = node.parentNode;
        guard++;
      }
      return false;
    }

    // -- width persistence (element attributes only; no pref) ---------------

    /**
     * Mirror the panel's live `width` attribute into `dsh-width` and onto the
     * window root, so the last width for this window survives unmount/remount.
     *
     * @param {object} record - per-window record.
     * @returns {void}
     */
    function persistWidth(record) {
      if (!record || !record.panel) return;
      var width = getAttributeSafe(record.panel, 'width');
      if (typeof width !== 'string' || width === '') return;
      setAttributeSafe(record.panel, 'dsh-width', width);
      try {
        if (record.document && record.document.documentElement) {
          setAttributeSafe(record.document.documentElement, ROOT_WIDTH_ATTR, width);
        }
      } catch (_error) {
        // persistence is best effort
      }
    }

    /**
     * Read the width previously saved for this window.
     *
     * @param {object} document - target document.
     * @param {string} fallback - width to use when nothing was saved yet.
     * @returns {string} a clamped width in px.
     */
    function readSavedWidth(document, fallback) {
      var raw = null;
      try {
        if (document && document.documentElement) {
          raw = getAttributeSafe(document.documentElement, ROOT_WIDTH_ATTR);
        }
      } catch (_error) {
        raw = null;
      }
      var number = typeof raw === 'string' ? parseInt(raw, 10) : NaN;
      // A saved value at or below the CSS minimum is not a real user choice:
      // it is what Gecko reports when it failed to apply the attribute (seen
      // as `panelRect [.., 240, ..]` right after mount), so treat it as unset.
      var cssMin = parseInt(MIN_WIDTH, 10);
      if (!isFinite(number) || number < MIN_WIDTH_NUMBER
        || number > MAX_WIDTH_NUMBER || number <= cssMin) {
        return fallback;
      }
      return String(number);
    }

    /**
     * Pin the panel to an exact width.
     *
     * The `width` attribute alone is NOT authoritative: this is a XUL box, and
     * both its content's preferred size and Gecko's own splitter bookkeeping
     * can move the laid-out width away from it (measured in the wild: attribute
     * 384px, layout 240px, later 669px). `max-width` IS honoured — it pinned the
     * panel exactly at its ceiling during earlier debugging — so the intended
     * width is written as an inline width/min/max triple.
     *
     * @param {object} record - the mounted panel record.
     */
    function pinWidth(record) {
      if (!record || !record.panel) return;
      var dock = rectOf(record.dockParent);
      var allowance = dock === null || !isFinite(dock[2]) || dock[2] <= 0
        ? MAX_WIDTH_NUMBER
        : Math.round(dock[2] * MAX_WIDTH_RATIO);
      var width = getAttributeSafe(record.panel, 'width');
      var number = typeof width === 'string' ? parseInt(width, 10) : NaN;
      if (!isFinite(number) || number < MIN_WIDTH_NUMBER) number = MIN_WIDTH_NUMBER;
      if (number > MAX_WIDTH_NUMBER) number = MAX_WIDTH_NUMBER;
      if (number > allowance) number = allowance;
      var px = String(number) + 'px';
      setAttributeSafe(record.panel, 'width', String(number));
      setAttributeSafe(record.panel, 'dsh-width', String(number));
        record.panel.style.width = px;
        record.panel.style.minWidth = px;
        record.panel.style.maxWidth = px;
    }

    /**
     * Track one splitter drag and resize the panel ourselves.
     *
     * The panel's width is pinned as an inline width/min/max triple, so Gecko's
     * native splitter drag cannot widen it (max-width equals the current
     * width). Every move therefore rewrites the `width` attribute and re-pins;
     * `pinWidth` owns the clamping (minimum, maximum, and the dock allowance).
     *
     * @param {object} record - the mounted panel record.
     * @param {object} event - the `mousedown` that started the drag.
     * @returns {void}
     */
    function beginDrag(record, event) {
      var doc = record && record.document;
      if (!doc || typeof doc.addEventListener !== 'function') return;
      var startX = event && typeof event.screenX === 'number' ? event.screenX : NaN;
      if (!isFinite(startX)) return;
      var startWidth = parseInt(getAttributeSafe(record.panel, 'width'), 10);
      if (!isFinite(startWidth)) startWidth = parseInt(MIN_WIDTH, 10);

      function onMove(moveEvent) {
        if (!moveEvent || typeof moveEvent.screenX !== 'number') return;
        // Dragging LEFT widens the panel: it is docked on the right edge.
        var next = startWidth - (moveEvent.screenX - startX);
        setAttributeSafe(record.panel, 'width', String(Math.round(next)));
        pinWidth(record);
      }

      function onUp() {
        doc.removeEventListener('mousemove', onMove, true);
        doc.removeEventListener('mouseup', onUp, true);
        record.dragMoveHandler = null;
        record.dragEndHandler = null;
        persistWidth(record);
      }

      record.dragMoveHandler = onMove;
      record.dragEndHandler = onUp;
      doc.addEventListener('mousemove', onMove, true);
      doc.addEventListener('mouseup', onUp, true);
    }

    /**
     * The first-mount width: {@link DEFAULT_WIDTH_RATIO} of the dock area, so
     * the panel opens at a quarter of the window on any display instead of a
     * fixed pixel size. Falls back to {@link DEFAULT_WIDTH} when the dock has
     * no measurable width yet (the very first layout pass).
     *
     * @param {object} dockParent - the element the panel is docked into.
     * @returns {string} width in px.
     */
    function defaultWidthFor(dockParent) {
      var rect = rectOf(dockParent);
      var available = rect === null ? 0 : rect[2];
      if (!isFinite(available) || available <= 0) return DEFAULT_WIDTH;
      var width = Math.round(available * DEFAULT_WIDTH_RATIO);
      if (width < MIN_WIDTH_NUMBER) width = MIN_WIDTH_NUMBER;
      if (width > MAX_WIDTH_NUMBER) width = MAX_WIDTH_NUMBER;
      return String(width);
    }

    // -- element construction ------------------------------------------------

    /**
     * Build splitter + panel + header/body tree for one document.
     *
     * @param {object} document - target document.
     * @param {string} width - initial width in px.
     * @returns {{splitter: object, panel: object, header: object,
     *            title: object, closeButton: object, body: object,
     *            placeholder: object}}
     */
    function build(document, width) {
      // Splitter: only the box AFTER it is resized (our panel). #appcontent
      // (flex=1) absorbs the difference — Gecko's tested "splitter-after"
      // topology. No <grippy>: collapse is driven solely by setVisible(), so
      // the splitter can never desync the dsh-zotero.panelVisible pref.
      // Splitter: a visual grip only. Its native resize is DISABLED
      // (`resizeafter="none"`) because the panel's width is pinned with inline
      // width/min/max (see `pinWidth`), and a native Gecko drag cannot move a
      // max-width that equals the current width — the grip looked dead. The
      // drag below sets the width itself.
      var splitter = makeElement(document, 'splitter');
      setAttributeSafe(splitter, 'id', SPLITTER_ID);
      setAttributeSafe(splitter, 'class', 'dsh-zotero-panel-splitter');
      setAttributeSafe(splitter, 'orient', 'horizontal');
      setAttributeSafe(splitter, 'resizebefore', 'none');
      setAttributeSafe(splitter, 'resizeafter', 'none');

      // Panel: width-based box (flex=0), exactly like Zotero's own
      // #zotero-item-pane; the splitter updates `width` while dragging.
      var panel = makeElement(document, 'vbox');
      setAttributeSafe(panel, 'id', PANEL_ID);
      setAttributeSafe(panel, 'class', 'dsh-zotero-panel');
      setAttributeSafe(panel, 'flex', '0');
      setAttributeSafe(panel, 'width', width);
      setAttributeSafe(panel, 'minwidth', MIN_WIDTH);
      setAttributeSafe(panel, 'dsh-width', width);

      // Header: title + flexible spacer + close (×).
      var header = makeElement(document, 'hbox');
      setAttributeSafe(header, 'class', 'dsh-zotero-panel-header');
      setAttributeSafe(header, 'align', 'center');

      var title = makeElement(document, 'label');
      setAttributeSafe(title, 'class', 'dsh-zotero-panel-title');
      setLabelText(title, stringFrom(strings, 'panelTitle', FALLBACK_TITLE));

      var spacer = makeElement(document, 'spacer');
      setAttributeSafe(spacer, 'flex', '1');

      var closeButton = makeElement(document, 'toolbarbutton');
      setAttributeSafe(closeButton, 'class', 'dsh-zotero-panel-close');
      setAttributeSafe(closeButton, 'type', 'button');
      setAttributeSafe(closeButton, 'tabindex', '0');
      setAttributeSafe(closeButton, 'tooltiptext',
        stringFrom(strings, 'panelClose', FALLBACK_CLOSE));
      setButtonLabel(closeButton, '×');

      // The dsh whale anchors the header to the product identity, matching
      // the avatar and empty-state marks in the body.
      var whale = makeElement(document, 'image');
      setAttributeSafe(whale, 'class', 'dsh-zotero-panel-whale');
      setAttributeSafe(whale, 'src', WHALE_URL);

      appendSafe(header, whale);
      appendSafe(header, title);
      appendSafe(header, spacer);
      appendSafe(header, closeButton);

      // Body: `flex=1` fills the panel. It stays a XUL vbox so the panel's XUL
      // flex layout sizes it correctly, and holds ONE HTML <div> chat surface.
      // XUL text is not connected to the copy pipeline (a selection shows but
      // Ctrl+C copies nothing), so the actual chat UI must live in HTML.
      var body = makeElement(document, 'vbox');
      setAttributeSafe(body, 'class', 'dsh-zotero-panel-body');
      setAttributeSafe(body, 'flex', '1');
      var surface = document.createElement('div');
      setAttributeSafe(surface, 'class', 'dsh-zotero-panel-surface');
      appendSafe(body, surface);

      var placeholder = makeElement(document, 'label');
      setAttributeSafe(placeholder, 'class', 'dsh-zotero-panel-placeholder');
      setLabelText(placeholder,
        stringFrom(strings, 'panelPlaceholder', FALLBACK_PLACEHOLDER));
      appendSafe(body, placeholder);

      appendSafe(panel, header);
      appendSafe(panel, body);

      return {
        splitter: splitter,
        panel: panel,
        header: header,
        title: title,
        closeButton: closeButton,
        body: body,
        surface: surface,
        placeholder: placeholder,
      };
    }

    // -- stylesheet ----------------------------------------------------------

    /** Host for the per-window `<style>` element. */
    function styleHost(document) {
      try {
        if (document.head && typeof document.head.appendChild === 'function') {
          return document.head;
        }
      } catch (_error) {
        // fall through
      }
      try {
        if (document.children && document.children[0]
          && typeof document.children[0].appendChild === 'function') {
          return document.children[0];
        }
      } catch (_error) {
        // fall through
      }
      try {
        if (document.documentElement
          && typeof document.documentElement.appendChild === 'function') {
          return document.documentElement;
        }
      } catch (_error) {
        // no host: the panel still mounts, unstyled
      }
      return null;
    }

    /**
     * Inject one stylesheet for this window (reusing an existing one).
     *
     * @param {object} document - target document.
     * @returns {object|null} the style element, or null when it cannot be made.
     */
    function ensureStyle(document) {
      var existing = byId(document, STYLE_ID);
      if (existing) {
        // Already in this document (double mount / lost Map): keep it, but
        // re-attach when a previous teardown left it detached.
        if (!existing.parentNode) appendSafe(styleHost(document), existing);
        return existing;
      }

      var host = styleHost(document);
      if (!host) {
        log('dsh-zotero panel: no host for the stylesheet; mounting unstyled');
        return null;
      }

      var style = null;
      try {
        // Mirrors Zotero's own virtualized-table.js:
        // `document.createElement('style')` + `document.children[0].appendChild`.
        style = document.createElement('style');
      } catch (error) {
        log('dsh-zotero panel: could not create the stylesheet: ' + messageOf(error));
        return null;
      }
      setAttributeSafe(style, 'id', STYLE_ID);
      setAttributeSafe(style, 'type', 'text/css');
      try {
        style.textContent = STYLESHEET;
      } catch (error) {
        log('dsh-zotero panel: could not write the stylesheet: ' + messageOf(error));
        return null;
      }
      if (!appendSafe(host, style)) {
        log('dsh-zotero panel: could not attach the stylesheet');
        return null;
      }
      return style;
    }

    // -- public surface ------------------------------------------------------

    /**
     * Mount the panel into one window. Idempotent: a second call for the same
     * window returns the existing record. Nodes are appended as the LAST
     * children of `#browser` (the real main horizontal box; see module comment).
     *
     * @param {object} window - Zotero window (must expose `.document`).
     * @returns {object|null} the per-window record, or null when mounting is
     *   impossible (no document / no dock parent) — treat null as "nothing to
     *   unmount later".
     */
    function mount(window) {
      if (!window) return null;

      var existing = mounted.get(window);
      if (existing) {
        if (isRecordAttached(existing)) return existing;
        // The host rebuilt its XUL and dropped our dynamically appended nodes.
        // Discard the stale entry so this mount — and every later retry —
        // builds and appends fresh nodes instead of reporting a phantom panel
        // to the menu and to panel-ui.
        mounted.delete(window);
        log('dsh-zotero panel: mounted nodes were detached from the document; remounting');
      }

      var document = window.document || fallbackDocument;
      if (!document || typeof document.createElement !== 'function') {
        log('dsh-zotero panel: window has no usable document; panel not mounted');
        return null;
      }

      var dockParent = findDockParent(document);
      if (!dockParent) {
        log('dsh-zotero panel: no dock parent (#browser / #tabs-deck); panel not mounted');
        return null;
      }

      // The Map is the idempotency contract; a panel carrying our id in this
      // document can only be a stale remnant of a previous shell instance, so
      // drop it before building ours (otherwise the dock would duplicate).
      var stalePanel = byId(document, PANEL_ID);
      if (stalePanel) removeSafe(stalePanel);
      var staleSplitter = byId(document, SPLITTER_ID);
      if (staleSplitter) removeSafe(staleSplitter);

      var width = readSavedWidth(document, defaultWidthFor(dockParent));
      var style = ensureStyle(document);
      var built;
      try {
        built = build(document, width);
      } catch (error) {
        log('dsh-zotero panel: could not build the panel: ' + messageOf(error));
        removeSafe(style);
        return null;
      }

      var record = {
        window: window,
        document: document,
        dockParent: dockParent,
        splitter: built.splitter,
        panel: built.panel,
        header: built.header,
        title: built.title,
        closeButton: built.closeButton,
        body: built.body,
        surface: built.surface,
        placeholder: built.placeholder,
        style: style,
        closeHandler: null,
        widthHandler: null,
      };

      record.closeHandler = function () {
        setVisible(window, false);
      };
      record.widthHandler = function () {
        // Drag finished: adopt the new width and pin it again so the next
        // streamed reply cannot stretch the panel.
        pinWidth(record);
        persistWidth(record);
      };
      record.dragStartHandler = function (event) {
        // Hand-rolled resize: the panel is pinned (inline width/min/max), so a
        // native splitter drag would be clamped by max-width and feel dead.
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
        beginDrag(record, event);
      };
      record.resizeHandler = function () {
        // A narrower window shrinks the allowance; re-pin so the panel never
        // covers more than the dock.
        pinWidth(record);
      };

      // Splitter first, then panel: both become the LAST children of the dock
      // parent, so the panel sits at the far right of the window.
      if (!appendSafe(dockParent, built.splitter) || !appendSafe(dockParent, built.panel)) {
        log('dsh-zotero panel: could not append the panel to the dock parent');
        removeSafe(built.splitter);
        removeSafe(built.panel);
        removeSafe(style);
        return null;
      }

      try {
        built.closeButton.addEventListener('command', record.closeHandler);
      } catch (error) {
        log('dsh-zotero panel: could not attach the close handler: ' + messageOf(error));
      }
      try {
        // Gecko fires `command` after a splitter drag; keep dsh-width fresh.
        built.splitter.addEventListener('command', record.widthHandler);
      } catch (error) {
        log('dsh-zotero panel: could not attach the width handler: ' + messageOf(error));
      }
      try {
        built.splitter.addEventListener('mousedown', record.dragStartHandler);
      } catch (error) {
        log('dsh-zotero panel: could not attach the drag handler: ' + messageOf(error));
      }
      try {
        if (window && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', record.resizeHandler);
        }
      } catch (error) {
        log('dsh-zotero panel: could not attach the resize handler: ' + messageOf(error));
      }

      mounted.set(window, record);
      // Make the intended width authoritative (see `pinWidth`).
      pinWidth(record);
      try {
        // Rects make "mounted but not laid out" distinguishable: if the panel
        // landed in a non-visible document, its client rect collapses while
        // the dock parent's rect names the document actually being sized.
        var panelRect = rectOf(built.panel);
        var dockRect = rectOf(dockParent);
        var docHref = document && document.location ? String(document.location) : '?';
        log('dsh-zotero panel: mounted [' + dockParent.getAttribute('id')
          + ' | width ' + width + 'px'
          + ' | panelRect ' + JSON.stringify(panelRect)
          + ' | dockRect ' + JSON.stringify(dockRect)
          + ' | doc ' + docHref + ']');
      } catch (_error) {
        // logging must never throw
      }
      return record;
    }

    /**
     * Remove the panel, splitter, stylesheet and handlers from one window.
     *
     * @param {object} window - the same window object passed to mount().
     * @returns {void}
     */
    function unmount(window) {
      if (!window) return;
      var record = mounted.get(window);
      if (!record) return;
      mounted.delete(window);

      try {
        if (record.closeHandler && record.closeButton) {
          record.closeButton.removeEventListener('command', record.closeHandler);
        }
      } catch (_error) {
        // the element may already be gone with its window
      }
      try {
        if (record.widthHandler && record.splitter) {
          record.splitter.removeEventListener('command', record.widthHandler);
        }
      } catch (_error) {
        // the element may already be gone with its window
      }
      try {
        if (record.dragStartHandler && record.splitter) {
          record.splitter.removeEventListener('mousedown', record.dragStartHandler);
        }
      } catch (_error) {
        // the element may already be gone with its window
      }
      try {
        if (record.resizeHandler && window && typeof window.removeEventListener === 'function') {
          window.removeEventListener('resize', record.resizeHandler);
        }
      } catch (_error) {
        // the element may already be gone with its window
      }
      // A drag in flight when the panel goes away must not keep listening.
      try {
        if (record.document && typeof record.document.removeEventListener === 'function') {
          if (record.dragMoveHandler) {
            record.document.removeEventListener('mousemove', record.dragMoveHandler, true);
          }
          if (record.dragEndHandler) {
            record.document.removeEventListener('mouseup', record.dragEndHandler, true);
          }
        }
      } catch (_error) {
        // the document may already be gone with its window
      }
      record.dragMoveHandler = null;
      record.dragEndHandler = null;
      record.closeHandler = null;
      record.widthHandler = null;
      record.dragStartHandler = null;
      record.resizeHandler = null;

      // Persist the live width before the element disappears, so the next
      // mount in this window restores the user's last size.
      try {
        persistWidth(record);
      } catch (error) {
        log('dsh-zotero panel: could not persist the width: ' + messageOf(error));
      }

      removeSafe(record.splitter);
      removeSafe(record.panel);
      removeSafe(record.style);
    }

    /**
     * Whether the panel is currently shown in this window. Unmounted windows
     * report false; the answer is read straight from the `collapsed` attribute.
     *
     * @param {object} window - target window.
     * @returns {boolean} true when the panel is mounted and not collapsed.
     */
    function isVisible(window) {
      if (!window) return false;
      var record = mounted.get(window);
      // A detached record is not "shown": reading `collapsed` off an orphaned
      // element would make the menu claim a panel the user cannot see.
      if (!record || !record.panel || !isRecordAttached(record)) return false;
      return !isCollapsed(record.panel);
    }

    /**
     * Show or hide the panel. This only toggles `collapsed` on the splitter and
     * panel — it never unmounts, so body state (P8's chat UI) survives. Fires
     * `onToggleVisible(window, bool)` every time a mounted panel is addressed.
     *
     * @param {object} window - target window.
     * @param {boolean} visible - true to show, false to hide.
     * @returns {boolean} the visibility that was applied, or false when the
     *   window is not mounted.
     */
    function setVisible(window, visible) {
      if (!window) return false;
      var record = mounted.get(window);
      if (!record || !isRecordAttached(record)) return false;
      var value = visible === true;

      try {
        persistWidth(record);
      } catch (_error) {
        // width bookkeeping must never block a toggle
      }
      setCollapsed(record.splitter, !value);
      setCollapsed(record.panel, !value);

      try {
        onToggleVisible(window, value);
      } catch (error) {
        log('dsh-zotero panel: onToggleVisible failed: ' + messageOf(error));
      }
      return value;
    }

    /**
     * The body vbox of one mounted panel — the container `src/panel-ui.js`
     * fills (Task P8). Additive seam so bootstrap can obtain the body
     * without reaching into mount()'s record. Returns null for unmounted
     * or unknown windows; never throws.
     *
     * @param {object} window - the same window object passed to mount().
     * @returns {object|null} the body element, or null when not mounted.
     */
    function getBody(window) {
      if (!window) return null;
      var record = mounted.get(window);
      // Handing panel-ui an orphaned body would mount the chat into a subtree
      // nobody can see; null lets bootstrap's mountPanelUiForWindow retry
      // after the shell has re-mounted onto the live document.
      if (!record || !record.body || !isRecordAttached(record)) return null;
      // Return the HTML surface inside the XUL body, not the XUL vbox itself:
      // the chat UI must live in HTML so selected text can be copied (XUL
      // selection is not wired to the clipboard).
      return record.surface || record.body;
    }

    /**
     * Push live state into the panel. P6: no-op placeholder — P8 will extend
     * this to re-render the body from bridge/session state.
     *
     * @param {object} [window] - one window; omitted = every mounted window
     *   (both are currently no-ops, kept for the P8 contract).
     * @returns {void}
     */
    function refresh(window) {
      void window;
      // Intentionally empty: P8 fills this in. The signature is fixed now so
      // bootstrap.js can call it from the same places as refreshMenus().
      return;
    }

    return {
      mount: mount,
      unmount: unmount,
      isVisible: isVisible,
      setVisible: setVisible,
      getBody: getBody,
      refresh: refresh,
    };
  }

  // ---------------------------------------------------------------------------
  // Stylesheet — conservative literals + a dark-scheme block (no variables)
  // ---------------------------------------------------------------------------

  var STYLESHEET = [
    '.dsh-zotero-panel {',
    '  background-color: #f7f7f7;',
    '  border-left: 1px solid #cfcfcf;',
    '  min-width: ' + MIN_WIDTH + 'px;',
    // XUL boxes size themselves from their CONTENT's preferred width, so one
    // long assistant line (or a nowrap heading) used to stretch the panel the
    // moment a reply streamed in. Making the panel a scroll container pins its
    // min-content width to 0, so the `width` attribute alone decides the size:
    // the 25% default holds and the splitter is the only thing that can change
    // it. The percentage ceiling below is then just a drag limit.
    '  overflow: hidden;',
    '  max-width: 85%;',
    // The reader's right pane lives INSIDE #appcontent; squeezing #appcontent
    // to make room for this dock makes that pane's hbox overflow to the right,
    // painting across this panel's rectangle. As a flex child of #browser,
    // z-index alone lifts the whole panel subtree above the overflow (Gecko
    // applies z-index to XUL box flex items without needing position).
    '  z-index: 100;',
    '}',
    // Zotero's global CSS sets every splitter to z-index 1; keep ours just
    // above the panel so the resize grip is never buried under it.
    '#dsh-zotero-panel-splitter {',
    '  z-index: 101;',
    '}',
    '.dsh-zotero-panel-header {',
    '  background-color: rgba(255, 255, 255, 0.96);',
    '  border-bottom: 1px solid #dce2ec;',
    '  min-height: 34px;',
    '  padding: 4px 8px;',
    '}',
    // The dsh whale, sized to sit beside the title without dominating it.
    '.dsh-zotero-panel-whale {',
    '  width: 19px; height: 19px;',
    '  margin-right: 6px;',
    '  border-radius: 6px;',
    '}',
    '.dsh-zotero-panel-title {',
    '  color: #101828;',
    '  font-size: 12px;',
    '  font-weight: 600;',
    '  margin: 0 4px;',
    '}',
    '.dsh-zotero-panel-close {',
    '  appearance: none;',
    '  -moz-appearance: none;',
    '  background: transparent;',
    '  border: 0;',
    '  border-radius: 6px;',
    '  color: #667085;',
    '  cursor: pointer;',
    '  font-size: 14px;',
    '  line-height: 1;',
    '  min-height: 22px;',
    '  min-width: 22px;',
    '}',
    '.dsh-zotero-panel-close:hover {',
    '  background-color: #eef1f7;',
    '  color: #101828;',
    '}',
    '.dsh-zotero-panel-body {',
    // No padding: the chat UI paints its own dsh canvas edge-to-edge.
    '  padding: 0;',
    // The body is the positioning + clipping box for the chat UI. `.dsh-ui-root`
    // is absolutely positioned inside it, so the transcript's preferred size
    // never leaks into the XUL box (that leak widened the panel and pushed the
    // composer out of the window). The menus/confirm overlay are positioned
    // inside `.dsh-ui-root`, so they are unaffected by this clip.
    '  position: relative;',
    '  overflow: hidden;',
    '  min-width: 0;',
    '  min-height: 0;',
    '}',
    // The HTML chat surface fills the XUL body box. It is HTML (not XUL) so a
    // selected reply can be copied with Ctrl+C; XUL text selection is not
    // wired to the clipboard.
    '.dsh-zotero-panel-surface {',
    '  position: absolute; top: 0; right: 0; bottom: 0; left: 0;',
    '  display: block;',
    '  -moz-user-select: text; user-select: text; cursor: auto;',
    '}',
    '.dsh-zotero-panel-placeholder {',
    '  color: #888888;',
    '  font-size: 12px;',
    '}',
    '@media (prefers-color-scheme: dark) {',
    '  .dsh-zotero-panel { background-color: #17171c; border-left-color: #454551; }',
    '  .dsh-zotero-panel-header { background-color: rgba(35, 35, 43, 0.96); border-bottom-color: #34343e; }',
    '  .dsh-zotero-panel-title { color: #f2f2f6; }',
    '  .dsh-zotero-panel-close { color: #9a9aa6; }',
    '  .dsh-zotero-panel-close:hover { background-color: #2e2e38; color: #ffffff; }',
    '  .dsh-zotero-panel-placeholder { color: #9a9aa6; }',
    '}',
  ].join('\n');

  // ---------------------------------------------------------------------------
  // Publication
  // ---------------------------------------------------------------------------

  ns.panelShell = {
    createPanelShell: createPanelShell,
    // exposed for tests and diagnostics; not part of the bootstrap contract
    ids: {
      splitter: SPLITTER_ID,
      panel: PANEL_ID,
      style: STYLE_ID,
      rootWidth: ROOT_WIDTH_ATTR,
    },
    DEFAULT_WIDTH: DEFAULT_WIDTH,
    STYLESHEET: STYLESHEET,
  };
})(
  typeof this !== 'undefined' && this
    ? this
    : (typeof globalThis !== 'undefined' ? globalThis : undefined),
);
