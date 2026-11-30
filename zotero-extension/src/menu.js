/**
 * dsh Zotero bridge — menubar controller (Zotero side).
 *
 * Pure module: this file never references `Zotero`. Everything it needs is
 * injected through `createMenuController(options)`:
 *
 *   - `strings`            one table from `STRINGS.zh` / `STRINGS.en`
 *   - `getBridgeState()`   `idle|connecting|authenticating|ready|stopped|paused`
 *   - `isEnabled()`        whether the connection toggle is currently on
 *   - `setEnabled(bool)`   flip the toggle (may return a promise)
 *   - `getDiscoveredUrl()` the last discovered `ws://…/zotero/bridge`, or undefined
 *   - `openPanel(url)`     launch the DSH web GUI
 *   - `isPanelVisible()`   optional (Task P6): is the docked assistant panel
 *                          currently visible? default `() => false`
 *   - `togglePanel()`      optional (Task P6): show/hide the docked panel
 *                          (bootstrap owns the actual shell call); default noop
 *   - `document`           optional fallback document; normally each window's own
 *   - `log(msg)`           diagnostic sink
 *
 * The controller owns a `Map` keyed by window (one menu record per window), so
 * Zotero's multi-window lifecycle — `onMainWindowLoad` /
 * `onMainWindowUnload` — can mount and unmount independently without leaks.
 *
 * DOM contract per window:
 *
 *   menu[label="dsh-zotero"]
 *     └ menupopup
 *         ├ vbox  status (disabled, pointer-events:none)
 *         │   ├ hbox
 *         │   │   ├ label dot     ("●" green when ready, "○" otherwise)
 *         │   │   └ label text    ("已连接" / "连接中…" / …)
 *         │   └ label detail      (discovered ws URL, or "未发现 dsh")
 *         ├ menuseparator
 *         ├ menuitem toggle       ("暂停连接" ⇄ "启用连接")
 *         ├ menuseparator
 *         ├ menuitem panel        ("打开 dsh 面板"; disabled until discovery)
 *         └ menuitem panelToggle  ("显示助手面板" ⇄ "隐藏助手面板")
 *
 * Everything updates from `refresh()`, which bootstrap.js calls from
 * `BridgeClient.onStateChange`, discovery results, and toggle clicks — there
 * is no polling.
 */

(function attachMenu(root) {
  'use strict';

  if (!root) return;
  var ns = (root.DSHZotero = root.DSHZotero || {});

  // ---------------------------------------------------------------------------
  // Localized strings — the single exported constant object
  // ---------------------------------------------------------------------------

  /**
   * Every user-visible string, in one place, in both locales. Keys are shared
   * across locales so a test (or a caller) can swap tables freely.
   */
  var STRINGS = {
    zh: {
      menuTitle: 'dsh-zotero',
      dotReady: '●',
      dotIdle: '○',
      statusConnected: '已连接',
      statusConnecting: '连接中…',
      statusDisconnected: '未连接',
      statusPaused: '已暂停',
      toggleEnable: '启用连接',
      togglePause: '暂停连接',
      openPanel: '打开 dsh 面板',
      panelShow: '显示助手面板',
      panelHide: '隐藏助手面板',
      // Panel shell (src/panel-shell.js) chrome strings.
      panelTitle: 'dsh 助手',
      panelPlaceholder: '面板即将载入…',
      panelClose: '关闭面板',
      noDshFound: '未发现 dsh',
    },
    en: {
      menuTitle: 'dsh-zotero',
      dotReady: '●',
      dotIdle: '○',
      statusConnected: 'Connected',
      statusConnecting: 'Connecting…',
      statusDisconnected: 'Not connected',
      statusPaused: 'Paused',
      toggleEnable: 'Enable',
      togglePause: 'Pause',
      openPanel: 'Open dsh panel',
      panelShow: 'Show assistant panel',
      panelHide: 'Hide assistant panel',
      // Panel shell (src/panel-shell.js) chrome strings.
      panelTitle: 'dsh Assistant',
      panelPlaceholder: 'Panel loading soon…',
      panelClose: 'Close panel',
      noDshFound: 'No dsh found',
    },
  };

  /** Pick a table: any locale starting with `zh` gets Simplified Chinese. */
  function stringsForLocale(locale) {
    var value = typeof locale === 'string' ? locale.toLowerCase() : '';
    return value.indexOf('zh') === 0 ? STRINGS.zh : STRINGS.en;
  }

  // ---------------------------------------------------------------------------
  // Pure helpers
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

  /**
   * Derive the DSH web GUI origin from a discovered bridge URL:
   * `ws://127.0.0.1:59025/zotero/bridge` → `http://127.0.0.1:59025`.
   * The beacon only reports the `ws` URL, but the HTTP GUI serves the same
   * host and port, so swapping the scheme and dropping the path is exact.
   *
   * @param {string} wsUrl - discovered `ws(s)://host:port/…` URL.
   * @returns {string|undefined} `http(s)://host:port`, or undefined.
   */
  function webUrlFromWsUrl(wsUrl) {
    if (typeof wsUrl !== 'string' || wsUrl === '') return undefined;
    var match = /^(wss?):\/\/([^/?#]+)/i.exec(wsUrl);
    if (!match) return undefined;
    var scheme = match[1].toLowerCase() === 'wss' ? 'https' : 'http';
    return scheme + '://' + match[2];
  }

  /** Green for the connected dot; muted for every other state. */
  var GREEN = '#1a7f37';
  var MUTED = '#8a8a8a';

  /**
   * Map a BridgeClient state onto `{dot, text, color}`.
   * `connecting` and `authenticating` share one label, as do `idle` and
   * `stopped`; an explicit `paused` (user disabled the toggle) wins over the
   * client's own `stopped` state because bootstrap reports it first.
   *
   * @param {string} state - bridge state.
   * @param {object} strings - a STRINGS table.
   * @returns {{dot: string, text: string, color: string}}
   */
  function statusFor(state, strings) {
    switch (state) {
      case 'ready':
        return { dot: strings.dotReady, text: strings.statusConnected, color: GREEN };
      case 'connecting':
      case 'authenticating':
        return { dot: strings.dotIdle, text: strings.statusConnecting, color: MUTED };
      case 'paused':
        return { dot: strings.dotIdle, text: strings.statusPaused, color: MUTED };
      default:
        return { dot: strings.dotIdle, text: strings.statusDisconnected, color: MUTED };
    }
  }

  // ---------------------------------------------------------------------------
  // DOM helpers (attribute-first, so they work for XUL and plain fakes)
  // ---------------------------------------------------------------------------

  /** Set an attribute without ever throwing. */
  function setAttributeSafe(element, name, value) {
    try {
      element.setAttribute(name, String(value));
    } catch (_error) {
      // a torn-down element needs no further updates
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

  /** Label of a XUL `<menuitem>` / `<menu>`: the `label` attribute. */
  function setMenuLabel(element, text) {
    var value = String(text);
    setAttributeSafe(element, 'label', value);
    try {
      element.label = value;
    } catch (_error) {
      // the attribute above is enough
    }
  }

  /** Enable/disable a row, keeping both the property and the attribute in sync. */
  function setDisabled(element, disabled) {
    var value = disabled === true;
    try {
      element.disabled = value;
    } catch (_error) {
      // not every XUL box has a `disabled` property; the attribute still lands
    }
    if (value) {
      setAttributeSafe(element, 'disabled', 'true');
    } else {
      try {
        if (typeof element.removeAttribute === 'function') {
          element.removeAttribute('disabled');
        } else {
          setAttributeSafe(element, 'disabled', 'false');
        }
      } catch (_error) {
        // best effort
      }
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

  // ---------------------------------------------------------------------------
  // Controller
  // ---------------------------------------------------------------------------

  /**
   * Build the menubar controller.
   *
   * @param {object} options
   * @param {object} [options.strings] - STRINGS table (default English).
   * @param {Function} [options.getBridgeState] - `() => state`.
   * @param {Function} [options.isEnabled] - `() => boolean`.
   * @param {Function} [options.setEnabled] - `(boolean) => void|Promise`.
   * @param {Function} [options.getDiscoveredUrl] - `() => wsUrl|undefined`.
   * @param {Function} [options.openPanel] - `(httpUrl) => void`.
   * @param {Function} [options.isPanelVisible] - `() => boolean`; default false.
   * @param {Function} [options.togglePanel] - `() => void`; default noop.
   * @param {object} [options.document] - fallback document for mount().
   * @param {Function} [options.log] - diagnostic sink.
   * @returns {{mount: Function, unmount: Function, refresh: Function}}
   */
  function createMenuController(options) {
    var opts = options || {};
    var strings = opts.strings && typeof opts.strings === 'object'
      ? opts.strings
      : STRINGS.en;
    var getBridgeState = typeof opts.getBridgeState === 'function'
      ? opts.getBridgeState
      : null;
    var isEnabledFn = typeof opts.isEnabled === 'function' ? opts.isEnabled : null;
    var setEnabledFn = typeof opts.setEnabled === 'function' ? opts.setEnabled : null;
    var getDiscoveredUrl = typeof opts.getDiscoveredUrl === 'function'
      ? opts.getDiscoveredUrl
      : null;
    var openPanelFn = typeof opts.openPanel === 'function' ? opts.openPanel : null;
    // Task P6: the docked assistant panel is owned by bootstrap.js; the menu
    // only asks and commands, so this module stays free of Zotero/XUL refs.
    var isPanelVisibleFn = typeof opts.isPanelVisible === 'function'
      ? opts.isPanelVisible
      : function () {
        return false;
      };
    var togglePanelFn = typeof opts.togglePanel === 'function'
      ? opts.togglePanel
      : function () {};
    var fallbackDocument = opts.document;
    var log = typeof opts.log === 'function' ? opts.log : function () {};

    /** window -> mounted menu record. The only long-lived structure here. */
    var mounted = new Map();

    // -- injected reads, each failure isolated --------------------------------

    function stateNow() {
      if (!getBridgeState) return 'idle';
      try {
        var state = getBridgeState();
        return typeof state === 'string' && state !== '' ? state : 'idle';
      } catch (error) {
        log('dsh-zotero menu: getBridgeState failed: ' + messageOf(error));
        return 'idle';
      }
    }

    function enabledNow() {
      if (!isEnabledFn) return true;
      try {
        return isEnabledFn() !== false;
      } catch (error) {
        log('dsh-zotero menu: isEnabled failed: ' + messageOf(error));
        return true;
      }
    }

    function discoveredNow() {
      if (!getDiscoveredUrl) return undefined;
      try {
        var url = getDiscoveredUrl();
        return typeof url === 'string' && url !== '' ? url : undefined;
      } catch (error) {
        log('dsh-zotero menu: getDiscoveredUrl failed: ' + messageOf(error));
        return undefined;
      }
    }

    function panelVisibleNow() {
      try {
        return isPanelVisibleFn() === true;
      } catch (error) {
        log('dsh-zotero menu: isPanelVisible failed: ' + messageOf(error));
        return false;
      }
    }

    // -- per-window refresh ---------------------------------------------------

    /**
     * Push the current live state into one window's elements.
     * @param {object} record - mounted menu record.
     * @returns {{status: string, detail: string, toggle: string,
     *            panelDisabled: boolean, panelToggle: string}}
     */
    function update(record) {
      var status = statusFor(stateNow(), strings);
      setLabelText(record.dot, status.dot);
      try {
        record.dot.style.color = status.color;
      } catch (_error) {
        // a detached element has no style object
      }
      setLabelText(record.statusText, status.text);

      var url = discoveredNow();
      setLabelText(record.detail, url === undefined ? strings.noDshFound : url);

      var enabled = enabledNow();
      setMenuLabel(record.toggle, enabled ? strings.togglePause : strings.toggleEnable);

      var panelDisabled = webUrlFromWsUrl(url) === undefined;
      setDisabled(record.panel, panelDisabled);

      // The row offers the OPPOSITE of the current state: visible → 隐藏.
      var panelVisible = panelVisibleNow();
      var panelToggleLabel = panelVisible ? strings.panelHide : strings.panelShow;
      setMenuLabel(record.panelToggle, panelToggleLabel);

      return {
        status: status.text,
        detail: url === undefined ? strings.noDshFound : url,
        toggle: enabled ? strings.togglePause : strings.toggleEnable,
        panelDisabled: panelDisabled,
        panelToggle: panelToggleLabel,
      };
    }

    // -- element construction -------------------------------------------------

    /**
     * Build the full menu tree in one document.
     * @param {object} document - target document.
     * @returns {object} element handles.
     */
    function build(document) {
      function el(tag, attributes) {
        var node = makeElement(document, tag);
        if (attributes) {
          Object.keys(attributes).forEach(function (name) {
            if (attributes[name] !== undefined && attributes[name] !== null) {
              setAttributeSafe(node, name, attributes[name]);
            }
          });
        }
        return node;
      }

      var menu = el('menu', { id: 'dsh-zotero-menu' });
      setMenuLabel(menu, strings.menuTitle);

      var popup = el('menupopup');
      if (!appendSafe(menu, popup)) {
        throw new Error('could not attach the menupopup to the menu');
      }

      // Status row: one disabled, non-clickable container with two dim lines.
      var statusRow = el('vbox', { 'class': 'dsh-zotero-status' });
      setDisabled(statusRow, true);
      try {
        statusRow.style.pointerEvents = 'none';
        statusRow.style.opacity = '0.9';
      } catch (_error) {
        // inline styles are cosmetic
      }

      var statusLine = el('hbox', { 'class': 'dsh-zotero-status-line' });
      var dot = el('label', { 'class': 'dsh-zotero-status-dot' });
      var statusText = el('label', { 'class': 'dsh-zotero-status-text' });
      appendSafe(statusLine, dot);
      appendSafe(statusLine, statusText);

      var detail = el('label', { 'class': 'dsh-zotero-status-detail' });
      try {
        detail.style.opacity = '0.7';
        detail.style.fontSize = 'smaller';
        detail.style.color = MUTED;
      } catch (_error) {
        // inline styles are cosmetic
      }

      appendSafe(statusRow, statusLine);
      appendSafe(statusRow, detail);
      appendSafe(popup, statusRow);

      appendSafe(popup, el('menuseparator'));

      var toggle = el('menuitem', { 'class': 'dsh-zotero-toggle' });
      appendSafe(popup, toggle);

      appendSafe(popup, el('menuseparator'));

      var panel = el('menuitem', { 'class': 'dsh-zotero-panel' });
      setMenuLabel(panel, strings.openPanel);
      appendSafe(popup, panel);

      // Task P6: show/hide the docked assistant panel (label flips per click).
      var panelToggle = el('menuitem', { 'class': 'dsh-zotero-panel-toggle' });
      setMenuLabel(panelToggle, strings.panelShow);
      appendSafe(popup, panelToggle);

      return {
        menu: menu,
        popup: popup,
        statusRow: statusRow,
        dot: dot,
        statusText: statusText,
        detail: detail,
        toggle: toggle,
        panel: panel,
        panelToggle: panelToggle,
      };
    }

    // -- menubar lookup -------------------------------------------------------

    /**
     * Find the main menubar. Zotero's main window is XHTML hosting XUL, so
     * several lookup routes are tried in order of reliability.
     *
     * @param {object|null} win - target window.
     * @param {object} document - target document.
     * @returns {object|null} the menubar element, or null.
     */
    function findMenubar(win, document) {
      var candidates = [
        function () {
          return win && typeof win.getElementById === 'function'
            ? win.getElementById('main-menubar')
            : null;
        },
        function () {
          return document && typeof document.getElementById === 'function'
            ? document.getElementById('main-menubar')
            : null;
        },
        function () {
          return document && typeof document.querySelector === 'function'
            ? document.querySelector('#main-menubar')
            : null;
        },
        function () {
          if (!document || typeof document.getElementsByTagName !== 'function') return null;
          var bars = document.getElementsByTagName('menubar');
          return bars && bars.length > 0 ? bars[0] : null;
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

    // -- public surface -------------------------------------------------------

    /**
     * Mount the menu into one window. Idempotent: a second call for the same
     * window refreshes and returns the existing record.
     *
     * @param {object} window - Zotero window (must expose `.document`).
     * @returns {object|null} the per-window record, or null when mounting is
     *   impossible (no document / no menubar) — callers should treat null as
     *   "nothing to unmount later".
     */
    function mount(window) {
      if (!window) return null;

      var existing = mounted.get(window);
      if (existing) {
        try {
          update(existing);
        } catch (error) {
          log('dsh-zotero menu: refresh after re-mount failed: ' + messageOf(error));
        }
        return existing;
      }

      var document = window.document || fallbackDocument;
      if (!document || typeof document.createElement !== 'function') {
        log('dsh-zotero menu: window has no usable document; menu not mounted');
        return null;
      }

      var menubar = findMenubar(window, document);
      if (!menubar) {
        log('dsh-zotero menu: main-menubar not found; menu not mounted');
        return null;
      }

      var built;
      try {
        built = build(document);
      } catch (error) {
        log('dsh-zotero menu: could not build the menu: ' + messageOf(error));
        return null;
      }

      var record = {
        window: window,
        document: document,
        menubar: menubar,
        menu: built.menu,
        popup: built.popup,
        statusRow: built.statusRow,
        dot: built.dot,
        statusText: built.statusText,
        detail: built.detail,
        toggle: built.toggle,
        panel: built.panel,
        panelToggle: built.panelToggle,
        toggleHandler: null,
        panelHandler: null,
        panelToggleHandler: null,
      };

      if (!appendSafe(menubar, built.menu)) {
        log('dsh-zotero menu: could not append the menu to the menubar');
        return null;
      }

      record.toggleHandler = function () {
        var next = !enabledNow();
        if (setEnabledFn) {
          try {
            var result = setEnabledFn(next);
            if (result && typeof result.then === 'function') {
              result.then(
                function () {
                  try {
                    update(record);
                  } catch (error) {
                    log('dsh-zotero menu: post-toggle refresh failed: ' + messageOf(error));
                  }
                },
                function (error) {
                  log('dsh-zotero menu: setEnabled failed: ' + messageOf(error));
                },
              );
            }
          } catch (error) {
            log('dsh-zotero menu: setEnabled threw: ' + messageOf(error));
          }
        }
        // Optimistic local update: setEnabled writes the pref synchronously,
        // so the label and status reflect the new choice immediately; the
        // client's own onStateChange will refresh again when it settles.
        try {
          update(record);
        } catch (error) {
          log('dsh-zotero menu: toggle refresh failed: ' + messageOf(error));
        }
      };

      record.panelHandler = function () {
        var url = webUrlFromWsUrl(discoveredNow());
        if (url === undefined || !openPanelFn) return;
        try {
          openPanelFn(url);
        } catch (error) {
          log('dsh-zotero menu: openPanel failed: ' + messageOf(error));
        }
      };

      record.panelToggleHandler = function () {
        // The shell owns the real toggle (bootstrap writes the pref and
        // refreshes); here we just command it once, then re-read the label so
        // the row flips even if the callback is asynchronous.
        try {
          togglePanelFn();
        } catch (error) {
          log('dsh-zotero menu: togglePanel failed: ' + messageOf(error));
        }
        try {
          update(record);
        } catch (error) {
          log('dsh-zotero menu: panelToggle refresh failed: ' + messageOf(error));
        }
      };

      try {
        built.toggle.addEventListener('command', record.toggleHandler);
        built.panel.addEventListener('command', record.panelHandler);
        built.panelToggle.addEventListener('command', record.panelToggleHandler);
      } catch (error) {
        log('dsh-zotero menu: could not attach handlers: ' + messageOf(error));
      }

      mounted.set(window, record);
      try {
        var summary = update(record);
        log('dsh-zotero menu: mounted [' + summary.status + ' | ' + summary.detail + ']');
      } catch (error) {
        log('dsh-zotero menu: initial refresh failed: ' + messageOf(error));
      }
      return record;
    }

    /**
     * Unmount the menu from one window and drop every handler. Idempotent and
     * exception-safe: unknown windows, repeated calls, and windows that were
     * already torn down are all no-ops.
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
        if (record.toggleHandler && record.toggle) {
          record.toggle.removeEventListener('command', record.toggleHandler);
        }
      } catch (_error) {
        // the element may already be gone with its window
      }
      try {
        if (record.panelHandler && record.panel) {
          record.panel.removeEventListener('command', record.panelHandler);
        }
      } catch (_error) {
        // the element may already be gone with its window
      }
      try {
        if (record.panelToggleHandler && record.panelToggle) {
          record.panelToggle.removeEventListener('command', record.panelToggleHandler);
        }
      } catch (_error) {
        // the element may already be gone with its window
      }
      record.toggleHandler = null;
      record.panelHandler = null;
      record.panelToggleHandler = null;

      try {
        var parent = record.menu && record.menu.parentNode;
        if (parent && typeof parent.removeChild === 'function') {
          parent.removeChild(record.menu);
        }
      } catch (_error) {
        // a menu whose parent already vanished needs no further cleanup
      }
    }

    /**
     * Push live state into every mounted window. This is the single update
     * path — bootstrap.js calls it from `BridgeClient.onStateChange`, from
     * discovery results, and from toggle clicks. No polling anywhere.
     *
     * @returns {void}
     */
    function refresh() {
      mounted.forEach(function (record) {
        try {
          var summary = update(record);
          log('dsh-zotero menu: status=' + summary.status
            + ' detail=' + summary.detail
            + ' toggle=' + summary.toggle
            + ' panelToggle=' + summary.panelToggle
            + (summary.panelDisabled ? ' panel=disabled' : ''));
        } catch (error) {
          log('dsh-zotero menu: refresh failed: ' + messageOf(error));
        }
      });
    }

    return {
      mount: mount,
      unmount: unmount,
      refresh: refresh,
    };
  }

  // ---------------------------------------------------------------------------
  // Publication
  // ---------------------------------------------------------------------------

  ns.menu = {
    STRINGS: STRINGS,
    stringsForLocale: stringsForLocale,
    webUrlFromWsUrl: webUrlFromWsUrl,
    statusFor: statusFor,
    createMenuController: createMenuController,
  };
})(
  typeof this !== 'undefined' && this
    ? this
    : (typeof globalThis !== 'undefined' ? globalThis : undefined),
);
