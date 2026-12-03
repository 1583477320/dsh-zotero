/**
 * dsh Zotero bridge — zero-config discovery (Zotero side).
 *
 * Pure module: every host dependency (`fetch`, timers, the port list) is
 * injected, so `createDiscovery()` is unit-testable under plain Node with no
 * Zotero globals. The only ambient read is the shared `DSHZotero.protocol`
 * namespace, which bootstrap.js loads first.
 *
 * Strategy, in order:
 *   1. a previously successful config URL (remembered),
 *   2. the fixed beacon ports 43199..43208,
 *   3. the legacy host ports 3080 / 3081 / 3090 / 14389.
 *
 * Each candidate is fetched with its own deadline; the first valid answer
 * wins and the remaining candidates are skipped.
 */

(function attachDiscovery(root) {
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

  /** `http://127.0.0.1:<port><BRIDGE_CONFIG_PATH>` for one candidate port. */
  function configUrlForPort(port) {
    return 'http://127.0.0.1:' + String(port) + protocol().BRIDGE_CONFIG_PATH;
  }

  /**
   * Whether a remembered value is a probeable config URL: http(s), loopback
   * host, exact `BRIDGE_CONFIG_PATH`. A remembered `ws://` URL is not probed
   * directly — bootstrap derives the config URL from it before calling in.
   *
   * @param {string} url - candidate config URL.
   * @returns {boolean} true when it may be fetched as a discovery candidate.
   */
  function isProbeableConfigUrl(url) {
    if (typeof url !== 'string' || url === '') return false;
    var parts;
    try {
      if (typeof URL === 'function') {
        var parsed = new URL(url);
        parts = {
          protocol: String(parsed.protocol),
          hostname: String(parsed.hostname).toLowerCase(),
          pathname: String(parsed.pathname),
        };
      }
    } catch (_error) {
      parts = undefined;
    }
    if (!parts) {
      var match = /^https?:\/\/([^/?#]+)(\/[^?#]*)?/i.exec(url);
      if (!match) return false;
      var authority = match[1];
      var hostname = authority;
      if (authority.charAt(0) === '[') {
        var close = authority.indexOf(']');
        if (close === -1) return false;
        hostname = authority.slice(0, close + 1);
      } else {
        var colon = authority.lastIndexOf(':');
        if (colon > -1 && authority.indexOf(':') === colon) hostname = authority.slice(0, colon);
      }
      parts = {
        protocol: match[0].slice(0, match[0].indexOf(':') + 1).toLowerCase(),
        hostname: hostname.toLowerCase(),
        pathname: match[2] || '/',
      };
    }
    if (parts.protocol !== 'http:' && parts.protocol !== 'https:') return false;
    var loopback = parts.hostname === '127.0.0.1'
      || parts.hostname === 'localhost'
      || parts.hostname === '[::1]'
      || parts.hostname === '::1';
    return loopback && parts.pathname === protocol().BRIDGE_CONFIG_PATH;
  }

  /**
   * Build the ordered candidate list for one discovery pass.
   *
   * @param {object} [options]
   * @param {string} [options.rememberedUrl] - last successful config URL.
   * @param {readonly number[]} [options.beaconPorts] - overrides protocol list.
   * @param {readonly number[]} [options.legacyPorts] - overrides protocol list.
   * @returns {string[]} config URLs in probe order.
   */
  function planDiscovery(options) {
    var opts = options || {};
    var proto = protocol();
    var plan = [];
    if (typeof opts.rememberedUrl === 'string' && isProbeableConfigUrl(opts.rememberedUrl)) {
      plan.push(opts.rememberedUrl);
    }
    var beaconPorts = opts.beaconPorts || proto.BEACON_PORTS;
    for (var i = 0; i < beaconPorts.length; i++) plan.push(configUrlForPort(beaconPorts[i]));
    var legacyPorts = opts.legacyPorts || proto.LEGACY_BRIDGE_PORTS;
    for (var j = 0; j < legacyPorts.length; j++) plan.push(configUrlForPort(legacyPorts[j]));
    return plan;
  }

  /**
   * Parse and validate one discovery response body.
   * Unknown fields are ignored; a non-loopback `wsUrl` rejects the answer.
   *
   * @param {string} text - raw response body.
   * @returns {{wsUrl: string, beacon: boolean, pid?: number, startedAt?: string}|undefined}
   */
  function parseBridgeConfig(text) {
    var proto = protocol();
    var body;
    try {
      body = JSON.parse(text);
    } catch (_error) {
      return undefined;
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
    if (typeof body.wsUrl !== 'string' || !proto.isLoopbackBridgeUrl(body.wsUrl)) return undefined;
    var out = { wsUrl: body.wsUrl, beacon: body.beacon === true };
    if (typeof body.pid === 'number' && Number.isInteger(body.pid) && body.pid > 0) out.pid = body.pid;
    if (typeof body.startedAt === 'string' && body.startedAt !== '') out.startedAt = body.startedAt;
    return out;
  }

  /**
   * Create a discovery client over injected host dependencies.
   *
   * @param {object} options
   * @param {Function} options.fetchImpl - `fetch(url, init) -> Response`.
   * @param {readonly number[]} [options.ports] - beacon ports (default protocol).
   * @param {readonly number[]} [options.legacyPorts] - legacy ports.
   * @param {string} [options.rememberedUrl] - last successful config URL.
   * @param {number} [options.probeTimeoutMs=1500] - deadline per candidate.
   * @param {Function} [options.setTimeoutImpl] - timer dependency.
   * @param {Function} [options.clearTimeoutImpl] - timer dependency.
   * @param {Function} [options.onFound] - `(configUrl, payload)` hook.
   * @param {Function} [options.log] - diagnostic sink.
   * @returns {{probe: Function, discover: Function, plan: Function}}
   */
  function createDiscovery(options) {
    var opts = options || {};
    var fetchImpl = opts.fetchImpl;
    var probeTimeoutMs = typeof opts.probeTimeoutMs === 'number' && opts.probeTimeoutMs > 0
      ? opts.probeTimeoutMs
      : 1500;
    var log = typeof opts.log === 'function' ? opts.log : function () {};

    // Timer dependencies: explicit override, then the subscript target (ctx,
    // seeded by bootstrap from the main window), then any ambient global.
    var setTimeoutImpl = opts.setTimeoutImpl
      || (root && typeof root.setTimeout === 'function' ? root.setTimeout : undefined)
      || (typeof setTimeout === 'function' ? setTimeout : undefined);
    var clearTimeoutImpl = opts.clearTimeoutImpl
      || (root && typeof root.clearTimeout === 'function' ? root.clearTimeout : undefined)
      || (typeof clearTimeout === 'function' ? clearTimeout : undefined);

    var proto = protocol();
    var beaconPorts = opts.ports || proto.BEACON_PORTS;
    var legacyPorts = opts.legacyPorts || proto.LEGACY_BRIDGE_PORTS;
    var rememberedUrl = opts.rememberedUrl;
    var onFound = opts.onFound;
    // When supplied, discovery is PRIVATE-ONLY: it connects to the extension's
    // own background dsh and NEVER falls through to a shared desktop instance.
    // The provider returns `{wsUrl, httpUrl, token}` (or null while the child
    // is still booting); a null answer means "not ready yet", not "scan ports".
    var privateUrlProvider = typeof opts.privateUrlProvider === 'function'
      ? opts.privateUrlProvider
      : null;

    /**
     * Probe one config URL. Always settles: resolves to the validated payload
     * or `undefined`; never throws.
     *
     * @param {string} url - config URL to fetch.
     * @returns {Promise<object|undefined>} payload or undefined.
     */
    function probe(url) {
      if (typeof fetchImpl !== 'function') {
        log('dsh-zotero: discovery skipped; no fetch implementation available');
        return Promise.resolve(undefined);
      }

      return new Promise(function (resolve) {
        var settled = false;
        var timerId = null;
        var controller = null;

        // AbortController is a convenience, not a requirement: the timeout
        // race below settles the probe even when it is unavailable.
        try {
          if (typeof AbortController === 'function') controller = new AbortController();
        } catch (_error) {
          controller = null;
        }

        function finish(value) {
          if (settled) return;
          settled = true;
          if (timerId !== null && typeof clearTimeoutImpl === 'function') {
            try {
              clearTimeoutImpl(timerId);
            } catch (_error) {
              // a stale timer id is harmless
            }
          }
          resolve(value);
        }

        if (typeof setTimeoutImpl === 'function') {
          timerId = setTimeoutImpl(function () {
            try {
              if (controller) controller.abort();
            } catch (_error) {
              // aborting a settled request is harmless
            }
            finish(undefined);
          }, probeTimeoutMs);
        }

        var init = { headers: { accept: 'application/json' } };
        if (controller && controller.signal) init.signal = controller.signal;

        Promise.resolve()
          .then(function () {
            return fetchImpl(url, init);
          })
          .then(function (response) {
            if (!response || response.ok !== true) return undefined;
            return Promise.resolve(response.text()).then(parseBridgeConfig);
          })
          .then(finish, function () {
            finish(undefined);
          });
      });
    }

    /**
     * Probe candidates in plan order and return the first valid answer.
     *
     * With a `privateUrlProvider`, the private instance is the ONLY target:
     * a ready provider yields its ws URL directly; a null provider yields
     * `undefined` (not ready) with no port scan, so discovery can never attach
     * to the user's desktop dsh.
     *
     * @returns {Promise<object|undefined>} payload or undefined.
     */
    async function discover() {
      if (privateUrlProvider !== null) {
        var info = privateUrlProvider();
        if (!info || typeof info.wsUrl !== 'string' || info.wsUrl === '') {
          log('dsh-zotero: private dsh not ready yet');
          return undefined;
        }
        if (!proto.isLoopbackBridgeUrl(info.wsUrl)) {
          log('dsh-zotero: private dsh wsUrl rejected (not loopback): ' + String(info.wsUrl));
          return undefined;
        }
        var payload = { wsUrl: info.wsUrl, beacon: false };
        if (typeof onFound === 'function') {
          try {
            onFound(info.httpUrl || info.wsUrl, payload);
          } catch (_error) {
            // a persistence hook must never break discovery
          }
        }
        return payload;
      }

      var candidates = planDiscovery({
        rememberedUrl: rememberedUrl,
        beaconPorts: beaconPorts,
        legacyPorts: legacyPorts,
      });
      for (var i = 0; i < candidates.length; i++) {
        var config = await probe(candidates[i]);
        if (config) {
          if (typeof onFound === 'function') {
            try {
              onFound(candidates[i], config);
            } catch (_error) {
              // a persistence hook must never break discovery
            }
          }
          return config;
        }
      }
      return undefined;
    }

    return {
      probe: probe,
      discover: discover,
      plan: function () {
        return planDiscovery({ rememberedUrl: rememberedUrl, beaconPorts: beaconPorts, legacyPorts: legacyPorts });
      },
    };
  }

  ns.discovery = {
    planDiscovery: planDiscovery,
    parseBridgeConfig: parseBridgeConfig,
    isProbeableConfigUrl: isProbeableConfigUrl,
    configUrlForPort: configUrlForPort,
    createDiscovery: createDiscovery,
  };
})(
  typeof this !== 'undefined' && this
    ? this
    : (typeof globalThis !== 'undefined' ? globalThis : undefined),
);
