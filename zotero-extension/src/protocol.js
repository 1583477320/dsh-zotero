/**
 * dsh Zotero bridge — wire-protocol constants (Zotero-side mirror).
 *
 * This is a classic script, not an ES module: Zotero's
 * `Services.scriptloader.loadSubScriptWithOptions` evaluates shipped code as
 * a classic script whose top-level `this` is the subscript target, so
 * `import`/`export` cannot be used. Everything is published on the shared
 * `DSHZotero` namespace instead, and the Node unit tests load this exact
 * file through `node:vm`.
 *
 * DRIFT RISK: `bridge-zotero/src/protocol.ts` is the canonical contract on
 * the host side. `scripts/check-protocol.mjs` compares the two files and the
 * build fails if the tool-name list, port ranges, bridge path, or hello
 * timeout disagree.
 *
 * Canonical host file: bridge-zotero/src/protocol.ts
 * Checked by:          scripts/check-protocol.mjs
 */

(function attachProtocol(root) {
  'use strict';

  if (!root) return;
  var ns = (root.DSHZotero = root.DSHZotero || {});

  /** WebSocket pathname the host bridge plugin registers. */
  var BRIDGE_PATH = '/zotero/bridge';

  /** Zero-config discovery endpoint returning `{ wsUrl, beacon, ... }`. */
  var BRIDGE_CONFIG_PATH = '/zotero/bridge-config';

  /**
   * Fixed loopback ports the host's discovery beacon tries, in order.
   * 43189-43198 belong to the browser bridge beacon and must never collide.
   */
  var BEACON_PORTS = [43199, 43200, 43201, 43202, 43203, 43204, 43205, 43206, 43207, 43208];

  /** Ports a local dsh may serve on without a beacon; probed last. */
  var LEGACY_BRIDGE_PORTS = [3080, 3081, 3090, 14389];

  /** Milliseconds a fresh socket may take to present `hello`. */
  var HELLO_TIMEOUT_MS = 5000;

  /** Server ping cadence; the client answers `pong`. */
  var PING_INTERVAL_MS = 30000;

  /** Default character budget for `zotero_get_reader_text`. */
  var DEFAULT_READ_MAX_CHARS = 32000;

  /** Smallest reader-text budget the host accepts. */
  var MIN_READ_MAX_CHARS = 500;

  /** The twelve model-facing tools, in host registration order. */
  var TOOL_NAMES = [
    'zotero_list_libraries',
    'zotero_list_collections',
    'zotero_search_items',
    'zotero_get_item',
    'zotero_get_selected',
    'zotero_get_reader_text',
    'zotero_list_notes',
    'zotero_create_item',
    'zotero_update_item',
    'zotero_add_tag',
    'zotero_create_note',
    'zotero_append_note',
  ];

  /** The seven read tools. */
  var READ_TOOL_NAMES = TOOL_NAMES.slice(0, 7);

  /** The five write tools. */
  var WRITE_TOOL_NAMES = TOOL_NAMES.slice(7);

  /**
   * Error codes this client may place in a `tool.result` failure.
   * The host treats the set as open and must tolerate unknown codes.
   */
  var ERROR_CODES = [
    'bad-args',
    'action-failed',
    'no-active-tab',
    'content-unavailable',
    'zotero-not-running',
    'internal',
  ];

  /**
   * Split a `ws:` URL without requiring the `URL` constructor. Gecko's
   * privileged subscript sandbox does not guarantee `URL` as a global, so a
   * small regex fallback keeps discovery working everywhere.
   *
   * @param {string} url - candidate URL.
   * @returns {{protocol: string, hostname: string, pathname: string}|null}
   */
  function splitUrl(url) {
    try {
      if (typeof URL === 'function') {
        var parsed = new URL(url);
        return {
          protocol: String(parsed.protocol),
          hostname: String(parsed.hostname),
          pathname: String(parsed.pathname),
        };
      }
    } catch (_error) {
      // fall through to the regex parser
    }
    var match = /^(wss?):\/\/([^/?#]+)(\/[^?#]*)?/i.exec(url);
    if (!match) return null;
    var authority = match[2];
    var hostname = authority;
    if (authority.charAt(0) === '[') {
      var close = authority.indexOf(']');
      if (close === -1) return null;
      hostname = authority.slice(0, close + 1);
    } else {
      var colon = authority.lastIndexOf(':');
      if (colon > -1 && authority.indexOf(':') === colon) {
        hostname = authority.slice(0, colon);
      }
    }
    return {
      protocol: match[1].toLowerCase() + ':',
      hostname: hostname.toLowerCase(),
      pathname: match[3] || '/',
    };
  }

  /**
   * Whether a URL names the local bridge: `ws:` on a loopback host carrying
   * {@link BRIDGE_PATH}. Discovery answers must satisfy this so a stray local
   * service cannot send the extension off-machine.
   *
   * @param {string} url - candidate bridge URL.
   * @returns {boolean} true for loopback `ws:` URLs on the bridge path.
   */
  function isLoopbackBridgeUrl(url) {
    if (typeof url !== 'string' || url === '') return false;
    var parts = splitUrl(url);
    if (!parts) return false;
    if (parts.protocol !== 'ws:') return false;
    var hostname = String(parts.hostname).toLowerCase();
    var loopback = hostname === '127.0.0.1'
      || hostname === 'localhost'
      || hostname === '[::1]'
      || hostname === '::1';
    return loopback && parts.pathname === BRIDGE_PATH;
  }

  ns.protocol = {
    BRIDGE_PATH: BRIDGE_PATH,
    BRIDGE_CONFIG_PATH: BRIDGE_CONFIG_PATH,
    BEACON_PORTS: BEACON_PORTS,
    LEGACY_BRIDGE_PORTS: LEGACY_BRIDGE_PORTS,
    HELLO_TIMEOUT_MS: HELLO_TIMEOUT_MS,
    PING_INTERVAL_MS: PING_INTERVAL_MS,
    DEFAULT_READ_MAX_CHARS: DEFAULT_READ_MAX_CHARS,
    MIN_READ_MAX_CHARS: MIN_READ_MAX_CHARS,
    TOOL_NAMES: TOOL_NAMES,
    READ_TOOL_NAMES: READ_TOOL_NAMES,
    WRITE_TOOL_NAMES: WRITE_TOOL_NAMES,
    ERROR_CODES: ERROR_CODES,
    isLoopbackBridgeUrl: isLoopbackBridgeUrl,
  };
})(
  typeof this !== 'undefined' && this
    ? this
    : (typeof globalThis !== 'undefined' ? globalThis : undefined),
);
