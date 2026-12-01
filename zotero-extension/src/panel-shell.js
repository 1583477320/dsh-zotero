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
  var MIN_WIDTH = '240';
  /** Sanity clamp when reading a previously persisted width. */
  var MIN_WIDTH_NUMBER = 200;
  var MAX_WIDTH_NUMBER = 1200;

  var FALLBACK_TITLE = 'dsh Assistant';
  var FALLBACK_PLACEHOLDER = 'Panel loading soon…';
  var FALLBACK_CLOSE = 'Close panel';

  /** The dsh whale in the panel header (chrome.manifest content package). */
  var WHALE_URL = 'chrome://dsh-zotero/deepseek-256.png';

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
     * @returns {string} a clamped width in px, or {@link DEFAULT_WIDTH}.
     */
    function readSavedWidth(document) {
      var raw = null;
      try {
        if (document && document.documentElement) {
          raw = getAttributeSafe(document.documentElement, ROOT_WIDTH_ATTR);
        }
      } catch (_error) {
        raw = null;
      }
      var number = typeof raw === 'string' ? parseInt(raw, 10) : NaN;
      if (!isFinite(number) || number < MIN_WIDTH_NUMBER || number > MAX_WIDTH_NUMBER) {
        return DEFAULT_WIDTH;
      }
      return String(number);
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
      var splitter = makeElement(document, 'splitter');
      setAttributeSafe(splitter, 'id', SPLITTER_ID);
      setAttributeSafe(splitter, 'class', 'dsh-zotero-panel-splitter');
      setAttributeSafe(splitter, 'orient', 'horizontal');
      setAttributeSafe(splitter, 'resizebefore', 'none');
      setAttributeSafe(splitter, 'resizeafter', 'sibling');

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

      // Body: empty placeholder for P8 to fill; `flex=1` fills the panel.
      var body = makeElement(document, 'vbox');
      setAttributeSafe(body, 'class', 'dsh-zotero-panel-body');
      setAttributeSafe(body, 'flex', '1');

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

      var width = readSavedWidth(document);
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
        placeholder: built.placeholder,
        style: style,
        closeHandler: null,
        widthHandler: null,
      };

      record.closeHandler = function () {
        setVisible(window, false);
      };
      record.widthHandler = function () {
        persistWidth(record);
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

      mounted.set(window, record);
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
     * Idempotent and exception-safe: unknown windows, repeated calls, and
     * already-torn-down windows are all no-ops.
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
      record.closeHandler = null;
      record.widthHandler = null;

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
      return record.body;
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
    // The panel is a flex item of #browser and Gecko derives its base size
    // from content when the XUL width attribute is over-constrained, so a long
    // assistant line (or a nowrap heading) can balloon the panel across the
    // paper. A percentage ceiling is resolved against #browser, so the panel
    // can never cover more than this share of the window no matter what the
    // content looks like; splitter resizes stay possible below the ceiling.
    '  max-width: 25%;',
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
    '  overflow: hidden;',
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
