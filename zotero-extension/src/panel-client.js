/**
 * dsh Zotero bridge — panel session-RPC client (Zotero side, Task P7).
 *
 * The chat side panel and the twelve model-facing tools share ONE WebSocket
 * connection: opening a second socket would race the tool channel (the newer
 * connection typically displaces the older one in the bridge). This module is
 * therefore a thin correlation layer ON TOP of `BridgeClient`, not another
 * transport:
 *
 *   rpc(method, payload, {timeoutMs})  → `{t:'rpc'}`, await `{t:'rpc.result'}`
 *   respond(rpcId, result)             → `{t:'respond'}`, await `{t:'respond.result'}`
 *   onEvent(listener)                  → server-push `{t:'event'}` frames
 *                                         (streaming deltas, approval cards)
 *   listPending()                      → correlation count (diagnostics)
 *   dispose()                          → tear down, reject everything pending
 *
 * Pure module: every dependency is injected — the bridge client, the clock,
 * the timers, the random source, the strings table and the log sink — so the
 * whole layer is unit-testable under plain Node with no Zotero globals
 * (see `test/panel-client.test.mjs`).
 *
 * Settlement contract (deliberate v1 decision):
 *   - every `rpc()`/`respond()` promise settles EXACTLY once, and
 *   - pending calls are rejected only by `dispose()` (`bridge-closed`) or by
 *     their own deadline (`timeout`). A mid-RPC disconnect is NOT detected:
 *     `BridgeClient` reconnects and a lost result simply surfaces as a
 *     timeout. This is simpler and predictable; v2 may add explicit abort.
 *   - a `send()` that fails because the socket is not open leaves the call
 *     pending until its deadline (it is logged), same as a lost result.
 *
 * Frame ownership: `BridgeClient` owns `hello.ok`, `tool.call`, `tool.cancel`,
 * `ping` and `error`. This layer looks only at `rpc.result`, `respond.result`
 * and `event`; every other frame is ignored. Frames whose id matches no
 * pending entry (late, duplicate, or from a previous session) are ignored —
 * never settled, never thrown.
 */

(function attachPanelClient(root) {
  'use strict';

  if (!root) return;
  var ns = (root.DSHZotero = root.DSHZotero || {});

  /** Default deadline for a panel `rpc` call. */
  var RPC_TIMEOUT_MS = 30000;
  /** Default (and only v1) deadline for delivering a panel `respond` answer. */
  var RESPOND_TIMEOUT_MS = 10000;

  /** Readable text for a thrown value; never throws itself. */
  function errorMessage(error) {
    if (error && typeof error.message === 'string') return error.message;
    try {
      return String(error);
    } catch (_error) {
      return 'unknown error';
    }
  }

  /** A strictly positive finite number, falling back when absent or invalid. */
  function numberOption(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0
      ? value
      : fallback;
  }

  /**
   * An `Error` carrying a machine code. Panel UI consumers branch on
   * `error.code` (`timeout`, `bridge-closed`, `not-found`, ...); unknown
   * server codes pass through unchanged.
   *
   * @param {string} code - stable machine-readable failure kind.
   * @param {string} [message] - human text; defaults to the code itself.
   * @returns {Error} the coded error.
   */
  function codedError(code, message) {
    var text = typeof message === 'string' && message !== '' ? message : String(code);
    var error = new Error(text);
    Object.assign(error, { code: String(code) });
    return error;
  }

  /**
   * Build the panel RPC client on one existing `BridgeClient`.
   *
   * @param {object} options
   * @param {object} options.bridgeClient - an extended `BridgeClient`
   *   exposing `onFrame(listener)` and `send(frame)`.
   * @param {object} [options.strings] - localized fallbacks; recognized keys
   *   `rpcTimeout` and `bridgeClosed`.
   * @param {Function} [options.now] - clock, used in diagnostics.
   * @param {Function} [options.setTimeoutImpl] - timer dependency.
   * @param {Function} [options.clearTimeoutImpl] - timer dependency.
   * @param {Function} [options.random] - id-minting entropy source.
   * @param {Function} [options.log] - diagnostic sink.
   * @returns {{rpc: Function, respond: Function, onEvent: Function,
   *            listPending: Function, dispose: Function}}
   */
  function createPanelClient(options) {
    var opts = options || {};
    var bridge = opts.bridgeClient;
    if (!bridge || (typeof bridge !== 'object' && typeof bridge !== 'function')) {
      throw new Error('createPanelClient requires a bridgeClient');
    }
    // Fail loudly rather than return a client that can only send and never
    // settle: an rpc without a frame hook is an any-where pending promise.
    if (typeof bridge.onFrame !== 'function') {
      throw new Error('createPanelClient requires bridgeClient.onFrame(listener); '
        + 'load the extended src/bridge-client.js');
    }
    if (typeof bridge.send !== 'function') {
      throw new Error('createPanelClient requires bridgeClient.send(frame); '
        + 'load the extended src/bridge-client.js');
    }

    var strings = opts.strings && typeof opts.strings === 'object' ? opts.strings : {};
    var log = typeof opts.log === 'function' ? opts.log : function () {};
    var now = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };
    var random = typeof opts.random === 'function' ? opts.random : Math.random;

    // Timer dependencies: explicit override, then the subscript target
    // (bootstrap seeds it from the main window), then any ambient global.
    var setTimeoutImpl = opts.setTimeoutImpl
      || (root && typeof root.setTimeout === 'function' ? root.setTimeout : undefined)
      || (typeof setTimeout === 'function' ? setTimeout : undefined);
    var clearTimeoutImpl = opts.clearTimeoutImpl
      || (root && typeof root.clearTimeout === 'function' ? root.clearTimeout : undefined)
      || (typeof clearTimeout === 'function' ? clearTimeout : undefined);

    /** Pick a localized string, falling back to the English default. */
    function stringFrom(key, fallback) {
      var value = strings[key];
      return typeof value === 'string' && value !== '' ? value : fallback;
    }

    var BRIDGE_CLOSED_MESSAGE = stringFrom('bridgeClosed', 'Bridge connection closed');
    var TIMEOUT_MESSAGE = stringFrom('rpcTimeout', 'RPC timed out');

    /** id -> {kind, resolve, reject, timer} */
    var pending = new Map();
    /** Set<Function> of event listeners, in registration order. */
    var listeners = new Set();
    var counter = 0;
    var disposed = false;

    // -- correlation ids ----------------------------------------------------

    /**
     * Mint a unique correlation id: `<prefix><counter>-<random>`. The counter
     * alone guarantees uniqueness within this client; the random suffix keeps
     * ids distinguishable across clients and log lines. Prefixes differ per
     * call kind (`rpc-` vs `respond-`) so an id can never settle the wrong
     * map entry even if the entropy source repeats.
     *
     * @param {string} prefix - `rpc-` or `respond-`.
     * @returns {string} a fresh id.
     */
    function mintId(prefix) {
      for (var guard = 0; guard < 64; guard++) {
        counter += 1;
        var suffix = String(random()).replace(/[^a-zA-Z0-9]/g, '').slice(0, 10);
        if (suffix === '') suffix = 'x';
        var id = prefix + String(counter) + '-' + suffix;
        if (!pending.has(id)) return id;
      }
      // Entropy exhaustion: the monotonic counter and clock still separate it.
      counter += 1;
      return prefix + String(counter) + '-' + String(now());
    }

    // -- pending bookkeeping ------------------------------------------------

    /** Clear one entry's deadline handle; never throws. */
    function clearEntryTimer(entry) {
      if (entry.timer === null) return;
      if (typeof clearTimeoutImpl === 'function') {
        try {
          clearTimeoutImpl(entry.timer);
        } catch (_error) {
          // a timer already collected needs no further clearing
        }
      }
      entry.timer = null;
    }

    /**
     * Settle one pending entry EXACTLY once. The map delete happens before
     * the consumer callback, so a re-entrant frame (or a callback that
     * triggers another) cannot settle the same id twice.
     *
     * @param {string} id - correlation id.
     * @param {string} kind - `'rpc'` or `'respond'`.
     * @param {{ok: boolean, value?: *, error?: Error}} outcome - settlement.
     * @returns {boolean} true when this call settled an entry.
     */
    function settle(id, kind, outcome) {
      var entry = pending.get(id);
      if (!entry || entry.kind !== kind) return false;
      pending.delete(id);
      clearEntryTimer(entry);
      try {
        if (outcome.ok) entry.resolve(outcome.value);
        else entry.reject(outcome.error);
      } catch (_error) {
        // a consumer's then-callback must never corrupt the correlation map
      }
      return true;
    }

    /** Log (at most) a result frame that matched no pending entry. */
    function ignoreUnknown(kind, id) {
      log('dsh-zotero panel: ignoring ' + kind + ' for unknown id '
        + String(id) + ' at ' + String(now()));
    }

    /**
     * Register a pending entry with its deadline.
     *
     * @param {string} id - correlation id (already unique).
     * @param {string} kind - `'rpc'` or `'respond'`.
     * @param {number} timeoutMs - deadline in ms.
     * @param {Function} resolve - promise resolver.
     * @param {Function} reject - promise rejecter.
     * @returns {void}
     */
    function track(id, kind, timeoutMs, resolve, reject) {
      var entry = { kind: kind, resolve: resolve, reject: reject, timer: null };
      pending.set(id, entry);
      if (typeof setTimeoutImpl !== 'function') {
        // No timer: the only remaining settlements are a result frame or
        // dispose(); both still settle the promise. The caller's environment
        // always provides one, so this is a defensive path.
        log('dsh-zotero panel: no timer available; ' + kind + ' ' + id
          + ' has no deadline');
        return;
      }
      entry.timer = setTimeoutImpl(function () {
        entry.timer = null;
        // settle() checks the map, so a result that raced the deadline is
        // ignored instead of double-settling.
        settle(id, kind, { ok: false, error: codedError('timeout', TIMEOUT_MESSAGE) });
      }, timeoutMs);
    }

    /**
     * Look the send seam up per call (not cached at construction) so tests
     * and runtime wrappers can spy on or replace it.
     *
     * @param {object} frame - one client frame.
     * @returns {boolean} what `bridgeClient.send` returned.
     */
    function sendFrame(frame) {
      return bridge.send(frame);
    }

    // -- public surface -----------------------------------------------------

    /**
     * Call one whitelisted panel RPC method and await its result.
     *
     * @param {string} method - e.g. `session.list`, `session.prompt`.
     * @param {*} payload - request payload (any JSON value).
     * @param {object} [options]
     * @param {number} [options.timeoutMs=30000] - deadline; invalid values
     *   fall back to the default.
     * @returns {Promise<*>} the `rpc.result` result, or a coded rejection.
     */
    function rpc(method, payload, options) {
      var callOptions = options || {};
      var timeoutMs = numberOption(callOptions.timeoutMs, RPC_TIMEOUT_MS);
      var id = mintId('rpc-');
      return new Promise(function (resolve, reject) {
        if (disposed) {
          reject(codedError('bridge-closed', BRIDGE_CLOSED_MESSAGE));
          return;
        }
        track(id, 'rpc', timeoutMs, resolve, reject);

        var frame;
        try {
          frame = {
            t: 'rpc',
            id: id,
            method: typeof method === 'string' ? method : String(method),
            payload: payload,
          };
        } catch (error) {
          // A caller-supplied method object that cannot be stringified is a
          // caller error: settle now rather than dangle until the deadline.
          settle(id, 'rpc', { ok: false, error: codedError('bad-args', errorMessage(error)) });
          return;
        }

        var sent = false;
        try {
          sent = sendFrame(frame);
        } catch (error) {
          log('dsh-zotero panel: send seam threw for rpc ' + id + ': ' + errorMessage(error));
        }
        if (!sent) {
          // The frame never left: leave the entry pending and let the
          // deadline settle it (documented v1 decision — no blanket
          // rejection on transient disconnect).
          log('dsh-zotero panel: rpc frame not sent (socket not open); '
            + id + ' will time out');
        }
      });
    }

    /**
     * Answer a server `event` (approval card, user question, ...).
     *
     * `result` is passed through unchanged and MUST already be a protocol
     * `RespondResult`: `{ok:true, value?}` or
     * `{ok:false, error:{code, message, details}}`.
     *
     * @param {string} rpcId - the `rpcId` of the event being answered.
     * @param {object} result - a `RespondResult`.
     * @returns {Promise<*>} the `respond.result` result, or a coded rejection.
     */
    function respond(rpcId, result) {
      var id = mintId('respond-');
      return new Promise(function (resolve, reject) {
        if (disposed) {
          reject(codedError('bridge-closed', BRIDGE_CLOSED_MESSAGE));
          return;
        }
        track(id, 'respond', RESPOND_TIMEOUT_MS, resolve, reject);

        var frame;
        try {
          frame = {
            t: 'respond',
            id: id,
            rpcId: typeof rpcId === 'string' ? rpcId : String(rpcId),
            result: result,
          };
        } catch (error) {
          settle(id, 'respond', { ok: false, error: codedError('bad-args', errorMessage(error)) });
          return;
        }

        var sent = false;
        try {
          sent = sendFrame(frame);
        } catch (error) {
          log('dsh-zotero panel: send seam threw for respond ' + id + ': ' + errorMessage(error));
        }
        if (!sent) {
          log('dsh-zotero panel: respond frame not sent (socket not open); '
            + id + ' will time out');
        }
      });
    }

    /**
     * Subscribe to server-push `event` frames (streaming deltas, approval
     * requests). Listeners run synchronously in registration order; one that
     * throws is caught and logged, and dispatch continues to the rest.
     *
     * @param {Function} listener - `(frame) => void`, where `frame` is the
     *   inner `{rpcId, method, payload}` object, not the `{t:'event', frame}`
     *   wrapper.
     * @returns {Function} idempotent unsubscribe (a no-op for
     *   non-functions).
     */
    function onEvent(listener) {
      if (typeof listener !== 'function') return function () {};
      listeners.add(listener);
      var removed = false;
      return function () {
        if (removed) return;
        removed = true;
        listeners.delete(listener);
      };
    }

    /** @returns {number} the number of in-flight rpc/respond correlations. */
    function listPending() {
      return pending.size;
    }

    /**
     * Tear down: unsubscribe from the bridge, reject every pending call with
     * `bridge-closed`, clear all deadlines and listeners. Idempotent.
     *
     * @returns {void}
     */
    function dispose() {
      if (disposed) return;
      disposed = true;

      try {
        unsubscribeFrames();
      } catch (_error) {
        // the bridge may already be gone with its window
      }
      unsubscribeFrames = function () {};

      var entries = Array.from(pending.values());
      pending.clear();
      for (var i = 0; i < entries.length; i++) {
        clearEntryTimer(entries[i]);
        try {
          entries[i].reject(codedError('bridge-closed', BRIDGE_CLOSED_MESSAGE));
        } catch (_error) {
          // a settled promise ignores a second rejection
        }
      }

      listeners.clear();
    }

    // -- inbound dispatch ---------------------------------------------------

    /**
     * Handle one frame delivered by `BridgeClient`'s `onFrame` hook.
     * Anything this layer does not own is ignored.
     *
     * @param {object} frame - one parsed inbound server frame.
     * @returns {void}
     */
    function handleFrame(frame) {
      // dispose() unsubscribes, but a frame already in flight (or a bridge
      // that dispatches from a snapshot) can still arrive: ignore it.
      if (disposed || !frame || typeof frame !== 'object') return;

      switch (frame.t) {
        case 'rpc.result':
          settleResultFrame(frame, 'rpc', 'rpc.result');
          return;
        case 'respond.result':
          settleResultFrame(frame, 'respond', 'respond.result');
          return;
        case 'event':
          dispatchEvent(frame);
          return;
        default:
          // hello.ok / tool.call / tool.cancel / ping / error / unknown:
          // BridgeClient owns those; never settle on them.
          return;
      }
    }

    /**
     * Resolve or reject the pending entry named by an `rpc.result` or
     * `respond.result` frame. Unknown ids (late, duplicate, previous
     * session) are ignored.
     *
     * @param {object} frame - the result frame.
     * @param {string} kind - expected entry kind.
     * @param {string} label - frame type, for diagnostics.
     * @returns {void}
     */
    function settleResultFrame(frame, kind, label) {
      if (typeof frame.id !== 'string') return;
      if (frame.ok === true) {
        if (!settle(frame.id, kind, { ok: true, value: frame.result })) {
          ignoreUnknown(label, frame.id);
        }
        return;
      }
      if (frame.ok === false) {
        var body = frame.error && typeof frame.error === 'object' ? frame.error : {};
        var error = codedError(
          typeof body.code === 'string' && body.code !== '' ? body.code : 'internal',
          typeof body.message === 'string' ? body.message : undefined,
        );
        if (!settle(frame.id, kind, { ok: false, error: error })) {
          ignoreUnknown(label, frame.id);
        }
      }
      // Neither true nor false: malformed frame, ignore.
    }

    /**
     * Deliver an `event` frame to every listener. The SAME inner frame
     * object is passed to all of them (no cloning), synchronously, in
     * registration order; a throwing listener cannot stop the others.
     *
     * @param {object} frame - the `{t:'event', frame}` wrapper.
     * @returns {void}
     */
    function dispatchEvent(frame) {
      var event = frame.frame;
      if (!event || typeof event !== 'object') return;
      if (listeners.size === 0) return;
      // Snapshot so a listener that unsubscribes during dispatch cannot skip
      // a sibling, and so a listener added mid-dispatch does not receive the
      // frame currently being delivered.
      var snapshot = Array.from(listeners);
      for (var i = 0; i < snapshot.length; i++) {
        try {
          snapshot[i](event);
        } catch (error) {
          log('dsh-zotero panel: event listener failed: ' + errorMessage(error));
        }
      }
    }

    var unsubscribeFrames = bridge.onFrame(handleFrame);
    if (typeof unsubscribeFrames !== 'function') unsubscribeFrames = function () {};

    return {
      rpc: rpc,
      respond: respond,
      onEvent: onEvent,
      listPending: listPending,
      dispose: dispose,
    };
  }

  // ---------------------------------------------------------------------------
  // Publication
  // ---------------------------------------------------------------------------

  ns.panelClient = {
    createPanelClient: createPanelClient,
    // exposed for tests and diagnostics; the API defaults above reference them
    RPC_TIMEOUT_MS: RPC_TIMEOUT_MS,
    RESPOND_TIMEOUT_MS: RESPOND_TIMEOUT_MS,
  };
})(
  typeof this !== 'undefined' && this
    ? this
    : (typeof globalThis !== 'undefined' ? globalThis : undefined),
);
