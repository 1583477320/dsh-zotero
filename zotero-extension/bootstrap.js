/* dsh Zotero bridge — bootstrap entry for Zotero 10.
 *
 * Zotero evaluates this file as a classic bootstrap script with `Services`,
 * `Components`, and `Zotero` available as globals; there is no `window`
 * global, so the main window is always obtained from `Zotero.getMainWindow()`.
 *
 * The nine shipped modules under src/ are classic scripts (Zotero's subscript
 * loader cannot parse ESM). They are evaluated with
 * `Services.scriptloader.loadSubScriptWithOptions` into a plain object
 * (`ctx`) used as the subscript target, and they publish themselves on the
 * shared `DSHZotero` namespace. Runtime state — the bridge client, the
 * discovery client, the facade, the menubar controller — is stored on that
 * same `ctx` (or on module globals) so shutdown can always reach it, whatever
 * happens to globals in between.
 */

var chromeHandle = null;
var _ctx = null;
var _mainWindow = null;
var _unloadListener = null;
var _startupPromise = null;
var _shutdownPromise = null;
var _shutdownRequested = false;

/** Menubar UI state (src/menu.js): one controller plus the windows it serves. */
var _menuController = null;
var _mountedWindows = new Set();
var _windowsToMount = new Set();
var _discoveredWsUrl = undefined;

/** Assistant panel shell (src/panel-shell.js, Task P6): one shell + its windows. */
var _panelShell = null;
var _shellMountedWindows = new Set();

/**
 * Chat panel runtime (Task P8): one session-RPC client shared by every
 * window's panel UI, one context collector (bound to the main Zotero pane),
 * and the per-window UI controllers. The panel-client rides the SAME
 * BridgeClient as the twelve tools — a second socket would displace the
 * tool channel.
 */
var _panelClient = null;
var _contextCollector = null;
var _panelUiModule = null;
/** window -> createPanelUi() controller. */
var _panelUis = new Map();

/** Pref namespace used by this extension (second arg `true` = not under extensions.zotero.). */
var PREF_TOKEN = 'dsh-zotero.token';
var PREF_LAST_CONFIG = 'dsh-zotero.lastConfigUrl';
var PREF_ENABLED = 'dsh-zotero.enabled';
var PREF_PANEL_VISIBLE = 'dsh-zotero.panelVisible';
var PREF_SESSION_ID = 'dsh-zotero.sessionId';

/**
 * Shipped modules, in dependency order. P8's three additions keep the
 * relative constraints: panel-client AFTER bridge-client (it needs
 * `onFrame`/`send`), context AFTER tools (`extractReaderText` /
 * `createZoteroFacade`), and panel-ui LAST because it consumes the panel
 * client, the context collector and every other module. The P6 pair
 * (panel-shell then menu) keeps its original order: panel-shell receives
 * its strings table at construction, not at load time.
 */
var SHIPPED_MODULES = [
  'src/protocol.js',
  'src/discovery.js',
  'src/bridge-client.js',
  'src/panel-client.js',
  'src/tools.js',
  'src/context.js',
  'src/panel-shell.js',
  'src/menu.js',
  'src/panel-ui.js',
];

function log(message) {
  var text = 'dsh-zotero: ' + String(message);
  try {
    if (typeof Zotero !== 'undefined' && Zotero && typeof Zotero.debug === 'function') {
      Zotero.debug(text);
    }
  } catch (_error) {
    // logging must never throw
  }
  try {
    if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
      console.log(text);
    }
  } catch (_error) {
    // logging must never throw
  }
}

function logError(error) {
  try {
    if (typeof Zotero !== 'undefined' && Zotero && typeof Zotero.logError === 'function') {
      Zotero.logError(error);
    }
  } catch (_error) {
    // logging must never throw
  }
  try {
    if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
      console.error('dsh-zotero: ' + messageOf(error));
    }
  } catch (_error) {
    // logging must never throw
  }
}

function messageOf(error) {
  if (error && typeof error.message === 'string') return error.message;
  try {
    return String(error);
  } catch (_error) {
    return 'unknown error';
  }
}

function install(data, reason) {
  // Nothing to prepare: the extension has no database, migrations, or
  // first-run UI. Everything happens in startup().
}

/**
 * Zotero calls this for each main window as it loads. Mount the menubar menu
 * and the assistant panel into that window; if startup has not built the
 * controller/shell yet the window is queued and flushed as soon as they exist.
 *
 * @param {{window: Window}} [payload] - bootstrap window payload.
 * @returns {void}
 */
function onMainWindowLoad({ window } = {}) {
  try {
    mountMenuForWindow(window || null);
  } catch (error) {
    logError(error);
  }
  try {
    mountPanelShellForWindow(window || null);
  } catch (error) {
    logError(error);
  }
}

/**
 * Zotero calls this as a main window unloads. Remove that window's menu,
 * panel shell and every handler with it, so nothing survives the window it
 * was built in.
 *
 * @param {{window: Window}} [payload] - bootstrap window payload.
 * @returns {void}
 */
function onMainWindowUnload({ window } = {}) {
  try {
    unmountMenuForWindow(window || null);
  } catch (error) {
    logError(error);
  }
  try {
    unmountPanelShellForWindow(window || null);
  } catch (error) {
    logError(error);
  }
}

/**
 * Start the extension: register chrome, load the shipped modules, await full
 * Zotero initialization, then discover and connect to the local bridge.
 *
 * @param {{rootURI: string}} data - bootstrap data from Zotero.
 * @param {number} reason - bootstrap reason code.
 * @returns {Promise<void>}
 */
async function startup({ rootURI }, reason) {
  if (_startupPromise) return _startupPromise;
  _shutdownRequested = false;
  _startupPromise = _doStartup(rootURI).then(
    function () {
      // fulfilled: keep the promise so a duplicate startup() is a no-op
    },
    function (error) {
      // failed: log and allow a later startup() (e.g. after a reload) to retry
      _startupPromise = null;
      logError(error);
    },
  );
  return _startupPromise;
}

/**
 * The startup body. Every step is guarded so a partial failure leaves Zotero
 * healthy and the extension simply inert.
 *
 * @param {string} rootURI - URI of the installed XPI.
 * @returns {Promise<void>}
 */
async function _doStartup(rootURI) {
  var base = rootURI.charAt(rootURI.length - 1) === '/'
    ? rootURI
    : rootURI + '/';

  // -- 1. chrome handle ----------------------------------------------------
  try {
    var aomStartup = Components.classes['@mozilla.org/addons/addon-manager-startup;1']
      .getService(Components.interfaces.amIAddonManagerStartup);
    var manifestURI = Services.io.newURI(base + 'manifest.json');
    chromeHandle = aomStartup.registerChrome(manifestURI, [
      ['content', 'dsh-zotero', base + 'chrome/content/'],
    ]);
    log('chrome package registered');
  } catch (error) {
    // The extension ships no chrome documents; registration is a contract
    // placeholder, so a failure here is diagnostic only.
    log('chrome registration skipped: ' + messageOf(error));
  }
  // The panel's whale is delivered as an inlined data URI (chrome:// and
  // resource:// both returned FILE_NOT_FOUND for the packaged PNG on this
  // host), so no resource substitution is needed.

  // -- 2. main window ------------------------------------------------------
  try {
    _mainWindow = Zotero.getMainWindow ? Zotero.getMainWindow() : null;
  } catch (_error) {
    _mainWindow = null;
  }

  // -- 3. subscript target -------------------------------------------------
  var ctx = { rootURI: base };
  ctx._globalThis = ctx;
  // Pre-seed the namespace: whichever object the subscript loader binds as
  // top-level `this` (the target or the compartment global), the modules
  // will find and populate a DSHZotero object.
  ctx.DSHZotero = {};
  seedWindowDependencies(ctx, _mainWindow);
  _ctx = ctx;

  // -- 4. load shipped modules --------------------------------------------
  for (var i = 0; i < SHIPPED_MODULES.length; i++) {
    var modulePath = SHIPPED_MODULES[i];
    try {
      Services.scriptloader.loadSubScriptWithOptions(base + modulePath, {
        target: ctx,
        ignoreCache: true,
      });
    } catch (error) {
      throw new Error('failed to load ' + modulePath + ': ' + messageOf(error));
    }
  }

  // Some Gecko builds bind a subscript's top-level `this` to the compartment
  // global rather than the target. Relocate the namespace onto ctx in that
  // case so shutdown state is exactly where the contract says it is.
  if ((!ctx.DSHZotero || !ctx.DSHZotero.protocol)
    && typeof globalThis !== 'undefined' && globalThis && globalThis.DSHZotero) {
    ctx.DSHZotero = globalThis.DSHZotero;
  }
  var ns = ctx.DSHZotero;
  if (!ns || !ns.protocol || !ns.discovery || !ns.bridgeClient || !ns.panelClient
    || !ns.tools || !ns.context || !ns.panelShell || !ns.menu || !ns.panelUi) {
    throw new Error('shipped modules did not attach the DSHZotero namespace to the subscript target');
  }
  // Capture the module handle: _doStartup's `ns` is local, but window
  // callbacks (onMainWindowLoad) run later and still need to build UIs.
  _panelUiModule = ns.panelUi;
  log('modules loaded: ' + SHIPPED_MODULES.join(', '));

  // -- 5. assistant panel shell + menubar controller ------------------------
  // Built before any await so both UI pieces exist even if a later startup
  // step fails. Guards keep a retrying startup() from orphaning already
  // mounted UI (and drawing a second menu/panel).
  try {
    // The shell is built first so the menu's isPanelVisible/togglePanel
    // closures resolve a live shell from their very first refresh().
    if (!_panelShell) {
      _panelShell = ns.panelShell.createPanelShell({
        // Fallback document for windows that arrive before their own
        // .document is readable; mount() always prefers window.document.
        document: _mainWindow ? _mainWindow.document : null,
        strings: ns.menu.stringsForLocale(detectLocale()),
        onToggleVisible: function (win, visible) {
          writePanelVisiblePref(visible);
          refreshMenus();
        },
        log: function (message) {
          log(message);
        },
      });
      log('assistant panel shell created (locale ' + detectLocale() + ')');
    }
    mountPanelShellForWindow(_mainWindow);

    if (!_menuController) {
      _menuController = ns.menu.createMenuController({
        strings: ns.menu.stringsForLocale(detectLocale()),
        getBridgeState: currentBridgeState,
        isEnabled: isConnectionEnabled,
        setEnabled: setConnectionEnabled,
        getDiscoveredUrl: function () {
          return _discoveredWsUrl;
        },
        openPanel: openDshPanel,
        isPanelVisible: isAssistantPanelVisible,
        togglePanel: toggleAssistantPanel,
        log: function (message) {
          log(message);
        },
      });
      log('menubar controller created (locale ' + detectLocale() + ')');
    }
    // Windows whose onMainWindowLoad arrived before the UI existed.
    flushPendingMounts();
    // Zotero may call startup() after the main window is already open and
    // never fire onMainWindowLoad for it, so mount it explicitly.
    mountMenuForWindow(_mainWindow);
  } catch (error) {
    logError(error);
    _menuController = null;
    if (_panelShell) {
      try {
        _shellMountedWindows.forEach(function (win) {
          try {
            _panelShell.unmount(win);
          } catch (_unmountError) {
            // best effort
          }
        });
      } catch (_error) {
        // best effort
      }
      _shellMountedWindows.clear();
      _panelShell = null;
    }
  }

  // -- 6. await full Zotero initialization --------------------------------
  await Zotero.initializationPromise;
  if (_shutdownRequested) return;
  await Zotero.unlockPromise;
  if (_shutdownRequested) return;
  await Zotero.uiReadyPromise;
  if (_shutdownRequested) return;
  if (Zotero.closing) {
    log('Zotero is closing; bridge not started');
    return;
  }

  // Refresh window-dependent references now that the UI is ready, and make
  // sure the subscript target has live timers/WebSocket/fetch for the modules
  // that resolve them lazily in their constructors.
  try {
    _mainWindow = (Zotero.getMainWindow && Zotero.getMainWindow()) || _mainWindow;
  } catch (_error) {
    // keep the earlier reference
  }
  seedWindowDependencies(ctx, _mainWindow);

  // Retry the menubar mount and the panel shell against the fully built UI;
  // both mounts are idempotent per window, so this is a no-op when the early
  // mount already succeeded.
  mountMenuForWindow(_mainWindow);
  mountPanelShellForWindow(_mainWindow);

  // -- 7. resolve host dependencies ---------------------------------------
  var WebSocketImpl = resolveWebSocket(ctx, _mainWindow);
  if (!WebSocketImpl) {
    log('ERROR: no WebSocket constructor available (checked subscript target, main window, hidden window); bridge not started');
    return;
  }
  var fetchImpl = resolveFetch(ctx, _mainWindow);
  if (!fetchImpl) {
    log('ERROR: no fetch implementation available; discovery is impossible, bridge not started');
    return;
  }

  var ZoteroPane = resolveZoteroPane(_mainWindow);
  var Zotero_Tabs = resolveZoteroTabs(_mainWindow);

  var facade = ns.tools.createZoteroFacade({
    Zotero: Zotero,
    ZoteroPane: ZoteroPane,
    Zotero_Tabs: Zotero_Tabs,
    getMainWindow: function () {
      try {
        return Zotero.getMainWindow ? Zotero.getMainWindow() : null;
      } catch (_error) {
        return null;
      }
    },
  });

  // -- 8. token ------------------------------------------------------------
  var token = await readBridgeToken();
  if (_shutdownRequested) return;

  // -- 9. discovery --------------------------------------------------------
  var discovery = ns.discovery.createDiscovery({
    fetchImpl: fetchImpl,
    rememberedUrl: readRememberedConfigUrl(),
    onFound: function (configUrl, payload) {
      rememberConfigUrl(configUrl);
      // Expose the discovered ws URL to the menu (status detail + panel row).
      if (payload && typeof payload.wsUrl === 'string' && payload.wsUrl !== '') {
        _discoveredWsUrl = payload.wsUrl;
      }
      refreshMenus();
    },
    log: function (message) {
      log(message);
    },
  });

  // -- 10. bridge client ---------------------------------------------------
  var client = new ns.bridgeClient.BridgeClient({
    WebSocketImpl: WebSocketImpl,
    token: token,
    caps: {
      zoteroVersion: typeof Zotero.version === 'string' ? Zotero.version : '',
      readOnly: false,
      supportsReaderText: true,
    },
    probe: async function () {
      var config = await discovery.discover();
      return config ? config.wsUrl : undefined;
    },
    onToolCall: async function (frame) {
      var outcome = await ns.tools.executeTool(facade, frame.name, frame.args);
      if (outcome.ok) return outcome.value;
      var failure = new Error(outcome.error.message);
      failure.code = outcome.error.code;
      throw failure;
    },
    onStateChange: function (state) {
      log('bridge state: ' + state);
      // The menu is driven exclusively by this callback — never by polling.
      refreshMenus();
      // So is the chat panel's disconnect banner / composer gate. The
      // shipped BridgeClient exposes onStateChange only as a constructor
      // option, so bootstrap is the push seam for panel-ui.js.
      notifyPanelBridgeState(state);
    },
    log: function (message) {
      log(message);
    },
  });

  if (_shutdownRequested) {
    try {
      await client.stop();
    } catch (_error) {
      // ignore
    }
    return;
  }

  // -- 11. publish state on the subscript target ---------------------------
  ctx.bridgeClient = client;
  ctx.discovery = discovery;
  ctx.facade = facade;
  ctx.stopping = false;

  // -- 11b. panel session-RPC + context collector (Task P8) ----------------
  // Both are built AFTER the BridgeClient so the panel can share its socket,
  // and BEFORE the window mounts so a freshly opened panel is never drawn
  // twice. Every step is guarded: a failure here must not take the twelve
  // tools down with it.
  if (!_panelClient) {
    try {
      _panelClient = ns.panelClient.createPanelClient({
        bridgeClient: client,
        strings: ns.panelUi.stringsForLocale(detectLocale()),
        log: function (message) {
          log(message);
        },
      });
      log('panel session-RPC client created');
    } catch (error) {
      logError(error);
      _panelClient = null;
    }
  }
  if (!_contextCollector) {
    try {
      _contextCollector = ns.context.createContextCollector({
        Zotero: Zotero,
        ZoteroPane: ZoteroPane,
        Zotero_Tabs: Zotero_Tabs,
        getMainWindow: function () {
          try {
            return Zotero.getMainWindow ? Zotero.getMainWindow() : null;
          } catch (_error) {
            return null;
          }
        },
        strings: contextStringsForLocale(detectLocale()),
        log: function (message) {
          log(message);
        },
      });
      log('panel context collector created');
    } catch (error) {
      // The collector is optional: the chip then always reports 无可附加的上下文.
      logError(error);
      _contextCollector = null;
    }
  }

  if (_shutdownRequested) {
    teardownPanelRuntime();
    try {
      await client.stop();
    } catch (_error) {
      // ignore
    }
    return;
  }

  // Fill every window whose shell mounted before the RPC layer existed
  // (onMainWindowLoad can arrive while startup is still awaiting Zotero).
  _shellMountedWindows.forEach(function (win) {
    mountPanelUiForWindow(win);
  });

  // -- 12. window unload listener ------------------------------------------
  if (_mainWindow && typeof _mainWindow.addEventListener === 'function') {
    _unloadListener = function () {
      log('main window unloaded; stopping bridge client');
      void stopClientSafely();
    };
    try {
      _mainWindow.addEventListener('unload', _unloadListener);
    } catch (error) {
      log('could not register unload listener: ' + messageOf(error));
      _unloadListener = null;
    }
  }

  // -- 13. connect ---------------------------------------------------------
  // Respect the persisted toggle: when the user paused the connection the
  // client stays idle until they click 启用连接 in the menu.
  var enabledAtStart = isConnectionEnabled();
  if (enabledAtStart) {
    client.start();
  } else {
    log('connection disabled by user (' + PREF_ENABLED + '=false); client left idle');
  }
  log('ready (Zotero ' + (typeof Zotero.version === 'string' ? Zotero.version : '?')
    + ', token ' + (token === '' ? 'EMPTY' : 'present')
    + ', connection ' + (enabledAtStart ? 'on' : 'paused') + ')');
}

/**
 * Copy window-scoped host dependencies onto the subscript target so the
 * classic scripts can use them regardless of which globals Gecko exposes to
 * the bootstrap sandbox.
 *
 * @param {object} ctx - subscript target.
 * @param {object|null} win - main window.
 * @returns {void}
 */
function seedWindowDependencies(ctx, win) {
  if (!ctx || !win) return;
  if (typeof ctx.setTimeout !== 'function' && typeof win.setTimeout === 'function') {
    try {
      ctx.setTimeout = win.setTimeout.bind(win);
    } catch (_error) {
      ctx.setTimeout = win.setTimeout;
    }
  }
  if (typeof ctx.clearTimeout !== 'function' && typeof win.clearTimeout === 'function') {
    try {
      ctx.clearTimeout = win.clearTimeout.bind(win);
    } catch (_error) {
      ctx.clearTimeout = win.clearTimeout;
    }
  }
  if (typeof ctx.WebSocket !== 'function' && typeof win.WebSocket === 'function') {
    try {
      ctx.WebSocket = win.WebSocket;
    } catch (_error) {
      // leave unset; the resolver will try the hidden window
    }
  }
  if (typeof ctx.fetch !== 'function' && typeof win.fetch === 'function') {
    try {
      ctx.fetch = win.fetch.bind(win);
    } catch (_error) {
      ctx.fetch = win.fetch;
    }
  }
  if (typeof ctx.URL !== 'function' && typeof win.URL === 'function') {
    try {
      ctx.URL = win.URL;
    } catch (_error) {
      // the protocol module has a regex fallback
    }
  }
  if (typeof ctx.AbortController !== 'function' && typeof win.AbortController === 'function') {
    try {
      ctx.AbortController = win.AbortController;
    } catch (_error) {
      // the client works without abort support
    }
  }
}

/**
 * Find a WebSocket constructor, in the contract's order:
 * subscript target, main window, hidden DOM window.
 *
 * @param {object} ctx - subscript target.
 * @param {object|null} win - main window.
 * @returns {Function|null} a constructable WebSocket, or null.
 */
function resolveWebSocket(ctx, win) {
  var candidates = [];
  if (ctx && typeof ctx.WebSocket === 'function') candidates.push(ctx.WebSocket);
  if (win && typeof win.WebSocket === 'function') candidates.push(win.WebSocket);
  try {
    var hidden = Services.appShell && Services.appShell.hiddenDOMWindow;
    if (hidden && typeof hidden.WebSocket === 'function') candidates.push(hidden.WebSocket);
  } catch (_error) {
    // hidden window unavailable
  }
  for (var i = 0; i < candidates.length; i++) {
    // Return a thin wrapper so the constructor never depends on `this`
    // being a particular window; the BridgeClient always uses `new`.
    return (function bindConstructor(Constructor) {
      return function WebSocketBridge(url) {
        return new Constructor(url);
      };
    })(candidates[i]);
  }
  return null;
}

/**
 * Find a `fetch` implementation: subscript target, main window, hidden window.
 *
 * @param {object} ctx - subscript target.
 * @param {object|null} win - main window.
 * @returns {Function|null} fetch, or null.
 */
function resolveFetch(ctx, win) {
  if (ctx && typeof ctx.fetch === 'function') return ctx.fetch;
  if (win && typeof win.fetch === 'function') {
    try {
      return win.fetch.bind(win);
    } catch (_error) {
      return win.fetch;
    }
  }
  try {
    var hidden = Services.appShell && Services.appShell.hiddenDOMWindow;
    if (hidden && typeof hidden.fetch === 'function') return hidden.fetch.bind(hidden);
  } catch (_error) {
    // hidden window unavailable
  }
  return null;
}

/** The active Zotero pane, preferring the main window's global. */
function resolveZoteroPane(win) {
  if (win && win.ZoteroPane) return win.ZoteroPane;
  try {
    if (typeof Zotero.getActiveZoteroPane === 'function') return Zotero.getActiveZoteroPane();
  } catch (_error) {
    // pane not ready
  }
  return null;
}

/** The tab bar, preferring the main window's global. */
function resolveZoteroTabs(win) {
  if (win && win.Zotero_Tabs) return win.Zotero_Tabs;
  return null;
}

/**
 * Read the bridge token: pref override first, then the persisted file under
 * `~/.dsh/zotero-bridge-token` via `IOUtils`, with `Zotero.File` as a
 * fallback. An empty result is still a valid outcome — the server rejects it
 * and the client retries, which the log makes obvious.
 *
 * @returns {Promise<string>} the token (possibly empty).
 */
async function readBridgeToken() {
  try {
    var pref = Zotero.Prefs.get(PREF_TOKEN, true);
    if (typeof pref === 'string' && pref.trim() !== '') {
      log('token from ' + PREF_TOKEN + ' pref');
      return pref.trim();
    }
  } catch (_error) {
    // pref unset or Zotero.Prefs unavailable
  }

  var file = bridgeTokenPath();
  if (file) {
    try {
      if (typeof IOUtils !== 'undefined' && IOUtils && typeof IOUtils.readUTF8 === 'function') {
        var contents = await IOUtils.readUTF8(file);
        if (typeof contents === 'string' && contents.trim() !== '') {
          log('token from ' + file);
          return contents.trim();
        }
      }
    } catch (_error) {
      // file missing or unreadable
    }
    try {
      if (Zotero.File && typeof Zotero.File.getContentsAsync === 'function') {
        var fallback = await Zotero.File.getContentsAsync(file);
        if (typeof fallback === 'string' && fallback.trim() !== '') {
          log('token from ' + file);
          return fallback.trim();
        }
      }
    } catch (_error) {
      // file missing or unreadable
    }
  }

  log('WARNING: no bridge token found (set the ' + PREF_TOKEN
    + ' pref or create the token file); connecting with an empty token');
  return '';
}

/** Absolute path of `~/.dsh/zotero-bridge-token`, or null when unknown. */
function bridgeTokenPath() {
  var home = null;
  try {
    home = Services.dirsvc.get('Home', Components.interfaces.nsIFile).path;
  } catch (_error) {
    home = null;
  }
  if (!home) {
    try {
      if (typeof OS !== 'undefined' && OS && OS.Constants && OS.Constants.Path) {
        home = OS.Constants.Path.homeDir;
      }
    } catch (_error) {
      home = null;
    }
  }
  if (typeof home !== 'string' || home === '') return null;
  var separator = home.indexOf('\\') !== -1 ? '\\' : '/';
  var trimmed = home;
  while (trimmed.length > 1
    && (trimmed.charAt(trimmed.length - 1) === '/' || trimmed.charAt(trimmed.length - 1) === '\\')) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed + separator + '.dsh' + separator + 'zotero-bridge-token';
}

/** Last successful discovery config URL, when remembered. */
function readRememberedConfigUrl() {
  try {
    var value = Zotero.Prefs.get(PREF_LAST_CONFIG, true);
    if (typeof value === 'string' && value !== '') return value;
  } catch (_error) {
    // pref unset
  }
  return undefined;
}

/** Persist the config URL that actually answered, for the next discovery pass. */
function rememberConfigUrl(configUrl) {
  try {
    Zotero.Prefs.set(PREF_LAST_CONFIG, configUrl, true);
  } catch (_error) {
    // persistence is best effort
  }
}

// ---------------------------------------------------------------------------
// Menubar UI and the connection toggle
// ---------------------------------------------------------------------------

/**
 * UI locale for string selection. Zotero exposes `Zotero.locale`; the Intl
 * and Gecko service locales are fallbacks. Any `zh*` locale gets the
 * Simplified Chinese table in `src/menu.js`.
 *
 * @returns {string} a BCP-47-ish locale tag, or `'en'`.
 */
function detectLocale() {
  var locale = '';
  try {
    if (typeof Zotero !== 'undefined' && Zotero && typeof Zotero.locale === 'string') {
      locale = Zotero.locale;
    }
  } catch (_error) {
    // locale not available yet
  }
  if (!locale) {
    try {
      if (typeof Zotero !== 'undefined' && Zotero && Zotero.Intl
        && typeof Zotero.Intl.locale === 'string') {
        locale = Zotero.Intl.locale;
      }
    } catch (_error) {
      // locale not available yet
    }
  }
  if (!locale) {
    try {
      if (typeof Services !== 'undefined' && Services.locale
        && typeof Services.locale.appLocaleAsBCP47 === 'string') {
        locale = Services.locale.appLocaleAsBCP47;
      }
    } catch (_error) {
      // locale service not available
    }
  }
  return locale || 'en';
}

/**
 * Whether the connection is enabled. Only an explicit `false` disables it,
 * so a missing pref (fresh install) defaults to on.
 *
 * @returns {boolean} true unless the user paused the connection.
 */
function isConnectionEnabled() {
  try {
    return Zotero.Prefs.get(PREF_ENABLED, true) !== false;
  } catch (_error) {
    return true;
  }
}

/** Persist the toggle; persistence is best effort and never blocks the UI. */
function writeEnabledPref(value) {
  try {
    Zotero.Prefs.set(PREF_ENABLED, value === true, true);
  } catch (error) {
    log('could not persist ' + PREF_ENABLED + ': ' + messageOf(error));
  }
}

/**
 * The live state shown in the menu. A user pause (`dsh-zotero.enabled=false`)
 * wins over the client's own `stopped` so the row reads 已暂停 rather than
 * 未连接 while the toggle offers 启用连接.
 *
 * @returns {string} `paused`, or the BridgeClient state (`idle` when absent).
 */
function currentBridgeState() {
  if (!isConnectionEnabled()) return 'paused';
  var ctx = _ctx;
  var client = ctx ? ctx.bridgeClient : null;
  if (!client) return 'idle';
  var state = client.state;
  return typeof state === 'string' && state !== '' ? state : 'idle';
}

/**
 * Apply the connection toggle for the whole Zotero instance. The pref is
 * written first — synchronously — so the menu's optimistic refresh is correct
 * immediately; the client's own `onStateChange` then refreshes again as the
 * transition settles. `stop()` suppresses reconnects, and a later `start()`
 * reverses it, so pause/resume reuses the same client instance.
 *
 * @param {boolean} enabled - true to (re)connect, false to pause.
 * @returns {Promise<void>}
 */
async function setConnectionEnabled(enabled) {
  var value = enabled === true;
  writeEnabledPref(value);

  var ctx = _ctx;
  var client = ctx ? ctx.bridgeClient : null;

  if (!value) {
    if (client) {
      try {
        await client.stop();
      } catch (error) {
        logError(error);
      }
    }
    log('connection paused by user');
  } else if (client) {
    try {
      client.start();
    } catch (error) {
      logError(error);
    }
    log('connection resumed by user');
  } else {
    // startup() is still assembling the client; its step 13 reads the pref
    // we just wrote and starts it, so no work is needed here.
    log('connection enabled by user; startup will start the bridge client');
  }

  refreshMenus();
}

/** Push live state into every mounted menu; never throws. */
function refreshMenus() {
  try {
    if (_menuController) _menuController.refresh();
  } catch (error) {
    logError(error);
  }
}

// ---------------------------------------------------------------------------
// Assistant panel visibility (Task P6)
// ---------------------------------------------------------------------------

/**
 * Saved panel visibility. Only an explicit `false` hides the panel, so a
 * missing pref (fresh install) defaults to shown.
 *
 * @returns {boolean} true unless the user hid the panel.
 */
function readPanelVisiblePref() {
  try {
    return Zotero.Prefs.get(PREF_PANEL_VISIBLE, true) !== false;
  } catch (_error) {
    return true;
  }
}

/** Persist the panel visibility; best effort and never blocks the UI. */
function writePanelVisiblePref(value) {
  try {
    Zotero.Prefs.set(PREF_PANEL_VISIBLE, value === true, true);
  } catch (error) {
    log('could not persist ' + PREF_PANEL_VISIBLE + ': ' + messageOf(error));
  }
}

/** Menu dep: is the assistant panel visible? (main window; false when absent). */
function isAssistantPanelVisible() {
  return _panelShell ? _panelShell.isVisible(_mainWindow) : false;
}

/**
 * Menu dep: flip the assistant panel in the main window. The shell's own
 * `onToggleVisible` then writes the pref and refreshes every menu.
 *
 * @returns {void}
 */
function toggleAssistantPanel() {
  if (!_panelShell || !_mainWindow) return;
  try {
    _panelShell.setVisible(_mainWindow, !_panelShell.isVisible(_mainWindow));
  } catch (error) {
    logError(error);
  }
}

/**
 * Apply the saved visibility to one freshly mounted window. Skipped when the
 * shell already matches the pref, so startup does not emit a redundant toggle
 * (the pref is written only on real user toggles).
 *
 * @param {object} win - target window.
 * @returns {void}
 */
function applySavedPanelVisibility(win) {
  if (!_panelShell || !win) return;
  try {
    var saved = readPanelVisiblePref();
    if (_panelShell.isVisible(win) !== saved) {
      _panelShell.setVisible(win, saved);
    }
  } catch (error) {
    logError(error);
  }
}

// ---------------------------------------------------------------------------
// Chat panel UI (Task P8)
// ---------------------------------------------------------------------------

/**
 * Raw BridgeClient lifecycle state for the chat UI. Unlike
 * {@link currentBridgeState} (which reports the user's `paused` toggle to
 * the menu), the panel only cares whether the socket is `ready`: the
 * composer gate is `state === 'ready'` and the disconnect banner shows for
 * every other live state.
 *
 * @returns {string} `idle` | `connecting` | `authenticating` | `ready` | `stopped`.
 */
function panelBridgeState() {
  var ctx = _ctx;
  var client = ctx ? ctx.bridgeClient : null;
  if (!client) return 'idle';
  var state = client.state;
  return typeof state === 'string' && state !== '' ? state : 'idle';
}

/** Best-effort zh/en label table for `src/context.js` item summaries. */
function contextStringsForLocale(locale) {
  var value = typeof locale === 'string' ? locale.toLowerCase() : '';
  if (value.indexOf('zh') === 0) {
    return {
      title: '标题',
      itemType: '类型',
      year: '年份',
      author: '作者',
      collections: '分类',
      abstract: '摘要',
    };
  }
  return {
    title: 'Title',
    itemType: 'Type',
    year: 'Year',
    author: 'Author',
    collections: 'Collections',
    abstract: 'Abstract',
  };
}

/** Read the persisted chat session id (`dsh-zotero.sessionId`). */
function readSessionIdPref() {
  try {
    var value = Zotero.Prefs.get(PREF_SESSION_ID, true);
    return typeof value === 'string' ? value : '';
  } catch (_error) {
    return '';
  }
}

/** Persist the chat session id; best effort, never blocks the UI. */
function writeSessionIdPref(sessionId) {
  try {
    if (typeof sessionId === 'string' && sessionId !== '') {
      Zotero.Prefs.set(PREF_SESSION_ID, sessionId, true);
    }
  } catch (error) {
    log('could not persist ' + PREF_SESSION_ID + ': ' + messageOf(error));
  }
}

/** Push one BridgeClient lifecycle transition into every live panel UI. */
function notifyPanelBridgeState(state) {
  _panelUis.forEach(function (ui, win) {
    try {
      ui.setBridgeState(state);
    } catch (error) {
      log('panel UI in window ' + String(win && win.location ? win.location.href : '?')
        + ' rejected bridge state: ' + messageOf(error));
    }
  });
}

/**
 * Build and render one window's chat UI into that window's shell body.
 * Called from {@link mountPanelShellForWindow} (so late windows get a UI)
 * and from startup step 11b (so early windows get one the moment the RPC
 * layer exists). Idempotent per window.
 *
 * @param {object|null} win - target window.
 * @returns {boolean} true when a UI now owns this window's body.
 */
function mountPanelUiForWindow(win) {
  if (!win || !_panelShell || !_panelUiModule || !_panelClient) return false;
  if (_panelUis.has(win)) return true;

  var body;
  try {
    body = _panelShell.getBody(win);
  } catch (error) {
    logError(error);
    return false;
  }
  if (!body) return false;

  var locale = detectLocale();
  var ui;
  try {
    ui = _panelUiModule.createPanelUi({
      container: body,
      document: win.document,
      panelClient: _panelClient,
      bridgeClient: _ctx ? _ctx.bridgeClient : null,
      contextCollector: _contextCollector,
      strings: _panelUiModule.stringsForLocale(locale),
      locale: locale,
      log: function (message) {
        log(message);
      },
      getBridgeState: panelBridgeState,
      now: function () {
        return Date.now();
      },
      saveSessionId: writeSessionIdPref,
      loadSessionId: readSessionIdPref,
      // Explicit window timers: the addon sandbox may not expose a global
      // setTimeout, and the selection poll (and status TTL) must not silently
      // die without one. A Gecko window always has both.
      setTimeoutImpl: function (fn, delay) {
        try { return win.setTimeout(fn, delay); } catch (_error) { return 0; }
      },
      clearTimeoutImpl: function (id) {
        try { win.clearTimeout(id); } catch (_error) { /* already fired */ }
      },
    });
  } catch (error) {
    // The panel keeps its placeholder; the tools are unaffected.
    logError(error);
    return false;
  }

  // Register first so a synchronous failure in render() is still torn down.
  _panelUis.set(win, ui);
  try {
    ui.render();
    log('chat panel UI mounted (locale ' + locale + ')');
    return true;
  } catch (error) {
    _panelUis.delete(win);
    try {
      ui.dispose();
    } catch (_disposeError) {
      // best effort
    }
    logError(error);
    return false;
  }
}

/** Dispose one window's chat UI (listeners, timers, DOM). Never throws out. */
function disposePanelUiForWindow(win) {
  if (!win) return;
  var ui = _panelUis.get(win);
  if (!ui) return;
  _panelUis.delete(win);
  try {
    ui.dispose();
  } catch (error) {
    logError(error);
  }
}

/** Dispose every panel UI and the shared RPC/collector layer. */
function teardownPanelRuntime() {
  _panelUis.forEach(function (ui, win) {
    try {
      ui.dispose();
    } catch (error) {
      log('panel UI teardown failed for window '
        + String(win && win.location ? win.location.href : '?') + ': ' + messageOf(error));
    }
  });
  _panelUis.clear();

  if (_panelClient) {
    try {
      // Rejects every pending rpc/respond and unsubscribes from bridge frames.
      _panelClient.dispose();
    } catch (error) {
      logError(error);
    }
  }
  _panelClient = null;
  _contextCollector = null;
}

/**
 * Mount the menu into one window. Windows that arrive before the controller
 * exists are queued in `_windowsToMount` and flushed by startup().
 *
 * @param {object|null} win - target window.
 * @returns {boolean} true when a menu record now exists for this window.
 */
function mountMenuForWindow(win) {
  if (!win) return false;
  if (!_menuController) {
    _windowsToMount.add(win);
    return false;
  }
  try {
    var record = _menuController.mount(win);
    if (record) {
      _mountedWindows.add(win);
      return true;
    }
  } catch (error) {
    logError(error);
  }
  return false;
}

/**
 * Mount the assistant panel shell into one window and apply the saved
 * visibility. Windows that arrive before the shell exists share the same
 * `_windowsToMount` queue as the menu, so one flush covers both.
 *
 * @param {object|null} win - target window.
 * @returns {boolean} true when the shell now has a mount for this window.
 */
function mountPanelShellForWindow(win) {
  if (!win) return false;
  if (!_panelShell) {
    _windowsToMount.add(win);
    return false;
  }
  try {
    var record = _panelShell.mount(win);
    if (record) {
      _shellMountedWindows.add(win);
      applySavedPanelVisibility(win);
      // Fill the body with the chat UI when the RPC layer already exists;
      // startup step 11b mounts the UIs of windows that beat it here.
      mountPanelUiForWindow(win);
      return true;
    }
  } catch (error) {
    logError(error);
  }
  return false;
}

/** Mount every window that queued up before the menu controller / shell were built. */
function flushPendingMounts() {
  if (_windowsToMount.size === 0) return;
  var pending = Array.from(_windowsToMount);
  _windowsToMount.clear();
  for (var i = 0; i < pending.length; i++) {
    mountMenuForWindow(pending[i]);
    mountPanelShellForWindow(pending[i]);
  }
}

/** Remove the menu from one window; safe for unknown or already-unmounted windows. */
function unmountMenuForWindow(win) {
  if (!win) return;
  _windowsToMount.delete(win);
  _mountedWindows.delete(win);
  try {
    if (_menuController) _menuController.unmount(win);
  } catch (error) {
    logError(error);
  }
}

/**
 * Remove the assistant panel from one window; safe for unknown or
 * already-unmounted windows. Does not touch the visibility pref.
 *
 * @param {object|null} win - target window.
 * @returns {void}
 */
function unmountPanelShellForWindow(win) {
  if (!win) return;
  _windowsToMount.delete(win);
  _shellMountedWindows.delete(win);
  // Dispose the chat UI FIRST: it still has a live body to clean up, and
  // its panel-client subscription must go before the shell removes the node.
  disposePanelUiForWindow(win);
  try {
    if (_panelShell) _panelShell.unmount(win);
  } catch (error) {
    logError(error);
  }
}

/**
 * Open the DSH web GUI in the system browser. The discovery beacon only
 * reports the `ws://` bridge URL; the HTTP GUI serves the same host:port, and
 * `src/menu.js` has already reduced it to `http://host:port` before calling.
 *
 * @param {string} url - `http://127.0.0.1:<port>`.
 * @returns {void}
 */
function openDshPanel(url) {
  if (typeof url !== 'string' || url === '') return;

  try {
    if (typeof Zotero !== 'undefined' && Zotero && typeof Zotero.launchURL === 'function') {
      Zotero.launchURL(url);
      log('opened ' + url + ' via Zotero.launchURL');
      return;
    }
  } catch (error) {
    log('Zotero.launchURL failed: ' + messageOf(error));
  }

  try {
    if (typeof Services !== 'undefined' && Services.io && Services.launcher
      && typeof Services.launcher.openURI === 'function') {
      Services.launcher.openURI(Services.io.newURI(url), null);
      log('opened ' + url + ' via Services.launcher');
      return;
    }
  } catch (error) {
    log('Services.launcher failed: ' + messageOf(error));
  }

  try {
    var external = Components.classes['@mozilla.org/uriloader/external-protocol-service;1']
      .getService(Components.interfaces.nsIExternalProtocolService);
    external.loadURI(Services.io.newURI(url), null);
    log('opened ' + url + ' via the external protocol service');
    return;
  } catch (error) {
    log('external protocol service failed: ' + messageOf(error));
  }

  try {
    var win = (typeof Zotero !== 'undefined' && Zotero && Zotero.getMainWindow)
      ? Zotero.getMainWindow()
      : null;
    if (win && typeof win.open === 'function') {
      win.open(url);
      log('opened ' + url + ' via window.open');
      return;
    }
  } catch (error) {
    log('window.open failed: ' + messageOf(error));
  }

  log('could not open ' + url);
}

/** Stop the current client if one exists; never throws. */
async function stopClientSafely() {
  var ctx = _ctx;
  if (!ctx) return;
  try {
    ctx.stopping = true;
  } catch (_error) {
    // the target may already be torn down
  }
  var client = null;
  try {
    client = ctx.bridgeClient;
    ctx.bridgeClient = null;
  } catch (_error) {
    client = null;
  }
  if (!client) return;
  try {
    await client.stop();
  } catch (error) {
    logError(error);
  }
}

/**
 * Stop the extension: menus, client, timers, unload listener, chrome handle,
 * and the shared namespace. Idempotent and exception-safe by construction —
 * Zotero calls this during shutdown and a throw here would strand the process.
 *
 * @param {object} data - bootstrap data from Zotero.
 * @param {number} reason - bootstrap reason code.
 * @returns {Promise<void>}
 */
async function shutdown(data, reason) {
  _shutdownRequested = true;
  if (_shutdownPromise) return _shutdownPromise;
  _shutdownPromise = _doShutdown().then(
    function () {},
    function (error) {
      logError(error);
    },
  );
  return _shutdownPromise;
}

/** The shutdown body. */
async function _doShutdown() {
  // 1. Unmount every window's menubar menu and null the controller so any
  //    late state-change callback (the client can still emit one below)
  //    becomes an immediate no-op.
  try {
    if (_menuController) {
      _mountedWindows.forEach(function (win) {
        try {
          _menuController.unmount(win);
        } catch (error) {
          logError(error);
        }
      });
    }
  } catch (error) {
    logError(error);
  }
  _mountedWindows.clear();
  _windowsToMount.clear();
  _menuController = null;

  // 1a. Dispose every chat panel UI and the shared session-RPC client
  //     (Task P8). This must run BEFORE the shell unmount: the UIs still
  //     have live bodies to clean and pending rpcs to reject.
  teardownPanelRuntime();

  // 1b. Unmount the assistant panel shell from every window (removes the
  //     splitter, panel, stylesheet and handlers) and drop the reference so
  //     any late toggle callback becomes an immediate no-op.
  try {
    if (_panelShell) {
      _shellMountedWindows.forEach(function (win) {
        try {
          _panelShell.unmount(win);
        } catch (error) {
          logError(error);
        }
      });
    }
  } catch (error) {
    logError(error);
  }
  _shellMountedWindows.clear();
  _panelShell = null;

  // 2. Stop the bridge client (also clears its hello/watchdog/reconnect timers).
  try {
    await stopClientSafely();
  } catch (error) {
    logError(error);
  }

  // 3. Remove the window unload listener from the same window it was added to.
  try {
    if (_unloadListener) {
      var win = null;
      try {
        win = Zotero.getMainWindow ? Zotero.getMainWindow() : null;
      } catch (_error) {
        win = _mainWindow;
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('unload', _unloadListener);
      }
    }
  } catch (error) {
    logError(error);
  }
  _unloadListener = null;

  // 4. Drop state from the subscript target and the shared namespace.
  var ctx = _ctx;
  if (ctx) {
    try {
      delete ctx.discovery;
      delete ctx.facade;
      delete ctx.stopping;
      delete ctx.DSHZotero;
    } catch (_error) {
      // deleting properties from a torn-down target is best effort
    }
  }
  try {
    if (typeof globalThis !== 'undefined' && globalThis && globalThis.DSHZotero) {
      delete globalThis.DSHZotero;
    }
  } catch (_error) {
    // ignore
  }

  // 5. Release the chrome package.
  try {
    if (chromeHandle) {
      chromeHandle.destruct();
      chromeHandle = null;
    }
  } catch (error) {
    logError(error);
  }

  _ctx = null;
  _mainWindow = null;
  _discoveredWsUrl = undefined;
  _panelUiModule = null;
  _startupPromise = null;
  _shutdownPromise = null;
  log('shutdown complete');
}

/**
 * Remove extension preferences on uninstall. The persisted token file under
 * `~/.dsh` is intentionally left alone: it belongs to the DSH home, not to
 * this extension, and other tooling may share it.
 *
 * @param {object} data - bootstrap data from Zotero.
 * @param {number} reason - bootstrap reason code.
 * @returns {Promise<void>}
 */
async function uninstall(data, reason) {
  var prefs = [
    PREF_TOKEN,
    PREF_LAST_CONFIG,
    PREF_ENABLED,
    PREF_PANEL_VISIBLE,
    PREF_SESSION_ID,
  ];
  for (var i = 0; i < prefs.length; i++) {
    try {
      if (typeof Zotero !== 'undefined' && Zotero && Zotero.Prefs) {
        Zotero.Prefs.clear(prefs[i], true);
      }
    } catch (_error) {
      // pref service may already be gone
    }
  }
}
