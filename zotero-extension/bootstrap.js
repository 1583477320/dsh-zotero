/* dsh Zotero bridge — bootstrap entry for Zotero 10.
 *
 * Zotero evaluates this file as a classic bootstrap script with `Services`,
 * `Components`, and `Zotero` available as globals; there is no `window`
 * global, so the main window is always obtained from `Zotero.getMainWindow()`.
 *
 * The four shipped modules under src/ are classic scripts (Zotero's subscript
 * loader cannot parse ESM). They are evaluated with
 * `Services.scriptloader.loadSubScriptWithOptions` into a plain object
 * (`ctx`) used as the subscript target, and they publish themselves on the
 * shared `DSHZotero` namespace. Runtime state — the bridge client, the
 * discovery client, the facade — is stored on that same `ctx` so shutdown can
 * always reach it, whatever happens to globals in between.
 */

var chromeHandle = null;
var _ctx = null;
var _mainWindow = null;
var _unloadListener = null;
var _startupPromise = null;
var _shutdownPromise = null;
var _shutdownRequested = false;

/** Pref namespace used by this extension (second arg `true` = not under extensions.zotero.). */
var PREF_TOKEN = 'dsh-zotero.token';
var PREF_LAST_CONFIG = 'dsh-zotero.lastConfigUrl';

/** Shipped modules, in dependency order: protocol first. */
var SHIPPED_MODULES = [
  'src/protocol.js',
  'src/discovery.js',
  'src/bridge-client.js',
  'src/tools.js',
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
  if (!ns || !ns.protocol || !ns.discovery || !ns.bridgeClient || !ns.tools) {
    throw new Error('shipped modules did not attach the DSHZotero namespace to the subscript target');
  }
  log('modules loaded: ' + SHIPPED_MODULES.join(', '));

  // -- 5. await full Zotero initialization --------------------------------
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

  // -- 6. resolve host dependencies ---------------------------------------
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

  // -- 7. token ------------------------------------------------------------
  var token = await readBridgeToken();
  if (_shutdownRequested) return;

  // -- 8. discovery --------------------------------------------------------
  var discovery = ns.discovery.createDiscovery({
    fetchImpl: fetchImpl,
    rememberedUrl: readRememberedConfigUrl(),
    onFound: function (configUrl) {
      rememberConfigUrl(configUrl);
    },
    log: function (message) {
      log(message);
    },
  });

  // -- 9. bridge client ----------------------------------------------------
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

  // -- 10. publish state on the subscript target --------------------------
  ctx.bridgeClient = client;
  ctx.discovery = discovery;
  ctx.facade = facade;
  ctx.stopping = false;

  // -- 11. window unload listener -----------------------------------------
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

  // -- 12. connect ---------------------------------------------------------
  client.start();
  log('started (Zotero ' + (typeof Zotero.version === 'string' ? Zotero.version : '?')
    + ', token ' + (token === '' ? 'EMPTY' : 'present') + ')');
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
 * Stop the extension: client, timers, unload listener, chrome handle, and the
 * shared namespace. Idempotent and exception-safe by construction — Zotero
 * calls this during shutdown and a throw here would strand the process.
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
  // 1. Stop the bridge client (also clears its hello/watchdog/reconnect timers).
  try {
    await stopClientSafely();
  } catch (error) {
    logError(error);
  }

  // 2. Remove the window unload listener from the same window it was added to.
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

  // 3. Drop state from the subscript target and the shared namespace.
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

  // 4. Release the chrome package.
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
  try {
    if (typeof Zotero !== 'undefined' && Zotero && Zotero.Prefs) {
      Zotero.Prefs.clear(PREF_TOKEN, true);
    }
  } catch (_error) {
    // pref service may already be gone
  }
  try {
    if (typeof Zotero !== 'undefined' && Zotero && Zotero.Prefs) {
      Zotero.Prefs.clear(PREF_LAST_CONFIG, true);
    }
  } catch (_error) {
    // pref service may already be gone
  }
}
