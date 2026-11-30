/**
 * dsh Zotero bridge — context capture for the chat side panel (Task P9).
 *
 * LOAD ORDER (classic script, no ESM): this module MUST be evaluated AFTER
 * `src/tools.js`. It reads its dependencies from the shared `DSHZotero`
 * namespace rather than importing them — Zotero's subscript loader cannot
 * parse import/export syntax. `bootstrap.js` loads modules in dependency
 * order; adding `'src/context.js'` immediately after `'src/tools.js'` in
 * `SHIPPED_MODULES` is the P10 wiring step (not part of this task).
 *
 * What it publishes:
 *
 *   DSHZotero.context.createContextCollector(deps)  → { capture(options?) }
 *   DSHZotero.context.formatItemSummary(item, opts) → { title, text }
 *   DSHZotero.context.DEFAULT_MAX_CHARS             → 8000
 *
 * `capture()` returns the EXACT BridgeServer payload shape — an object with
 * precisely the keys `kind`, `title`, `text` — or `null`:
 *
 *   { kind: 'reader'|'selection', title: string, text: string }
 *
 * `kind:'manual'` exists in the DSH-side `ZoteroContextPayload` union but is
 * produced by the panel UI (P8) for pasted text, never by this collector.
 * The BridgeServer maps this shape strictly and drops extras, so no helper
 * fields (`mode`, `capturedAt`, …) are ever forwarded.
 *
 * capture() priority (two independent, per-stage isolated stages):
 *
 *   1. Reader  — the shared `DSHZotero.tools.extractReaderText` in "auto"
 *      mode. Auto rule: SELECTION if non-empty, else ITEM text (notes /
 *      child notes), else the PDF viewer's CURRENT page when the facade can
 *      derive one, else `''`. An empty result — or any throw — falls
 *      through; a reader failure never blocks stage 2.
 *   2. Selection — a formatted summary of the FIRST selected item (title,
 *      localized item type, year, first author, collections, abstract).
 *   3. Neither → `null`.
 *
 * Error contract: `capture()` NEVER rejects. Every stage is wrapped in its
 * own try/catch; unexpected errors are logged as
 * `'dsh-zotero context: <message>'` and the collector returns the partial
 * result or `null`. Logging itself is also failure-isolated.
 *
 * Reader access is NOT reimplemented here: `createZoteroFacade` from
 * tools.js is the only code that knows the Zotero 10 reader API, and
 * `extractReaderText` is the only code that extracts reader text. This
 * module only orchestrates the two context sources and formats item
 * metadata.
 */

(function attachContext(root) {
  'use strict';

  if (!root) return;
  var ns = (root.DSHZotero = root.DSHZotero || {});

  // ---------------------------------------------------------------------------
  // Budget policy
  // ---------------------------------------------------------------------------

  /** Default context text budget (the panel's v1 default). */
  var DEFAULT_MAX_CHARS = 8000;
  /** Upper bound, shared with the reader protocol window. */
  var MAX_MAX_CHARS = 32000;
  /** Lower bound, shared with the reader protocol window. */
  var MIN_MAX_CHARS = 500;

  /**
   * Normalize a context text budget.
   *
   * The default is 8000 (not the tool's 32000: a side-panel message should
   * stay concise). Explicit values are clamped to the protocol's [500, 32000]
   * window so summaries and reader text share one policy; a non-finite or
   * absent value falls back to the default rather than throwing.
   *
   * @param {*} value - requested budget.
   * @returns {number} budget in [500, 32000].
   */
  function normalizeMaxChars(value) {
    if (value === undefined || value === null) return DEFAULT_MAX_CHARS;
    if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_CHARS;
    var n = Math.trunc(value);
    if (n < MIN_MAX_CHARS) return MIN_MAX_CHARS;
    if (n > MAX_MAX_CHARS) return MAX_MAX_CHARS;
    return n;
  }

  // ---------------------------------------------------------------------------
  // Small pure helpers
  // ---------------------------------------------------------------------------

  /** Text for any thrown value; never throws. */
  function errorMessage(error) {
    if (error && typeof error.message === 'string') return error.message;
    try {
      return String(error);
    } catch (_error) {
      return 'unknown error';
    }
  }

  /** Call a getter, converting a throw or nullish value into `fallback`. */
  function readField(item, name, fallback) {
    try {
      var value = item.getField(name);
      return value === undefined || value === null ? fallback : value;
    } catch (_error) {
      return fallback;
    }
  }

  /** Localized field label with an English fallback. */
  function label(strings, key, fallback) {
    try {
      if (strings && typeof strings[key] === 'string' && strings[key] !== '') {
        return strings[key];
      }
    } catch (_error) {
      // a hostile strings table must not break capture
    }
    return fallback;
  }

  /** Four-digit year from a Zotero date field, or an empty string. */
  function yearFrom(date) {
    var match = /(\d{4})/.exec(String(date || ''));
    return match ? match[1] : '';
  }

  /** First creator as `Last, First`, an institutional name, or `''`. */
  function firstAuthor(creators) {
    if (!creators || creators.length === 0) return '';
    var first = creators[0];
    if (!first) return '';
    if (first.name) return String(first.name);
    var last = first.lastName ? String(first.lastName) : '';
    var given = first.firstName ? String(first.firstName) : '';
    if (last && given) return last + ', ' + given;
    return last || given;
  }

  /** Collapse note HTML to plain text for a note's display title. */
  function plainText(html) {
    return String(html || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Turn Zotero's camelCase internal type name into a readable label
   * (`journalArticle` → `Journal Article`). Last-resort fallback only — a
   * localized source wins whenever one exists.
   *
   * @param {string} name - internal type name.
   * @returns {string} spaced, title-cased label.
   */
  function humanizeItemType(name) {
    var spaced = String(name)
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return spaced.split(' ').map(function (word) {
      return word ? word.charAt(0).toUpperCase() + word.slice(1) : word;
    }).join(' ');
  }

  /**
   * Localized item-type label for one item.
   *
   * Synchronous by design (`formatItemSummary` is a pure-ish helper): Zotero
   * builds that expose `getLocalizedString` as an async API are detected via
   * their promise return and fall back to the English `getName` label, and
   * `Zotero.getString('itemTypes.<name>')` is tried in between — that is how
   * Zotero's own pane renders type names. When no registry is available at
   * all (a direct helper call, or a partially initialized Zotero), the
   * item's own internal type name is humanized so the type line is never
   * silently dropped.
   *
   * @param {object} [Zotero] - Zotero application object.
   * @param {object} item - item.
   * @returns {string} type label, or `''`.
   */
  function itemTypeName(Zotero, item) {
    var typeID = null;
    try {
      typeID = item.itemTypeID;
    } catch (_error) {
      typeID = null;
    }
    var typeName = '';
    var hasRegistry = !!(Zotero && Zotero.ItemTypes);

    if (hasRegistry) {
      try {
        if (typeID !== null && typeof Zotero.ItemTypes.getName === 'function') {
          typeName = Zotero.ItemTypes.getName(typeID) || '';
        }
      } catch (_error) {
        typeName = '';
      }

      try {
        if (typeof Zotero.ItemTypes.getLocalizedString === 'function') {
          var localized = Zotero.ItemTypes.getLocalizedString(
            typeID !== null ? typeID : typeName,
          );
          // Ignore a promise: this helper never goes async.
          if (typeof localized === 'string' && localized !== '') return localized;
          if (typeName) {
            localized = Zotero.ItemTypes.getLocalizedString(typeName);
            if (typeof localized === 'string' && localized !== '') return localized;
          }
        }
      } catch (_error) {
        // try the next source
      }

      try {
        if (typeName && typeof Zotero.getString === 'function') {
          var dotted = Zotero.getString('itemTypes.' + typeName);
          if (typeof dotted === 'string' && dotted !== ''
              && dotted !== 'itemTypes.' + typeName) {
            return dotted;
          }
        }
      } catch (_error) {
        // try the plain English name
      }
    }

    if (!typeName) {
      try {
        if (typeof item.itemType === 'string' && item.itemType !== '') typeName = item.itemType;
      } catch (_error) {
        // no type label available
      }
    }
    return typeName ? humanizeItemType(typeName) : '';
  }

  // ---------------------------------------------------------------------------
  // Item summary formatting (testable, DB-free)
  // ---------------------------------------------------------------------------

  /**
   * Format one Zotero item as the plain-text payload of a `selection`
   * context.
   *
   * Pure-ish: it only calls item getters and reads the injected Zotero
   * item-type registry — no DB queries, no network, no saves. Collection
   * names therefore arrive pre-resolved through `options.collections`
   * (resolving them touches the DB and is the collector's job).
   *
   * Output is a labelled field list:
   *
   *     Title: …
   *     Type: …
   *     Year: …
   *     Author: …
   *     Collections: …
   *     Abstract: …
   *
   * Empty optional fields are omitted (missing date/creators/abstract are
   * normal, not errors). The whole text — including the truncation marker —
   * fits within `maxChars`, and the marker is `\n…[truncated N chars]`,
   * the same wording the reader extraction uses.
   *
   * @param {object} item - Zotero item.
   * @param {object} [options]
   * @param {number} [options.maxChars=8000] total budget, clamped [500, 32000].
   * @param {object} [options.Zotero] - for the localized item-type label.
   * @param {object} [options.strings] - label overrides (`title`, `itemType`,
   *   `year`, `author`, `collections`, `abstract`).
   * @param {string[]} [options.collections] - pre-resolved collection names.
   * @returns {{title: string, text: string}} display title and summary text.
   */
  function formatItemSummary(item, options) {
    var opts = options || {};
    var maxChars = normalizeMaxChars(opts.maxChars);
    var Zotero = opts.Zotero;
    var strings = opts.strings;

    var title = String(readField(item, 'title', '') || '').trim();
    if (!title) {
      try {
        if (item.isNote && item.isNote()) title = plainText(item.getNote()).slice(0, 80);
      } catch (_error) {
        // a titleless regular item keeps the fallback below
      }
    }
    if (!title) title = '(untitled)';

    var type = itemTypeName(Zotero, item);
    var year = yearFrom(readField(item, 'date', ''));
    var author = firstAuthor((function () {
      try {
        return item.getCreators();
      } catch (_error) {
        return [];
      }
    })());
    var abstract = String(readField(item, 'abstractNote', '') || '').trim();

    var collections = Array.isArray(opts.collections)
      ? opts.collections.filter(function (name) { return typeof name === 'string' && name !== ''; })
      : [];

    var lines = [];
    lines.push(label(strings, 'title', 'Title') + ': ' + title);
    if (type) lines.push(label(strings, 'itemType', 'Type') + ': ' + type);
    if (year) lines.push(label(strings, 'year', 'Year') + ': ' + year);
    if (author) lines.push(label(strings, 'author', 'Author') + ': ' + author);
    if (collections.length > 0) {
      lines.push(label(strings, 'collections', 'Collections') + ': ' + collections.join(', '));
    }
    if (abstract) lines.push(label(strings, 'abstract', 'Abstract') + ': ' + abstract);

    var text = lines.join('\n');
    if (text.length > maxChars) {
      // Reserve room for the marker so the FINAL payload (marker included)
      // stays within budget — unlike the reader tool, whose legacy contract
      // caps only the body and then appends the suffix.
      var reserve = 24; // '\n…[truncated ' + ≤5 digits + ']' at our window
      var body = text.slice(0, Math.max(0, maxChars - reserve));
      var suffix = '\n…[truncated ' + String(text.length - body.length) + ' chars]';
      text = body + suffix;
    }

    return { title: title, text: text };
  }

  // ---------------------------------------------------------------------------
  // Collector (orchestration over the shared tools facade)
  // ---------------------------------------------------------------------------

  /**
   * Create a context collector for the chat side panel.
   *
   * Requires `src/tools.js` to have been loaded first: both the Zotero facade
   * and the shared reader extractor are read from `DSHZotero.tools`, so this
   * module never reimplements reader access.
   *
   * @param {object} dependencies
   * @param {object} dependencies.Zotero - Zotero application object.
   * @param {object} [dependencies.ZoteroPane] - pane with `getSelectedItems`.
   * @param {object} [dependencies.Zotero_Tabs] - tab bar (`selectedID`).
   * @param {Function} [dependencies.getMainWindow] - `() => Window`.
   * @param {object} [dependencies.strings] - label overrides for summaries.
   * @param {Function} [dependencies.log] - diagnostic sink.
   * @param {Function} [dependencies.now] - clock, used to time diagnostics.
   * @returns {{capture: Function, facade: object}} collector plus its facade.
   * @throws {Error} when `src/tools.js` has not been loaded first.
   */
  function createContextCollector(dependencies) {
    var deps = dependencies || {};
    var Zotero = deps.Zotero;
    var ZoteroPane = deps.ZoteroPane;
    var Zotero_Tabs = deps.Zotero_Tabs;
    var getMainWindow = typeof deps.getMainWindow === 'function'
      ? deps.getMainWindow
      : function () { return null; };
    var strings = deps.strings || {};
    var log = typeof deps.log === 'function' ? deps.log : function () {};
    var now = typeof deps.now === 'function' ? deps.now : function () { return Date.now(); };

    // Read the namespace at construction time so bootstrap's load order is
    // honoured, but read each exported member at CALL time so the unit tests
    // can wrap `DSHZotero.tools.extractReaderText` with a spy/stub.
    var tools = ns.tools;
    if (!tools || typeof tools.createZoteroFacade !== 'function') {
      throw new Error('dsh-zotero context requires src/tools.js to be loaded first');
    }

    // The facade is built here, once, by tools.js — the only module that
    // knows the Zotero 10 reader/item API surface.
    var facade = tools.createZoteroFacade({
      Zotero: Zotero,
      ZoteroPane: ZoteroPane,
      Zotero_Tabs: Zotero_Tabs,
      getMainWindow: getMainWindow,
    });

    /**
     * Log one context diagnostic; logging must never throw.
     * @param {string} message - message without the prefix.
     * @param {number} [started] - capture start time for an elapsed suffix.
     * @returns {void}
     */
    function contextLog(message, started) {
      var suffix = '';
      if (typeof started === 'number') {
        try {
          var current = now();
          if (typeof current === 'number' && Number.isFinite(current)) {
            suffix = ' (' + String(Math.max(0, current - started)) + 'ms)';
          }
        } catch (_error) {
          // no timing available
        }
      }
      try {
        log('dsh-zotero context: ' + String(message) + suffix);
      } catch (_error) {
        // a broken log sink must not break capture
      }
    }

    /**
     * Resolve collection names for one item. This is the one DB-touching
     * helper in the collector; it is isolated so a collections failure never
     * costs us the rest of the summary.
     *
     * @param {object} item - item.
     * @returns {Promise<string[]>} collection names, possibly empty.
     */
    async function collectionNames(item) {
      try {
        if (!Zotero || !Zotero.Collections
            || typeof Zotero.Collections.getCollectionsContainingItems !== 'function') {
          return [];
        }
        var collections = Zotero.Collections.getCollectionsContainingItems([item.id]);
        if (collections && typeof collections.then === 'function') collections = await collections;
        return (collections || []).map(function (collection) {
          return collection && collection.name ? String(collection.name) : '';
        }).filter(Boolean);
      } catch (_error) {
        return [];
      }
    }

    /**
     * Capture context for the next panel message. Never rejects.
     *
     * @param {object} [options]
     * @param {number} [options.maxChars] - text budget (default 8000).
     * @returns {Promise<null|{kind:'reader'|'selection', title:string, text:string}>}
     */
    async function capture(options) {
      var opts = options && typeof options === 'object' ? options : {};
      var maxChars = normalizeMaxChars(opts.maxChars);
      var started = now();

      // ---- Stage 1: active reader (shared extraction, auto mode) ----------
      // Independent try/catch: a reader failure must NOT prevent stage 2.
      if (tools && typeof tools.extractReaderText === 'function') {
        try {
          var readerResult = await tools.extractReaderText(facade, {
            mode: 'auto',
            maxChars: maxChars,
          });
          var readerText = readerResult && typeof readerResult.text === 'string'
            ? readerResult.text
            : '';
          // Empty auto text means "no usable reader chunk": fall through to
          // the selected-item summary rather than shipping an empty payload
          // the BridgeServer would reject.
          if (readerText.trim() !== '') {
            var readerTitle = readerResult
              && typeof readerResult.title === 'string'
              && readerResult.title.trim() !== ''
              ? readerResult.title
              : '(untitled reader)';
            return { kind: 'reader', title: readerTitle, text: readerText };
          }
        } catch (error) {
          // `no-active-tab` is the ordinary "no reader open" outcome, not an
          // error worth flooding the log with; everything else is unexpected.
          if (!(error && error.code === 'no-active-tab')) {
            contextLog('reader: ' + errorMessage(error), started);
          }
        }
      } else {
        contextLog('reader: shared extractReaderText is unavailable; skipping reader context', started);
      }

      // ---- Stage 2: first selected item (formatted summary) ---------------
      // Independent try/catch: any failure settles as null, never a reject.
      try {
        var items = facade.getSelectedItems();
        if (Array.isArray(items) && items.length > 0) {
          var item = items[0];
          var names = await collectionNames(item);
          // Read through the published namespace so tests can stub the
          // formatter when exercising this stage's isolation.
          var formatter = ns.context && typeof ns.context.formatItemSummary === 'function'
            ? ns.context.formatItemSummary
            : formatItemSummary;
          var summary = formatter(item, {
            maxChars: maxChars,
            Zotero: Zotero,
            strings: strings,
            collections: names,
          });
          if (summary && typeof summary.text === 'string' && summary.text.trim() !== '') {
            return {
              kind: 'selection',
              title: typeof summary.title === 'string' && summary.title !== ''
                ? summary.title
                : '(untitled)',
              text: summary.text,
            };
          }
        }
      } catch (error) {
        contextLog('selection: ' + errorMessage(error), started);
      }

      return null;
    }

    return { capture: capture, facade: facade };
  }

  // ---------------------------------------------------------------------------
  // Namespace attachment (additive)
  // ---------------------------------------------------------------------------

  var contextApi = {
    createContextCollector: createContextCollector,
    formatItemSummary: formatItemSummary,
    normalizeMaxChars: normalizeMaxChars,
    DEFAULT_MAX_CHARS: DEFAULT_MAX_CHARS,
  };
  ns.context = contextApi;
})(
  typeof this !== 'undefined' && this
    ? this
    : (typeof globalThis !== 'undefined' ? globalThis : undefined),
);
