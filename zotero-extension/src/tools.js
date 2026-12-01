/**
 * dsh Zotero bridge — tool dispatch and Zotero facade.
 *
 * This module has two deliberately separate halves:
 *
 *  1. `dispatchTable` — pure handlers of the form
 *     `handler(facade, args)`. They reference no Zotero global and call only
 *     methods on the injected facade, so the Node unit tests drive them with
 *     a mock facade.
 *
 *  2. `createZoteroFacade({Zotero, ZoteroPane, Zotero_Tabs, getMainWindow})`
 *     — the only code that knows the Zotero 10 API surface. It is constructed
 *     by `bootstrap.js` and is never invoked by the unit tests.
 *
 * Handlers throw `ZToolError` for validation and domain failures; the total
 * `executeTool()` wrapper converts any outcome into the wire contract:
 * success as `{ok:true, value:{text}}`, failure as
 * `{ok:false, error:{code,message}}`.
 *
 * Zotero note bodies are HTML. Plain text is escaped into `<p>` paragraphs;
 * `html:true` passes the supplied markup through verbatim.
 */

(function attachTools(root) {
  'use strict';

  if (!root) return;
  var ns = (root.DSHZotero = root.DSHZotero || {});

  // ---------------------------------------------------------------------------
  // Errors
  // ---------------------------------------------------------------------------

  /** A tool failure with a stable machine code and human-readable message. */
  class ZToolError extends Error {
    /**
     * @param {string} code - one of the protocol error codes.
     * @param {string} message - text shown to the model.
     */
    constructor(code, message) {
      super(String(message));
      this.name = 'ZToolError';
      this.code = typeof code === 'string' && code !== '' ? code : 'action-failed';
    }
  }

  /** Text for any thrown value; never throws. */
  function errorMessage(error) {
    if (error && typeof error.message === 'string') return error.message;
    try {
      return String(error);
    } catch (_error) {
      return 'unknown error';
    }
  }

  // ---------------------------------------------------------------------------
  // Pure helpers
  // ---------------------------------------------------------------------------

  /**
   * Escape text for inclusion in a Zotero note. Ampersands are escaped first
   * so the entities introduced for the other characters are not re-escaped.
   *
   * @param {string} value - raw text.
   * @returns {string} HTML-safe text.
   */
  function escapeHtml(value) {
    var amp = '&'; // kept as a variable so the source never spells an entity
    var entities = {
      '&': amp + 'amp;',
      '<': amp + 'lt;',
      '>': amp + 'gt;',
      '"': amp + 'quot;',
      "'": amp + '#39;',
    };
    return String(value).replace(/[&<>"']/g, function (character) {
      return entities[character];
    });
  }

  /**
   * Build the note-body fragment for one tool payload.
   *
   * @param {string} text - payload text.
   * @param {boolean} html - when true, `text` is already note HTML.
   * @returns {string} a complete note fragment.
   */
  function noteFragment(text, html) {
    if (html === true) return String(text);
    return '<p>' + escapeHtml(String(text)).replace(/\n/g, '</p><p>') + '</p>';
  }

  /** Collapse HTML to a single line of readable text. */
  function plainText(html) {
    return String(html || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/ /g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** First-line note title for `zotero_list_notes`. */
  function noteTitle(html) {
    var plain = plainText(html);
    if (plain === '') return 'Untitled note';
    return plain.length > 80 ? plain.slice(0, 80) : plain;
  }

  /** A required non-empty string argument. */
  function requireNonEmptyString(value, label) {
    if (typeof value !== 'string') {
      throw new ZToolError('bad-args', label + ' is required and must be a string');
    }
    if (value.trim() === '') {
      throw new ZToolError('bad-args', label + ' must not be empty');
    }
    return value;
  }

  /** Read `itemKey` (or `noteKey`) as a trimmed string key or numeric id. */
  function requireKeyArgument(args, name, label) {
    var raw = args ? args[name] : undefined;
    if (raw === undefined || raw === null) {
      throw new ZToolError('bad-args', label + ' is required');
    }
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      throw new ZToolError('bad-args', label + ' must be a string or number');
    }
    var key = String(raw).trim();
    if (key === '') throw new ZToolError('bad-args', label + ' must not be empty');
    return key;
  }

  /** Optional string argument; an absent or blank value becomes undefined. */
  function optionalStringArgument(args, name) {
    var value = args ? args[name] : undefined;
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
      throw new ZToolError('bad-args', name + ' must be a string');
    }
    var trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }

  /** Optional plain-object argument (arrays are rejected). */
  function optionalObjectArgument(args, name) {
    var value = args ? args[name] : undefined;
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new ZToolError('bad-args', name + ' must be an object');
    }
    return value;
  }

  /** Optional array argument. */
  function optionalArrayArgument(args, name) {
    var value = args ? args[name] : undefined;
    if (value === undefined || value === null) return undefined;
    if (!Array.isArray(value)) {
      throw new ZToolError('bad-args', name + ' must be an array');
    }
    return value;
  }

  /** Optional array of non-empty strings. */
  function optionalStringList(args, name) {
    var list = optionalArrayArgument(args, name);
    if (!list) return undefined;
    for (var i = 0; i < list.length; i++) {
      if (typeof list[i] !== 'string' || list[i].trim() === '') {
        throw new ZToolError('bad-args', name + ' must contain non-empty strings');
      }
    }
    return list;
  }

  /** Optional creator records, validated for shape only. */
  function optionalCreatorList(args) {
    var list = optionalArrayArgument(args, 'creators');
    if (!list) return undefined;
    for (var i = 0; i < list.length; i++) {
      if (!list[i] || typeof list[i] !== 'object' || Array.isArray(list[i])) {
        throw new ZToolError('bad-args', 'creators must contain objects');
      }
    }
    return list;
  }

  /** Optional numeric library id with a light type check. */
  function optionalLibraryID(args) {
    var value = args ? args.libraryID : undefined;
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ZToolError('bad-args', 'libraryID must be a number');
    }
    return Math.trunc(value);
  }

  /** Resolve the target library: explicit id, else the facade default. */
  function resolveLibraryID(facade, args) {
    var explicit = optionalLibraryID(args);
    return explicit === undefined ? facade.getDefaultLibraryID() : explicit;
  }

  /** Clamp a search limit into [1, 100], defaulting to 25. */
  function clampSearchLimit(value) {
    if (value === undefined || value === null) return 25;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ZToolError('bad-args', 'limit must be a finite number');
    }
    return Math.min(100, Math.max(1, Math.trunc(value)));
  }

  /** Clamp a reader-text budget into the protocol's [500, 32000] window. */
  function clampMaxChars(value) {
    if (value === undefined || value === null) {
      return ns.protocol ? ns.protocol.DEFAULT_READ_MAX_CHARS : 32000;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ZToolError('bad-args', 'maxChars must be a finite number');
    }
    var min = ns.protocol ? ns.protocol.MIN_READ_MAX_CHARS : 500;
    var max = ns.protocol ? ns.protocol.DEFAULT_READ_MAX_CHARS : 32000;
    return Math.min(max, Math.max(min, Math.trunc(value)));
  }

  /** Resolve an item key or throw `bad-args` when it is unknown. */
  function resolveItemOrThrow(facade, key, libraryID) {
    var item = facade.resolveItem(key, libraryID);
    if (!item) throw new ZToolError('bad-args', 'item not found: ' + key);
    return item;
  }

  /** True when a value is a non-empty container (object keys or array items). */
  function hasContent(value) {
    if (value === undefined || value === null) return false;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'object') return Object.keys(value).length > 0;
    return false;
  }

  // ---------------------------------------------------------------------------
  // Shared reader text extraction (tool handler + context capture)
  // ---------------------------------------------------------------------------

  /**
   * Best-effort document title for an open reader. Never throws.
   *
   * The facade supplies the Zotero-aware part (`getReaderTitle`, item or
   * parent title); a plain `reader._title` and finally `'(untitled reader)'`
   * cover facades that predate that method (and the unit-test mock).
   *
   * @param {object} facade - Zotero facade.
   * @param {object} reader - reader.
   * @returns {string} non-empty document title.
   */
  function readerDocumentTitle(facade, reader) {
    var title = '';
    if (facade && typeof facade.getReaderTitle === 'function') {
      try {
        title = facade.getReaderTitle(reader);
      } catch (_error) {
        title = '';
      }
    }
    if (typeof title !== 'string' || title.trim() === '') {
      try {
        title = reader && reader._title ? String(reader._title) : '';
      } catch (_error) {
        title = '';
      }
    }
    return title || '(untitled reader)';
  }

  /**
   * Extract text from the open reader against a pure facade.
   *
   * This is the ONE implementation of reader text access: the
   * `zotero_get_reader_text` tool and the side-panel context collector
   * (`src/context.js`) both call it, so their extraction, clamping and
   * truncation behaviour can never drift apart. It references no Zotero
   * global — everything goes through the injected facade, which is what
   * keeps the Node unit tests able to drive it with a mock facade.
   *
   * Modes:
   *  - `'selection'` — current selection; empty settles as
   *    `content-unavailable` (tool contract).
   *  - `'page'`      — one PDF page (`options.page`, 1-based); a non-PDF
   *    reader is `bad-args`; an empty page is `content-unavailable`.
   *  - `'item'`      — whole-document/notes text; none is
   *    `content-unavailable`.
   *  - `'auto'`      — context capture only: selection, else item, else the
   *    PDF viewer's CURRENT page when the facade can derive one, else `''`.
   *    `auto` never raises `content-unavailable`: an empty `text` tells the
   *    caller to fall through to the next context source, and a throw from
   *    any sub-stage is swallowed so a later sub-stage can still succeed.
   *
   * The returned text is truncated to `maxChars` (clamped to the protocol's
   * [500, 32000] window) with the `\n…[truncated N chars]` suffix, exactly
   * as the tool has always done.
   *
   * @param {object} facade - Zotero facade.
   * @param {object} [options]
   * @param {'selection'|'page'|'item'|'auto'} [options.mode='selection']
   * @param {number} [options.page] - 1-based page for `mode:'page'`.
   * @param {number} [options.maxChars] - text budget, clamped [500, 32000].
   * @returns {Promise<{kind:'reader', title:string, text:string, mode:string}>}
   *   `kind` is always `'reader'`; `mode` records which branch produced the
   *   text (`''` when `auto` found nothing). Callers that build a BridgeServer
   *   payload must forward only `kind`/`title`/`text`.
   * @throws {ZToolError} `bad-args`, `no-active-tab`, or `content-unavailable`
   *   for the explicit modes.
   */
  async function extractReaderText(facade, options) {
    var opts = options || {};
    var mode = opts.mode === undefined || opts.mode === null ? 'selection' : opts.mode;
    if (mode !== 'selection' && mode !== 'page' && mode !== 'item' && mode !== 'auto') {
      throw new ZToolError('bad-args', "mode must be one of 'selection', 'page', or 'item'");
    }
    var maxChars = clampMaxChars(opts.maxChars);

    var reader = await facade.getActiveReader();
    if (!reader) {
      throw new ZToolError('no-active-tab', 'no reader is open in the active tab');
    }

    var title = readerDocumentTitle(facade, reader);
    var text;
    var usedMode = mode;

    if (mode === 'auto') {
      // Each sub-stage is isolated: a failure here must not hide a usable
      // fallback, and an empty outcome must not abort the whole capture.
      var selection = '';
      try {
        selection = facade.getReaderSelection(reader);
      } catch (_error) {
        selection = '';
      }
      if (typeof selection === 'string' && selection.trim() !== '') {
        text = selection;
        usedMode = 'selection';
      } else {
        var itemText = null;
        try {
          itemText = await facade.getReaderItemText(reader);
        } catch (_error) {
          itemText = null;
        }
        if (typeof itemText === 'string' && itemText.trim() !== '') {
          text = itemText;
          usedMode = 'item';
        } else if (facade.getReaderType(reader) === 'pdf'
            && typeof facade.getReaderCurrentPage === 'function') {
          var currentPage = null;
          try {
            currentPage = facade.getReaderCurrentPage(reader);
          } catch (_error) {
            currentPage = null;
          }
          if (typeof currentPage === 'number' && Number.isFinite(currentPage) && currentPage >= 1) {
            var pageText = '';
            try {
              pageText = await facade.getReaderPageText(reader, Math.trunc(currentPage));
            } catch (_error) {
              pageText = '';
            }
            if (typeof pageText === 'string' && pageText.trim() !== '') {
              text = pageText;
              usedMode = 'page';
            }
          }
        }
        if (text === undefined) {
          text = '';
          usedMode = '';
        }
      }
    } else if (mode === 'selection') {
      text = facade.getReaderSelection(reader);
      if (typeof text !== 'string' || text.trim() === '') {
        throw new ZToolError('content-unavailable', 'no text is selected in the active reader');
      }
    } else if (mode === 'page') {
      if (facade.getReaderType(reader) !== 'pdf') {
        throw new ZToolError('bad-args', "mode='page' requires a PDF reader");
      }
      var page = opts.page === undefined || opts.page === null ? 1 : opts.page;
      if (typeof page !== 'number' || !Number.isFinite(page) || page < 1 || Math.trunc(page) !== page) {
        throw new ZToolError('bad-args', 'page must be a positive integer');
      }
      text = await facade.getReaderPageText(reader, page);
      if (typeof text !== 'string' || text.trim() === '') {
        throw new ZToolError('content-unavailable', 'no extractable text on page ' + String(page));
      }
    } else {
      text = await facade.getReaderItemText(reader);
      if (typeof text !== 'string' || text.trim() === '') {
        throw new ZToolError('content-unavailable', 'the open reader has no extractable text');
      }
    }

    if (typeof text !== 'string') {
      text = text === undefined || text === null ? '' : String(text);
    }
    if (text.length > maxChars) {
      var dropped = text.length - maxChars;
      text = text.slice(0, maxChars) + '\n…[truncated ' + String(dropped) + ' chars]';
    }
    return { kind: 'reader', title: title, text: text, mode: usedMode };
  }

  // ---------------------------------------------------------------------------
  // Dispatch table (pure; depends only on the facade)
  // ---------------------------------------------------------------------------

  var dispatchTable = {
    /** List every library this bridge can reach. */
    zotero_list_libraries: async function zoteroListLibraries(facade, _args) {
      return facade.listLibraries();
    },

    /** List collections in one library. */
    zotero_list_collections: async function zoteroListCollections(facade, args) {
      var libraryID = resolveLibraryID(facade, args);
      var recursive = args.recursive === true;
      return facade.listCollections(libraryID, recursive);
    },

    /** Search a library by query, itemType, and/or tag. */
    zotero_search_items: async function zoteroSearchItems(facade, args) {
      var query = optionalStringArgument(args, 'query');
      var itemType = optionalStringArgument(args, 'itemType');
      var tag = optionalStringArgument(args, 'tag');
      if (!query && !itemType && !tag) {
        throw new ZToolError('bad-args', 'provide at least one of query, itemType, or tag');
      }
      var libraryID = resolveLibraryID(facade, args);
      var limit = clampSearchLimit(args.limit);
      var items = await facade.searchItems({ query: query, itemType: itemType, tag: tag, libraryID: libraryID });
      return items.slice(0, limit).map(function (item) { return facade.summarizeItem(item); });
    },

    /** Read one item, optionally restricted to named fields. */
    zotero_get_item: async function zoteroGetItem(facade, args) {
      var key = requireKeyArgument(args, 'itemKey', 'itemKey');
      var libraryID = optionalLibraryID(args);
      var item = resolveItemOrThrow(facade, key, libraryID);
      if (args.fields !== undefined) {
        var fields = optionalArrayArgument(args, 'fields');
        if (!fields) throw new ZToolError('bad-args', 'fields must be an array of field names');
        for (var i = 0; i < fields.length; i++) {
          if (typeof fields[i] !== 'string' || fields[i].trim() === '') {
            throw new ZToolError('bad-args', 'fields must contain non-empty strings');
          }
        }
        return facade.getItemDetail(item, fields);
      }
      return facade.getItemDetail(item);
    },

    /** Read the items selected in the Zotero pane. */
    zotero_get_selected: async function zoteroGetSelected(facade, _args) {
      var items = facade.getSelectedItems() || [];
      return items.map(function (item) { return facade.summarizeItem(item); });
    },

    /** Read text from the currently open reader. */
    zotero_get_reader_text: async function zoteroGetReaderText(facade, args) {
      var input = args && typeof args === 'object' ? args : {};
      // Shared extraction lives in `extractReaderText` so the context
      // collector (src/context.js) uses byte-identical reader logic. The tool
      // wire contract is a plain string — `executeTool` applies `formatValue`
      // — so only `text` is forwarded; the shared `kind`/`title`/`mode`
      // fields exist for context capture and must not change this tool's
      // payload shape.
      var result = await extractReaderText(facade, {
        mode: input.mode,
        page: input.page,
        maxChars: input.maxChars,
      });
      return result.text;
    },

    /** List the child notes of an item. */
    zotero_list_notes: async function zoteroListNotes(facade, args) {
      var key = requireKeyArgument(args, 'itemKey', 'itemKey');
      var libraryID = optionalLibraryID(args);
      var item = resolveItemOrThrow(facade, key, libraryID);
      var includeText = args.includeText === true;
      var notes = await facade.listChildNotes(item);
      return notes.map(function (entry) {
        var text = typeof entry.text === 'string' ? entry.text : '';
        var summary = {
          key: entry.key,
          title: noteTitle(text),
          characters: text.length,
        };
        if (includeText) summary.text = text;
        return summary;
      });
    },

    /** Create a top-level item. */
    zotero_create_item: async function zoteroCreateItem(facade, args) {
      var itemType = requireNonEmptyString(args.itemType, 'itemType');
      var title = requireNonEmptyString(args.title, 'title');
      var typeID = facade.getItemTypeID(itemType);
      if (!typeID) {
        throw new ZToolError(
          'bad-args',
          "unknown itemType '" + itemType
            + "'; valid names include journalArticle, book, webpage, conferencePaper, note",
        );
      }
      var libraryID = resolveLibraryID(facade, args);
      var fields = optionalObjectArgument(args, 'fields');
      var creators = optionalCreatorList(args);
      var tags = optionalStringList(args, 'tags');

      var item = facade.newItem(itemType, libraryID);
      if (fields) facade.setFields(item, fields);
      facade.setItemField(item, 'title', title);
      if (creators) facade.setCreators(item, creators);
      if (tags) {
        for (var i = 0; i < tags.length; i++) facade.addItemTag(item, tags[i]);
      }
      await facade.saveItem(item);
      return {
        key: facade.itemKey(item),
        id: facade.itemID(item),
        title: title,
        itemType: itemType,
        libraryID: libraryID,
      };
    },

    /** Update an existing item. */
    zotero_update_item: async function zoteroUpdateItem(facade, args) {
      var key = requireKeyArgument(args, 'itemKey', 'itemKey');
      var libraryID = optionalLibraryID(args);
      var item = resolveItemOrThrow(facade, key, libraryID);

      var fields = optionalObjectArgument(args, 'fields');
      var creators = optionalCreatorList(args);
      var addTags = optionalStringList(args, 'addTags');
      var removeTags = optionalStringList(args, 'removeTags');

      if (!hasContent(fields) && !hasContent(creators)
        && !hasContent(addTags) && !hasContent(removeTags)) {
        throw new ZToolError('bad-args', 'provide at least one of fields, creators, addTags, or removeTags');
      }

      if (fields) facade.setFields(item, fields);
      if (creators) facade.setCreators(item, creators);
      if (addTags) {
        for (var i = 0; i < addTags.length; i++) facade.addItemTag(item, addTags[i]);
      }
      if (removeTags) {
        for (var j = 0; j < removeTags.length; j++) facade.removeItemTag(item, removeTags[j]);
      }
      await facade.saveItem(item);
      return facade.summarizeItem(item);
    },

    /** Add one tag to an item. */
    zotero_add_tag: async function zoteroAddTag(facade, args) {
      var key = requireKeyArgument(args, 'itemKey', 'itemKey');
      var tag = requireNonEmptyString(args.tag, 'tag');
      var libraryID = optionalLibraryID(args);
      var item = resolveItemOrThrow(facade, key, libraryID);
      facade.addItemTag(item, tag);
      await facade.saveItem(item);
      return {
        key: facade.itemKey(item),
        tag: tag,
        tagCount: facade.itemTagCount(item),
      };
    },

    /** Create a child note under an item. */
    zotero_create_note: async function zoteroCreateNote(facade, args) {
      var key = requireKeyArgument(args, 'itemKey', 'itemKey');
      var text = requireNonEmptyString(args.text, 'text');
      var libraryID = optionalLibraryID(args);
      var parent = resolveItemOrThrow(facade, key, libraryID);
      var html = args.html === true;
      var note = await facade.createChildNote(parent, noteFragment(text, html));
      return {
        key: facade.itemKey(note),
        id: facade.itemID(note),
        parentKey: facade.itemKey(parent),
      };
    },

    /** Append text to an existing child note. */
    zotero_append_note: async function zoteroAppendNote(facade, args) {
      var key = requireKeyArgument(args, 'noteKey', 'noteKey');
      var text = requireNonEmptyString(args.text, 'text');
      var libraryID = optionalLibraryID(args);
      var note = resolveItemOrThrow(facade, key, libraryID);
      if (!facade.itemIsNote(note)) {
        throw new ZToolError(
          'bad-args',
          "item '" + key + "' is not a note; use zotero_create_note to add one",
        );
      }
      var html = args.html === true;
      var existing = facade.getNoteText(note);
      facade.setNoteText(note, String(existing || '') + noteFragment(text, html));
      await facade.saveItem(note);
      return {
        key: facade.itemKey(note),
        characters: String(facade.getNoteText(note)).length,
      };
    },
  };

  // ---------------------------------------------------------------------------
  // Total dispatcher and wire formatting
  // ---------------------------------------------------------------------------

  /**
   * Convert a handler value to the canonical `{text}` result.
   * Strings pass through untouched; structured values become pretty JSON.
   *
   * @param {*} value - handler return value.
   * @returns {{text: string}} the wire result payload.
   */
  function formatValue(value) {
    if (typeof value === 'string') return { text: value };
    if (value === undefined || value === null) return { text: '' };
    try {
      var json = JSON.stringify(value, null, 2);
      return { text: json === undefined ? String(value) : json };
    } catch (error) {
      return { text: '[unserializable result: ' + errorMessage(error) + ']' };
    }
  }

  /**
   * Execute one tool and settle as the wire contract. Never throws.
   *
   * @param {object} facade - Zotero facade.
   * @param {string} name - tool name.
   * @param {object} [args] - tool arguments.
   * @returns {Promise<{ok: true, value: {text: string}}|{ok: false, error: {code: string, message: string}}>}
   */
  async function executeTool(facade, name, args) {
    if (typeof name !== 'string' || name === '') {
      return { ok: false, error: { code: 'bad-args', message: 'tool name is required' } };
    }
    var handler = dispatchTable[name];
    if (typeof handler !== 'function') {
      return { ok: false, error: { code: 'bad-args', message: "unknown tool '" + name + "'" } };
    }
    var input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    try {
      var value = await handler(facade, input);
      return { ok: true, value: formatValue(value) };
    } catch (error) {
      if (error instanceof ZToolError) {
        return { ok: false, error: { code: error.code, message: error.message } };
      }
      // Tolerate a coded error thrown by a facade implemented elsewhere.
      if (error && typeof error.code === 'string' && typeof error.message === 'string') {
        return { ok: false, error: { code: error.code, message: error.message } };
      }
      return { ok: false, error: { code: 'action-failed', message: errorMessage(error) } };
    }
  }

  // ---------------------------------------------------------------------------
  // Zotero facade (constructed only by bootstrap.js; not used by unit tests)
  // ---------------------------------------------------------------------------

  /**
   * Build the Zotero-specific facade consumed by every handler.
   *
   * All Zotero 10 API knowledge lives here: item resolution, search
   * conditions, note HTML, reader text extraction, and saves through
   * `saveTx()`. The handlers never touch `Zotero.*` directly.
   *
   * @param {object} dependencies
   * @param {object} dependencies.Zotero - the Zotero application object.
   * @param {object} [dependencies.ZoteroPane] - active pane (`getSelectedItems`).
   * @param {object} [dependencies.Zotero_Tabs] - tab bar (`selectedID`).
   * @param {Function} [dependencies.getMainWindow] - `() => Window`.
   * @returns {object} the facade.
   */
  function createZoteroFacade(dependencies) {
    var deps = dependencies || {};
    var Zotero = deps.Zotero;
    var ZoteroPane = deps.ZoteroPane;
    var Zotero_Tabs = deps.Zotero_Tabs;
    var getMainWindow = typeof deps.getMainWindow === 'function'
      ? deps.getMainWindow
      : function () { return null; };

    if (!Zotero) throw new Error('createZoteroFacade requires a Zotero object');

    /** User-library id; throws before library data is loaded. */
    function defaultLibraryID() {
      return Zotero.Libraries.userLibraryID;
    }

    /** Libraries loaded so far (tolerates a partially initialized Zotero). */
    function loadedLibraries() {
      try {
        return Zotero.Libraries.getAll() || [];
      } catch (_error) {
        return [];
      }
    }

    /** Look a key up in one library, trying the given case and upper case. */
    function lookupKeyInLibrary(key, libraryID) {
      var candidates = [key];
      var upper = key.toUpperCase();
      if (upper !== key) candidates.push(upper);
      for (var i = 0; i < candidates.length; i++) {
        try {
          var item = Zotero.Items.getByLibraryAndKey(libraryID, candidates[i]);
          if (item) return item;
        } catch (_error) {
          // a key lookup that throws means "not found" for our purposes
        }
      }
      return null;
    }

    /**
     * Resolve an item key or numeric id. Keys are unique only within a
     * library, so an explicit libraryID is honoured and a bare key falls back
     * to scanning every loaded library.
     *
     * @param {string|number} keyOrId - key or id.
     * @param {number} [libraryID] - explicit library.
     * @returns {object|null} the item, or null.
     */
    function resolveItem(keyOrId, libraryID) {
      var key = String(keyOrId).trim();
      if (key === '') return null;

      var explicit = typeof libraryID === 'number' && Number.isFinite(libraryID)
        ? Math.trunc(libraryID)
        : null;

      if (explicit !== null) {
        var direct = lookupKeyInLibrary(key, explicit);
        if (direct) return direct;
      } else {
        var user = null;
        try {
          user = defaultLibraryID();
        } catch (_error) {
          user = null;
        }
        if (user !== null) {
          var inUser = lookupKeyInLibrary(key, user);
          if (inUser) return inUser;
        }
      }

      var numeric = Number(key);
      if (Number.isInteger(numeric) && numeric > 0) {
        try {
          var byId = Zotero.Items.get(numeric);
          if (byId) return byId;
        } catch (_error) {
          // fall through to the library scan
        }
      }

      if (explicit === null) {
        var libs = loadedLibraries();
        for (var i = 0; i < libs.length; i++) {
          var libID = libs[i].libraryID;
          try {
            if (libID === defaultLibraryID()) continue;
          } catch (_error) {
            // keep scanning
          }
          var found = lookupKeyInLibrary(key, libID);
          if (found) return found;
        }
      }
      return null;
    }

    /** Four-digit year from a Zotero date field, or an empty string. */
    function extractYear(date) {
      var match = /(\d{4})/.exec(String(date || ''));
      return match ? match[1] : '';
    }

    /** Human label for the first creator (institution or person). */
    function firstCreatorLabel(creators) {
      if (!creators || creators.length === 0) return '';
      var first = creators[0];
      if (first.name) return String(first.name);
      var last = first.lastName ? String(first.lastName) : '';
      var given = first.firstName ? String(first.firstName) : '';
      if (last && given) return last + ', ' + given;
      return last || given;
    }

    /** Plain tag names from `item.getTags()` (`{tag,type}` records). */
    function tagNames(item) {
      try {
        return (item.getTags() || []).map(function (record) {
          return typeof record === 'string' ? record : (record && record.tag) || '';
        }).filter(Boolean);
      } catch (_error) {
        return [];
      }
    }

    /**
     * Standard item summary used by every list/search/get result.
     * @param {object} item - Zotero item.
     * @returns {object} summary.
     */
    function summarizeItem(item) {
      var title = '';
      try {
        title = item.getField('title') || '';
      } catch (_error) {
        title = '';
      }
      if (!title) {
        try {
          if (item.isNote && item.isNote()) title = plainText(item.getNote()).slice(0, 80);
        } catch (_error) {
          // a titleless regular item simply reports an empty title
        }
      }
      var itemType = '';
      try {
        itemType = Zotero.ItemTypes.getName(item.itemTypeID) || '';
      } catch (_error) {
        itemType = '';
      }
      var year = '';
      try {
        year = extractYear(item.getField('date'));
      } catch (_error) {
        year = '';
      }
      var firstAuthor = '';
      try {
        firstAuthor = firstCreatorLabel(item.getCreators());
      } catch (_error) {
        firstAuthor = '';
      }
      return {
        key: item.key,
        id: item.id,
        title: String(title),
        itemType: itemType,
        year: year,
        firstAuthor: firstAuthor,
        tags: tagNames(item),
        libraryID: item.libraryID,
      };
    }

    /** Collection keys/names that contain one item. */
    async function containingCollections(item) {
      try {
        var collections = Zotero.Collections.getCollectionsContainingItems([item.id]);
        if (collections && typeof collections.then === 'function') collections = await collections;
        return (collections || []).map(function (collection) {
          return { key: collection.key, name: collection.name };
        });
      } catch (_error) {
        return [];
      }
    }

    /**
     * Full item record, or a requested field map when `fields` is supplied.
     * @param {object} item - Zotero item.
     * @param {string[]} [fields] - field names to return.
     * @returns {Promise<object>} the record.
     */
    async function getItemDetail(item, fields) {
      var creators = [];
      try {
        creators = item.getCreators() || [];
      } catch (_error) {
        creators = [];
      }
      var collections = await containingCollections(item);
      if (fields !== undefined) {
        var fieldMap = {};
        for (var i = 0; i < fields.length; i++) {
          try {
            fieldMap[fields[i]] = item.getField(fields[i]);
          } catch (_error) {
            fieldMap[fields[i]] = null;
          }
        }
        return {
          key: item.key,
          fields: fieldMap,
          creators: creators,
          tags: tagNames(item),
          collections: collections,
        };
      }
      var summary = summarizeItem(item);
      summary.creators = creators;
      summary.collections = collections;
      return summary;
    }

    /**
     * Run a Zotero search and return the matching items.
     *
     * A free-text query becomes an OR group over title, creator, and full
     * text (`groupStart` / `joinMode` / `groupEnd` markers), which is how
     * Zotero's own quick search builds the same match. `addCondition` takes
     * exactly three arguments: the removed `required` parameter throws.
     *
     * @param {object} criteria - query, itemType, tag, libraryID.
     * @returns {Promise<object[]>} matching items.
     */
    async function searchItems(criteria) {
      var search = new Zotero.Search();
      search.libraryID = criteria.libraryID;
      if (criteria.query) {
        search.addCondition('groupStart', 'true', '');
        search.addCondition('joinMode', 'any');
        search.addCondition('title', 'contains', criteria.query);
        search.addCondition('creator', 'contains', criteria.query);
        search.addCondition('fulltextContent', 'contains', criteria.query);
        search.addCondition('groupEnd', 'true', '');
      }
      if (criteria.itemType) search.addCondition('itemType', 'is', criteria.itemType);
      if (criteria.tag) search.addCondition('tag', 'is', criteria.tag);
      var ids = await search.search();
      var items = Zotero.Items.get(ids || []);
      return (items || []).filter(Boolean);
    }

    /** Set one field, translating Zotero's throw into `bad-args`. */
    function setItemField(item, name, value) {
      var normalized = value === undefined || value === null ? '' : String(value);
      try {
        item.setField(name, normalized);
      } catch (error) {
        throw new ZToolError('bad-args', "invalid field '" + name + "': " + errorMessage(error));
      }
    }

    /** Set several fields, naming the first invalid one. */
    function setFields(item, fields) {
      Object.keys(fields).forEach(function (name) {
        setItemField(item, name, fields[name]);
      });
    }

    /** Map wire creator records onto Zotero's `setCreators` shape. */
    function setCreators(item, creators) {
      var mapped = creators.map(function (creator) {
        var creatorType = typeof creator.creatorType === 'string' && creator.creatorType !== ''
          ? creator.creatorType
          : 'author';
        if (typeof creator.name === 'string' && creator.name.trim() !== '') {
          return { name: creator.name, creatorType: creatorType };
        }
        return {
          firstName: typeof creator.firstName === 'string' ? creator.firstName : '',
          lastName: typeof creator.lastName === 'string' ? creator.lastName : '',
          creatorType: creatorType,
        };
      });
      try {
        item.setCreators(mapped);
      } catch (error) {
        throw new ZToolError('bad-args', 'invalid creators: ' + errorMessage(error));
      }
    }

    /** Remove a tag, preferring `removeTag` and falling back to `setTags`. */
    function removeItemTag(item, tag) {
      if (typeof item.removeTag === 'function') {
        item.removeTag(tag);
        return;
      }
      var tags = item.getTags() || [];
      item.setTags(tags.filter(function (record) {
        var name = typeof record === 'string' ? record : (record && record.tag) || '';
        return name !== tag;
      }));
    }

    /** Child notes as `{item, key, text}` plain records. */
    async function listChildNotes(item) {
      var notes = [];
      try {
        var ids = item.getNotes();
        notes = Zotero.Items.get(ids || []).filter(Boolean);
      } catch (_error) {
        // `getNotes()` throws when child-item data is unavailable; scan instead.
        try {
          var all = await Zotero.Items.getAll(item.libraryID);
          notes = (all || []).filter(function (candidate) {
            if (!candidate) return false;
            try {
              return candidate.isNote()
                && (candidate.parentItemID === item.id || candidate.parentKey === item.key);
            } catch (_inner) {
              return false;
            }
          });
        } catch (_innerError) {
          notes = [];
        }
      }
      return notes.filter(function (candidate) {
        try {
          return candidate.isNote();
        } catch (_error) {
          return false;
        }
      }).map(function (note) {
        var text = '';
        try {
          text = note.getNote();
        } catch (_error) {
          text = '';
        }
        return { item: note, key: note.key, text: text };
      });
    }

    /** Create and save a child note whose body is already HTML. */
    async function createChildNote(parent, htmlFragment) {
      var note = new Zotero.Item('note');
      note.libraryID = parent.libraryID;
      note.parentID = parent.id;
      note.setNote(String(htmlFragment));
      await note.saveTx();
      return note;
    }

    /** The reader attached to the selected tab, awaiting its init promise. */
    async function getActiveReader() {
      var tabs = Zotero_Tabs;
      if (!tabs) {
        try {
          var win = getMainWindow();
          if (win) tabs = win.Zotero_Tabs;
        } catch (_error) {
          tabs = null;
        }
      }
      var tabID = tabs && tabs.selectedID;
      if (!tabID) return null;
      var reader = null;
      try {
        reader = Zotero.Reader.getByTabID(tabID);
      } catch (_error) {
        return null;
      }
      if (!reader) return null;
      try {
        if (reader._initPromise) await reader._initPromise;
      } catch (_error) {
        // an uninitialized reader is treated as unavailable by the caller
      }
      return reader;
    }

    /** Reader type: 'pdf' | 'epub' | 'snapshot', or an empty string. */
    function getReaderType(reader) {
      try {
        return reader._type || '';
      } catch (_error) {
        return '';
      }
    }

    /**
     * Current selection in the reader.
     *
     * `reader._iframeWindow` is reader.html (the chrome page); PDF.js and the
     * EPUB view render their text in a NESTED iframe, so their selections are
     * invisible to `reader.html.getSelection()`. Read the internal primary
     * view first — Zotero itself dispatches pointer events into
     * `_primaryView._iframeWindow` — then fall back to the chrome window for
     * note readers, whose content lives there directly.
     * @param {object} reader - active reader.
     * @returns {string} selected text, or '' when nothing is selected.
     */
    function getReaderSelection(reader) {
      var windows = [];
      try {
        var view = reader && reader._internalReader && reader._internalReader._primaryView;
        if (view && view._iframeWindow) windows.push(view._iframeWindow);
      } catch (_error) {
        // internal reader not ready; the chrome fallback still applies
      }
      try {
        if (reader && reader._iframeWindow) windows.push(reader._iframeWindow);
      } catch (_error) {
        // no readable window at all
      }
      for (var i = 0; i < windows.length; i++) {
        try {
          var win = windows[i];
          if (!win || typeof win.getSelection !== 'function') continue;
          var selection = win.getSelection();
          var text = selection ? String(selection.toString()) : '';
          if (text.trim() !== '') return text;
        } catch (_error) {
          // a torn-down iframe must not hide a selection elsewhere
        }
      }
      return '';
    }

    /**
     * Extract one PDF page's text through PDF.js.
     *
     * The reader's viewer iframe is a separate `resource://` compartment, so
     * `PDFViewerApplication` and everything reached through it arrive wrapped;
     * method calls on a wrapped page can resolve to an object whose
     * `getTextContent` is invisible to this compartment. Unwrap each hop
     * before use — this is the standard chrome-drives-content pattern.
     *
     * @param {object} reader - PDF reader.
     * @param {number} page - 1-based page number.
     * @returns {Promise<string>} joined text items.
     */
    async function getReaderPageText(reader, page) {
      try {
        var primaryView = reader._internalReader && reader._internalReader._primaryView;
        var viewWindow = primaryView && primaryView._iframeWindow;
        var application = unwrapContentObject(viewWindow && viewWindow.PDFViewerApplication);
        if (!application) throw new Error('PDF viewer is not ready');
        var viewer = application.pdfViewer || application;
        if (viewer && viewer.firstPagePromise) await viewer.firstPagePromise;
        else if (application.firstPagePromise) await application.firstPagePromise;
        var pdfDocument = unwrapContentObject(application.pdfDocument || (viewer && viewer.pdfDocument));
        if (!pdfDocument || typeof pdfDocument.getPage !== 'function') throw new Error('PDF document is not loaded');
        var pdfPage = unwrapContentObject(await pdfDocument.getPage(page));
        if (!pdfPage || typeof pdfPage.getTextContent !== 'function') {
          throw new Error('PDF page ' + page + ' is not a PDF.js page: ' + describeObject(pdfPage));
        }
        var textContent = await pdfPage.getTextContent();
        return (textContent.items || []).map(function (item) { return item.str; }).join(' ');
      } catch (error) {
        throw new Error('cannot extract PDF page text: ' + errorMessage(error));
      }
    }

    /**
     * Whole-document text for `mode:'item'`: a note's own body, or the
     * concatenated child notes of the reader's (parent) item.
     * @param {object} reader - reader.
     * @returns {Promise<string|null>} text, or null when there is none.
     */
    async function getReaderItemText(reader) {
      var item = null;
      try {
        item = Zotero.Items.get(reader.itemID);
      } catch (_error) {
        item = null;
      }
      if (!item) return null;
      try {
        if (item.isNote()) return item.getNote();
      } catch (_error) {
        // not a note: look for child notes below
      }

      var parent = null;
      try {
        parent = item.parentItem;
      } catch (_error) {
        parent = null;
      }
      if (!parent) {
        try {
          if (item.parentKey) parent = Zotero.Items.getByLibraryAndKey(item.libraryID, item.parentKey);
        } catch (_error) {
          parent = null;
        }
      }
      if (!parent) {
        try {
          if (item.parentID) parent = Zotero.Items.get(item.parentID);
        } catch (_error) {
          parent = null;
        }
      }

      var target = parent || item;
      var texts = [];
      try {
        var noteIDs = target.getNotes();
        var notes = Zotero.Items.get(noteIDs || []).filter(Boolean);
        for (var i = 0; i < notes.length; i++) {
          try {
            var text = notes[i].getNote();
            if (text) texts.push(text);
          } catch (_error) {
            // skip an unreadable note
          }
        }
      } catch (_error) {
        texts = [];
      }
      return texts.length > 0 ? texts.join('\n\n') : null;
    }

    /**
     * Document title for an open reader, for context capture.
     *
     * A reader's `itemID` is usually a CHILD item — a PDF/EPUB attachment, a
     * note, or an annotation. Those children either have no meaningful title
     * of their own or expose the filename, so the parent item's title (the
     * actual paper) is preferred whenever a parent exists; a standalone item
     * contributes its own title. `reader._title` (Zotero's own tab label) and
     * finally `'(untitled reader)'` are the last resorts.
     *
     * @param {object} reader - reader.
     * @returns {string} non-empty document title.
     */
    function getReaderTitle(reader) {
      var item = null;
      try {
        item = Zotero.Items.get(reader.itemID);
      } catch (_error) {
        item = null;
      }
      var parent = null;
      if (item) {
        try {
          parent = item.parentItem || null;
        } catch (_error) {
          parent = null;
        }
        if (!parent) {
          try {
            if (item.parentKey) {
              parent = Zotero.Items.getByLibraryAndKey(item.libraryID, item.parentKey) || null;
            }
          } catch (_error) {
            parent = null;
          }
        }
        if (!parent) {
          try {
            if (item.parentID) parent = Zotero.Items.get(item.parentID) || null;
          } catch (_error) {
            parent = null;
          }
        }
      }

      var title = '';
      if (parent) {
        try {
          title = parent.getField('title') || '';
        } catch (_error) {
          title = '';
        }
      }
      if (!title && item) {
        try {
          title = item.getField('title') || '';
        } catch (_error) {
          title = '';
        }
      }
      if (!title) {
        try {
          title = reader && reader._title ? String(reader._title) : '';
        } catch (_error) {
          title = '';
        }
      }
      return title || '(untitled reader)';
    }

    /**
     * 1-based page the PDF viewer is currently showing, or `null` when the
     * viewer does not expose one (not ready, or not a PDF). Used by the
     * context collector's `auto` fallback so it captures a reasonable chunk
     * instead of arbitrarily page 1.
     *
     * @param {object} reader - PDF reader.
     * @returns {number|null} current page, or null.
     */
    function getReaderCurrentPage(reader) {
      try {
        var primaryView = reader._internalReader && reader._internalReader._primaryView;
        var viewWindow = primaryView && primaryView._iframeWindow;
        var application = viewWindow && viewWindow.PDFViewerApplication;
        var viewer = application && (application.pdfViewer || application);
        var number = viewer && viewer.currentPageNumber;
        if (typeof number === 'number' && Number.isFinite(number) && number >= 1) {
          return Math.trunc(number);
        }
      } catch (_error) {
        // viewer not ready or not a PDF
      }
      return null;
    }

    /** Items currently selected in the Zotero pane. */
    function getSelectedItems() {
      if (!ZoteroPane || typeof ZoteroPane.getSelectedItems !== 'function') return [];
      try {
        return ZoteroPane.getSelectedItems() || [];
      } catch (_error) {
        return [];
      }
    }

    return {
      // libraries and collections
      getDefaultLibraryID: defaultLibraryID,
      listLibraries: function () {
        return loadedLibraries().map(function (library) {
          return {
            libraryID: library.libraryID,
            name: library.name,
            type: library.type,
            editable: !!library.editable,
            filesEditable: !!library.filesEditable,
          };
        });
      },
      listCollections: function (libraryID, recursive) {
        var collections = Zotero.Collections.getByLibrary(libraryID, recursive === true) || [];
        return collections.map(function (collection) {
          return {
            id: collection.id,
            key: collection.key,
            libraryID: collection.libraryID,
            name: collection.name,
            parentKey: collection.parentKey || null,
            parentID: collection.parentID || null,
          };
        });
      },

      // items
      resolveItem: resolveItem,
      summarizeItem: summarizeItem,
      getItemDetail: getItemDetail,
      getSelectedItems: getSelectedItems,
      searchItems: searchItems,
      getItemTypeID: function (name) {
        try {
          return Zotero.ItemTypes.getID(name);
        } catch (_error) {
          // UnloadedDataException: report the type as unknown rather than
          // crashing the dispatch loop; startup awaits full initialization.
          return false;
        }
      },
      getItemTypeName: function (id) {
        try {
          return Zotero.ItemTypes.getName(id) || '';
        } catch (_error) {
          return '';
        }
      },
      newItem: function (itemType, libraryID) {
        var item = new Zotero.Item(itemType);
        if (libraryID !== undefined) item.libraryID = libraryID;
        return item;
      },
      setItemField: setItemField,
      setFields: setFields,
      setCreators: setCreators,
      addItemTag: function (item, tag) {
        item.addTag(tag);
      },
      removeItemTag: removeItemTag,
      itemTagCount: function (item) {
        return tagNames(item).length;
      },
      saveItem: async function (item) {
        return item.saveTx();
      },
      itemKey: function (item) { return item.key; },
      itemID: function (item) { return item.id; },
      itemIsNote: function (item) { return !!item.isNote(); },

      // notes
      getNoteText: function (note) { return note.getNote(); },
      setNoteText: function (note, html) { note.setNote(String(html)); },
      createChildNote: createChildNote,
      listChildNotes: listChildNotes,

      // reader
      getActiveReader: getActiveReader,
      getReaderType: getReaderType,
      getReaderSelection: getReaderSelection,
      getReaderPageText: getReaderPageText,
      getReaderItemText: getReaderItemText,
      getReaderTitle: getReaderTitle,
      getReaderCurrentPage: getReaderCurrentPage,

      // metadata
      getZoteroVersion: function () {
        return typeof Zotero.version === 'string' ? Zotero.version : '';
      },
    };
  }

  /**
   * Follow a cross-compartment object to its unwrapped target when one is
   * reachable; otherwise return the value unchanged. Wrapped content objects
   * expose `wrappedJSObject`; the XPCNativeWrapper fallback covers objects
   * reached through a different chrome API. Never throws.
   *
   * Module scope so both the nested reader extractor and `ns.tools` can reach
   * it; the reader's viewer iframe is a separate `resource://` compartment and
   * PDF.js objects reached from there arrive wrapped.
   *
   * @param {object} value - candidate object.
   * @returns {object} the raw object, or the original.
   */
  function unwrapContentObject(value) {
    if (value === null || value === undefined) return value;
    try {
      var raw = value.wrappedJSObject;
      if (raw !== null && raw !== undefined) return raw;
    } catch (_error) {
      // fall through
    }
    try {
      if (typeof XPCNativeWrapper !== 'undefined' && typeof XPCNativeWrapper.unwrap === 'function') {
        return XPCNativeWrapper.unwrap(value);
      }
    } catch (_error) {
      // fall through
    }
    return value;
  }

  /**
   * Describe an unexpected object for a diagnostic error message.
   * @param {object} value - value found where a PDF.js page was expected.
   * @returns {string} toString tag, constructor name, and sample keys.
   */
  function describeObject(value) {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    var tag = Object.prototype.toString.call(value);
    var ctor = '';
    var own = [];
    var proto = [];
    try { ctor = value.constructor && value.constructor.name ? String(value.constructor.name) : ''; } catch (_error) { /* opaque */ }
    // Own keys say what state the object carries; prototype names say what
    // class it is. Both are wanted when a PDF.js page was expected and some
    // other object arrived instead.
    try { own = Object.getOwnPropertyNames(value).slice(0, 12); } catch (_error) { /* opaque */ }
    try { proto = Object.getOwnPropertyNames(Object.getPrototypeOf(value)).slice(0, 10); } catch (_error) { /* opaque */ }
    return tag + (ctor ? ' (' + ctor + ')' : '')
      + ' own=[' + own.join(',') + ']'
      + ' proto=[' + proto.join(',') + ']';
  }

  ns.tools = {
    ZToolError: ZToolError,
    dispatchTable: dispatchTable,
    executeTool: executeTool,
    formatValue: formatValue,
    escapeHtml: escapeHtml,
    noteFragment: noteFragment,
    noteTitle: noteTitle,
    createZoteroFacade: createZoteroFacade,
    // Shared reader extraction used by the zotero_get_reader_text handler and
    // by src/context.js; additive export so context capture never duplicates
    // reader logic.
    extractReaderText: extractReaderText,
    // Cross-compartment helpers used by getReaderPageText; exported for tests
    // and so context.js can unwrap reader objects the same way.
    unwrapContentObject: unwrapContentObject,
    describeObject: describeObject,
  };
})(
  typeof this !== 'undefined' && this
    ? this
    : (typeof globalThis !== 'undefined' ? globalThis : undefined),
);
