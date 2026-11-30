/**
 * dsh Zotero bridge — WebSocket client (Zotero side).
 *
 * Pure module: `WebSocketImpl`, timers, the clock, the random source, the
 * probe function, and the tool executor are all constructor dependencies, so
 * the whole client is unit-testable under plain Node with no Zotero globals.
 *
 * Responsibilities:
 *   - discover the bridge (via the injected `probe`) and open a socket,
 *   - present `hello` (token + caps) within `HELLO_TIMEOUT_MS`,
 *   - answer server `ping` with `pong`,
 *   - dispatch `tool.call` frames to the injected executor and reply with a
 *     correlated `tool.result`, aborting in-flight work on `tool.cancel`,
 *   - fan EVERY parsed inbound frame out to the additive `onFrame` hook
 *     (constructor sink plus runtime `onFrame(listener)` subscribers) so the
 *     panel RPC layer (`panel-client.js`) can ride this same socket, while
 *     tolerating — never closing on — panel-channel frames (`rpc.result`,
 *     `respond.result`, `event`) and any future frame type,
 *   - expose a public `send(frame)` seam for pre-encoded client frames,
 *   - reconnect with exponential backoff (500ms base, x2, capped at 10s,
 *     with jitter) after any loss, and never after `stop()`.
 */

(function attachBridgeClient(root) {
  'use strict';

  if (!root) return;
  var ns = (root.DSHZotero = root.DSHZotero || {});

  /** Resolve the protocol namespace, failing loudly if it was not loaded. */
  function protocol() {
    if (!ns.protocol) {
      throw new Error('DSHZotero.protocol is not loaded; load src/protocol.js first');
    }
    return ns.protocol;
  }

  /** Clamp a jitter source into [0, 1]; a non-finite draw centres at 0.5. */
  function unitInterval(value) {
    var n = Number(value);
    if (!Number.isFinite(n)) return 0.5;
    return Math.min(1, Math.max(0, n));
  }

  /** Stable `{code, message}` for a rejected tool executor. */
  function normalizeError(error) {
    var message = error && typeof error.message === 'string'
      ? error.message
      : String(error);
    var code = error && typeof error.code === 'string' && error.code !== ''
      ? error.code
      : 'internal';
    return { code: code, message: message };
  }

  /** Readable text for a thrown value, without ever throwing itself. */
  function errorMessage(error) {
    if (error && typeof error.message === 'string') return error.message;
    try {
      return String(error);
    } catch (_error) {
      return 'unknown error';
    }
  }

  /** A strictly positive number option, falling back when absent or invalid. */
  function numberOption(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0
      ? value
      : fallback;
  }

  class BridgeClient {
    /**
     * @param {object} options
     * @param {Function} options.WebSocketImpl - WebSocket constructor.
     * @param {string} [options.token] - bearer token sent in `hello`.
     * @param {{zoteroVersion: string, readOnly: boolean, supportsReaderText: boolean}} [options.caps]
     * @param {Function} [options.probe] - `() => Promise<wsUrl|undefined>`.
     * @param {Function} [options.onToolCall] -
     *   `(frame, {signal, sessionId}) => Promise<result>`; its value becomes
     *   `tool.result.result`, a rejection becomes `ok:false`.
     * @param {Function} [options.onStateChange] - `(state) => void`.
     * @param {Function} [options.onFrame] - additive `(frame) => void` base
     *   sink; fires for EVERY parsed inbound frame, in addition to that
     *   frame's internal handling. Runtime subscribers register via
     *   `onFrame(listener)`; both paths fire through `_emitFrame`.
     * @param {Function} [options.log] - diagnostic sink.
     * @param {Function} [options.now] - clock for `expiresAt` checks.
     * @param {Function} [options.random] - jitter source.
     * @param {Function} [options.setTimeoutImpl] - timer dependency.
     * @param {Function} [options.clearTimeoutImpl] - timer dependency.
     * @param {Function} [options.AbortControllerImpl] - abort dependency.
     * @param {number} [options.helloTimeoutMs] - default protocol value.
     * @param {number} [options.pingIntervalMs] - default protocol value.
     * @param {number} [options.reconnectBaseMs=500]
     * @param {number} [options.reconnectMaxMs=10000]
     */
    constructor(options) {
      var opts = options || {};
      if (typeof opts.WebSocketImpl !== 'function') {
        throw new Error('BridgeClient requires a WebSocketImpl constructor');
      }
      var proto = protocol();

      this._WebSocketImpl = opts.WebSocketImpl;
      this._token = typeof opts.token === 'string' ? opts.token : '';
      this._caps = opts.caps && typeof opts.caps === 'object'
        ? {
            zoteroVersion: typeof opts.caps.zoteroVersion === 'string' ? opts.caps.zoteroVersion : '',
            readOnly: opts.caps.readOnly === true,
            supportsReaderText: opts.caps.supportsReaderText === true,
          }
        : { zoteroVersion: '', readOnly: false, supportsReaderText: false };

      this._probeFn = typeof opts.probe === 'function'
        ? opts.probe
        : async function () { return undefined; };
      this._onToolCallFn = typeof opts.onToolCall === 'function'
        ? opts.onToolCall
        : async function () { return { text: '' }; };
      this._onStateChange = typeof opts.onStateChange === 'function'
        ? opts.onStateChange
        : null;
      // Additive frame hook: the constructor sink is a base observer; runtime
      // subscribers (panel-client.js) register through `onFrame(listener)`.
      // Both fire for every parsed frame via `_emitFrame`.
      this._onFrame = typeof opts.onFrame === 'function' ? opts.onFrame : null;
      /** @type {Set<Function>} runtime frame subscribers. */
      this._frameListeners = new Set();
      this._log = typeof opts.log === 'function'
        ? opts.log
        : function () {};

      this._now = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };
      this._random = typeof opts.random === 'function' ? opts.random : Math.random;

      // Timer dependencies: explicit override, then the subscript target
      // (bootstrap seeds it from the main window), then any ambient global.
      this._setTimeout = opts.setTimeoutImpl
        || (root && typeof root.setTimeout === 'function' ? root.setTimeout : undefined)
        || (typeof setTimeout === 'function' ? setTimeout : undefined);
      this._clearTimeout = opts.clearTimeoutImpl
        || (root && typeof root.clearTimeout === 'function' ? root.clearTimeout : undefined)
        || (typeof clearTimeout === 'function' ? clearTimeout : undefined);

      var AbortCtor = opts.AbortControllerImpl
        || (typeof AbortController === 'function' ? AbortController : undefined)
        || (root && typeof root.AbortController === 'function' ? root.AbortController : undefined);
      this._AbortControllerImpl = AbortCtor;

      this._helloTimeoutMs = numberOption(opts.helloTimeoutMs, proto.HELLO_TIMEOUT_MS);
      this._pingIntervalMs = numberOption(opts.pingIntervalMs, proto.PING_INTERVAL_MS);
      this._reconnectBaseMs = numberOption(opts.reconnectBaseMs, 500);
      this._reconnectMaxMs = numberOption(opts.reconnectMaxMs, 10_000);

      this._state = 'idle';
      this._started = false;
      this._stopped = false;
      this._ws = null;
      this._serverCaps = null;
      this._helloOk = false;
      this._attempt = 0;

      this._helloTimer = null;
      this._watchdogTimer = null;
      this._reconnectTimer = null;

      /** id -> {controller, cancelled} */
      this._pending = new Map();
    }

    /** Current lifecycle state: idle | connecting | authenticating | ready | stopped. */
    get state() {
      return this._state;
    }

    /** Number of tool calls currently executing. */
    get pendingCalls() {
      return this._pending.size;
    }

    /**
     * Subscribe to every parsed inbound server frame.
     *
     * Additive by contract: a frame reaches these listeners exactly once,
     * IN ADDITION to its internal handling — `hello.ok` still authenticates,
     * `tool.call` still executes, `ping` still gets a `pong`, `error` still
     * closes — and panel-channel frames (`rpc.result`, `respond.result`,
     * `event`) plus any future type are tolerated rather than rejected, so
     * the socket stays alive. This is the runtime seam `panel-client.js`
     * uses; the constructor's `onFrame` option is a separate base sink that
     * fires alongside these listeners.
     *
     * @param {Function} listener - `(frame) => void`.
     * @returns {Function} idempotent unsubscribe (a no-op for non-functions).
     */
    onFrame(listener) {
      if (typeof listener !== 'function') return function () {};
      this._frameListeners.add(listener);
      var self = this;
      var removed = false;
      return function () {
        if (removed) return;
        removed = true;
        self._frameListeners.delete(listener);
      };
    }

    /**
     * Fan one parsed frame out to the base sink and every runtime listener.
     * A throwing observer must never break protocol handling, so each call
     * is isolated in its own try/catch.
     *
     * @param {object} frame - one parsed inbound server frame.
     * @returns {void}
     */
    _emitFrame(frame) {
      if (this._onFrame) {
        try {
          this._onFrame(frame);
        } catch (error) {
          this._log('dsh-zotero: onFrame sink failed: ' + errorMessage(error));
        }
      }
      if (this._frameListeners.size === 0) return;
      // Snapshot so an observer that unsubscribes during dispatch cannot skip
      // a sibling listener.
      var listeners = Array.from(this._frameListeners);
      for (var i = 0; i < listeners.length; i++) {
        try {
          listeners[i](frame);
        } catch (error) {
          this._log('dsh-zotero: frame listener failed: ' + errorMessage(error));
        }
      }
    }

    /** Begin discovery and the reconnect loop. Idempotent. */
    start() {
      if (this._started) return;
      this._started = true;
      this._stopped = false;
      this._attempt = 0;
      this._setState('connecting');
      // `_connect` never rejects by construction; the catch is a last resort
      // so a bug here can never produce an unhandled rejection in Zotero.
      void this._connect().catch((error) => {
        this._log('dsh-zotero: connect loop crashed: ' + errorMessage(error));
        this._scheduleReconnect();
      });
    }

    /**
     * Stop permanently: close the socket, abort in-flight calls, clear every
     * timer, and suppress all future reconnects. Never throws.
     * @returns {Promise<void>}
     */
    async stop() {
      this._stopped = true;
      this._started = false;
      this._clearReconnectTimer();
      this._clearHelloTimer();
      this._clearWatchdogTimer();
      this._abortAllPending();
      var ws = this._ws;
      this._ws = null;
      if (ws) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
        } catch (_error) {
          // detaching listeners is best effort
        }
        try {
          if (typeof ws.close === 'function') ws.close();
        } catch (_error) {
          // a socket that is already gone needs no further cleanup
        }
      }
      this._setState('stopped');
    }

    // -- connection lifecycle ------------------------------------------------

    /** One discovery + connect attempt; schedules a retry on every failure. */
    async _connect() {
      if (this._stopped) return;
      this._clearReconnectTimer();
      this._helloOk = false;
      this._serverCaps = null;
      this._setState('connecting');

      var wsUrl;
      try {
        wsUrl = await this._probeFn();
      } catch (error) {
        wsUrl = undefined;
        this._log('dsh-zotero: discovery failed: ' + errorMessage(error));
      }
      if (this._stopped) return;

      if (typeof wsUrl !== 'string' || wsUrl === '') {
        this._log('dsh-zotero: no bridge found; retrying');
        this._scheduleReconnect();
        return;
      }

      var ws;
      try {
        ws = new this._WebSocketImpl(wsUrl);
      } catch (error) {
        this._log('dsh-zotero: cannot open ' + wsUrl + ': ' + errorMessage(error));
        this._scheduleReconnect();
        return;
      }
      if (this._stopped) {
        try {
          ws.close();
        } catch (_error) {
          // ignore
        }
        return;
      }

      var self = this;
      this._ws = ws;
      ws.onopen = function () { self._onOpen(); };
      ws.onmessage = function (event) { self._onMessage(event && event.data); };
      ws.onerror = function () { /* the close event follows */ };
      ws.onclose = function () { self._onClose(); };

      this._setState('authenticating');
      this._armHelloTimer();
    }

    /** Present `hello` as soon as the socket is open. */
    _onOpen() {
      if (this._stopped) return;
      this._send({
        t: 'hello',
        token: this._token,
        caps: {
          zoteroVersion: this._caps.zoteroVersion,
          readOnly: this._caps.readOnly,
          supportsReaderText: this._caps.supportsReaderText,
        },
      });
    }

    /** Handle an inbound server frame. Never throws. */
    _onMessage(data) {
      if (this._stopped) return;

      // Text frames are the contract; tolerate a Blob from an unusual
      // WebSocket implementation by reading it asynchronously.
      if (typeof data !== 'string') {
        if (data && typeof data.text === 'function') {
          var self = this;
          Promise.resolve(data.text()).then(
            function (text) { self._onMessage(text); },
            function () {},
          );
        }
        return;
      }

      this._resetWatchdog();

      var frame;
      try {
        frame = JSON.parse(data);
      } catch (_error) {
        this._log('dsh-zotero: dropping a non-JSON server frame');
        return;
      }
      if (!frame || typeof frame !== 'object' || typeof frame.t !== 'string') return;

      // Additive hook: every parsed frame — consumed by us or not — reaches
      // the panel layer exactly once, BEFORE internal handling so even a
      // frame that closes the socket (`error`) stays observable.
      this._emitFrame(frame);

      switch (frame.t) {
        case 'hello.ok':
          this._onHelloOk(frame);
          break;
        case 'tool.call':
          this._handleToolCall(frame);
          break;
        case 'tool.cancel':
          this._handleToolCancel(frame);
          break;
        case 'ping':
          this._send({ t: 'pong' });
          break;
        case 'error':
          this._log('dsh-zotero: bridge error [' + String(frame.code) + ']: ' + String(frame.message));
          this._closeSocket();
          break;
        default:
          // Panel-channel frames (`rpc.result`, `respond.result`, `event`)
          // and any future frame are first-class protocol traffic now:
          // `_emitFrame` above already delivered them, so tolerate and keep
          // the socket alive. Only a genuinely unrecognised type is worth a
          // log line — the three panel frames are routine (event deltas can
          // be frequent) and would otherwise spam the diagnostic sink.
          if (frame.t !== 'rpc.result'
            && frame.t !== 'respond.result'
            && frame.t !== 'event') {
            this._log('dsh-zotero: tolerating unknown server frame ' + frame.t);
          }
          break;
      }
    }

    /** Authentication succeeded: become ready and reset the backoff. */
    _onHelloOk(frame) {
      if (!this._ws || this._stopped || this._helloOk) return;
      if (!frame || typeof frame.caps !== 'object' || frame.caps === null) {
        this._log('dsh-zotero: hello.ok without caps; accepting anyway');
      } else {
        this._serverCaps = frame.caps;
      }
      this._helloOk = true;
      this._attempt = 0;
      this._clearHelloTimer();
      this._armWatchdog();
      this._setState('ready');
      this._log('dsh-zotero: bridge accepted hello');
    }

    /** The socket went away: clear timers, then retry unless stopped. */
    _onClose() {
      this._clearHelloTimer();
      this._clearWatchdogTimer();
      this._ws = null;
      this._helloOk = false;
      this._serverCaps = null;
      this._abortAllPending();
      if (this._stopped) {
        this._setState('stopped');
        return;
      }
      this._setState('connecting');
      this._scheduleReconnect();
    }

    /** Close the current socket deterministically and run the close path. */
    _closeSocket() {
      var ws = this._ws;
      if (!ws) {
        this._onClose();
        return;
      }
      // Detach first so a synchronous close callback cannot run `_onClose`
      // twice; we invoke it ourselves below.
      try {
        ws.onclose = null;
      } catch (_error) {
        // ignore
      }
      try {
        if (typeof ws.close === 'function') ws.close();
      } catch (_error) {
        // ignore
      }
      this._onClose();
    }

    // -- tool dispatch -------------------------------------------------------

    /** Execute one `tool.call` and reply exactly once, unless cancelled. */
    _handleToolCall(frame) {
      if (!frame || typeof frame.id !== 'string' || typeof frame.name !== 'string') {
        this._log('dsh-zotero: malformed tool.call dropped');
        return;
      }
      if (this._pending.has(frame.id)) {
        this._log('dsh-zotero: duplicate tool.call ' + frame.id + ' dropped');
        return;
      }
      if (typeof frame.expiresAt === 'number'
        && Number.isFinite(frame.expiresAt)
        && frame.expiresAt > 0
        && this._now() >= frame.expiresAt) {
        this._log('dsh-zotero: expired tool.call ' + frame.id + ' ignored');
        return;
      }

      var controller = null;
      try {
        if (typeof this._AbortControllerImpl === 'function') {
          controller = new this._AbortControllerImpl();
        }
      } catch (_error) {
        controller = null;
      }

      var entry = { controller: controller, cancelled: false };
      this._pending.set(frame.id, entry);

      var args = frame.args && typeof frame.args === 'object' && !Array.isArray(frame.args)
        ? frame.args
        : {};
      var context = {
        signal: controller ? controller.signal : undefined,
        sessionId: typeof frame.sessionId === 'string' ? frame.sessionId : undefined,
      };
      var self = this;

      Promise.resolve()
        .then(function () {
          return self._onToolCallFn(frame, context);
        })
        .then(
          function (result) {
            if (entry.cancelled || !self._pending.has(frame.id)) return;
            self._pending.delete(frame.id);
            self._send({
              t: 'tool.result',
              id: frame.id,
              ok: true,
              result: result === undefined ? null : result,
            });
          },
          function (error) {
            if (entry.cancelled || !self._pending.has(frame.id)) return;
            self._pending.delete(frame.id);
            self._send({
              t: 'tool.result',
              id: frame.id,
              ok: false,
              error: normalizeError(error),
            });
          },
        );
    }

    /** Abort the in-flight call named by a `tool.cancel` frame. */
    _handleToolCancel(frame) {
      if (!frame || typeof frame.id !== 'string') return;
      var entry = this._pending.get(frame.id);
      if (!entry) return;
      entry.cancelled = true;
      try {
        if (entry.controller) entry.controller.abort();
      } catch (_error) {
        // an already-aborted controller is harmless
      }
    }

    /** Abort and forget every in-flight call (used on close and stop). */
    _abortAllPending() {
      var pending = this._pending;
      this._pending = new Map();
      pending.forEach(function (entry) {
        entry.cancelled = true;
        try {
          if (entry.controller) entry.controller.abort();
        } catch (_error) {
          // ignore
        }
      });
    }

    // -- timers --------------------------------------------------------------

    /** Arm the `hello` deadline for the current socket. */
    _armHelloTimer() {
      this._clearHelloTimer();
      if (typeof this._setTimeout !== 'function') return;
      var self = this;
      this._helloTimer = this._setTimeout(function () {
        self._helloTimer = null;
        if (self._stopped || self._helloOk) return;
        self._log('dsh-zotero: bridge did not accept hello within '
          + String(self._helloTimeoutMs) + 'ms');
        self._closeSocket();
      }, this._helloTimeoutMs);
    }

    _clearHelloTimer() {
      if (this._helloTimer === null) return;
      if (typeof this._clearTimeout === 'function') {
        try {
          this._clearTimeout(this._helloTimer);
        } catch (_error) {
          // ignore
        }
      }
      this._helloTimer = null;
    }

    /**
     * Arm a receive watchdog. The server pings every `pingIntervalMs`, so
     * silence for twice that period means a half-open socket; reconnect.
     */
    _armWatchdog() {
      this._clearWatchdogTimer();
      if (typeof this._setTimeout !== 'function') return;
      var period = this._pingIntervalMs * 2;
      var self = this;
      this._watchdogTimer = this._setTimeout(function () {
        self._watchdogTimer = null;
        if (self._stopped || !self._helloOk) return;
        self._log('dsh-zotero: no frame from the bridge for ' + String(period)
          + 'ms; reconnecting');
        self._closeSocket();
      }, period);
    }

    /** Restart the watchdog after any inbound frame. */
    _resetWatchdog() {
      if (!this._helloOk) return;
      this._armWatchdog();
    }

    _clearWatchdogTimer() {
      if (this._watchdogTimer === null) return;
      if (typeof this._clearTimeout === 'function') {
        try {
          this._clearTimeout(this._watchdogTimer);
        } catch (_error) {
          // ignore
        }
      }
      this._watchdogTimer = null;
    }

    /** Schedule the next attempt with exponential backoff plus jitter. */
    _scheduleReconnect() {
      if (this._stopped) return;
      if (this._reconnectTimer !== null) return;
      if (typeof this._setTimeout !== 'function') {
        this._log('dsh-zotero: no timer available; cannot reconnect');
        return;
      }

      var attempt = Math.min(this._attempt, 30);
      var raw = Math.min(this._reconnectMaxMs, this._reconnectBaseMs * Math.pow(2, attempt));
      var factor = 0.5 + unitInterval(this._random()) * 0.5; // [0.5, 1.0]
      var delay = Math.max(1, Math.floor(raw * factor));
      this._attempt = attempt + 1;

      var self = this;
      this._log('dsh-zotero: reconnecting in ' + String(delay) + 'ms');
      this._reconnectTimer = this._setTimeout(function () {
        self._reconnectTimer = null;
        if (self._stopped) return;
        void self._connect();
      }, delay);
    }

    _clearReconnectTimer() {
      if (this._reconnectTimer === null) return;
      if (typeof this._clearTimeout === 'function') {
        try {
          this._clearTimeout(this._reconnectTimer);
        } catch (_error) {
          // ignore
        }
      }
      this._reconnectTimer = null;
    }

    // -- output --------------------------------------------------------------

    /** Serialize and send one client frame; false when the socket is unusable. */
    _send(frame) {
      if (this._stopped) return false;
      var ws = this._ws;
      if (!ws) return false;
      var openState = typeof ws.OPEN === 'number' ? ws.OPEN : 1;
      if (typeof ws.readyState === 'number' && ws.readyState !== openState) return false;
      var text;
      try {
        text = JSON.stringify(frame);
      } catch (error) {
        this._log('dsh-zotero: cannot serialize frame: ' + errorMessage(error));
        return false;
      }
      try {
        ws.send(text);
        return true;
      } catch (error) {
        this._log('dsh-zotero: send failed: ' + errorMessage(error));
        return false;
      }
    }

    /**
     * Send one pre-encoded client frame through the live socket; false when
     * the socket is not open.
     *
     * Public seam for the panel RPC layer (`panel-client.js`), so it never
     * reaches into the private socket. Identical contract to the internal
     * `_send`: the frame is JSON-serialized and written only while the
     * client is not stopped and the socket is OPEN. Authentication state
     * (`hello.ok`) is deliberately NOT required — `hello` itself is sent
     * before it, and the panel simply times out if it calls too early.
     *
     * @param {object} frame - one client frame (`rpc`, `respond`, `pong`, ...).
     * @returns {boolean} true when the frame was written, false otherwise.
     */
    send(frame) {
      return this._send(frame);
    }

    _setState(state) {
      if (this._state === state) return;
      this._state = state;
      if (this._onStateChange) {
        try {
          this._onStateChange(state);
        } catch (_error) {
          // an observer must never break the client
        }
      }
    }
  }

  ns.bridgeClient = {
    BridgeClient: BridgeClient,
    normalizeToolError: normalizeError,
  };
})(
  typeof this !== 'undefined' && this
    ? this
    : (typeof globalThis !== 'undefined' ? globalThis : undefined),
);
