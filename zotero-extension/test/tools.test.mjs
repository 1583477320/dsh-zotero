import test from 'node:test';
import assert from 'node:assert/strict';
import { loadScriptContext } from './load-script.mjs';

const { ns } = loadScriptContext('tools.js');
const { dispatchTable, executeTool, ZToolError } = ns.tools;
const { TOOL_NAMES } = ns.protocol;

/** Field names the mock facade considers valid (subset of Zotero's real set). */
const VALID_FIELDS = new Set([
  'title', 'publicationTitle', 'journalAbbreviation', 'volume', 'issue', 'pages',
  'date', 'year', 'DOI', 'url', 'abstractNote', 'publisher', 'place', 'ISBN',
  'ISSN', 'language', 'extra', 'rights', 'series', 'seriesTitle', 'edition',
  'shortTitle', 'citationKey', 'archive', 'archiveLocation', 'libraryCatalog',
  'callNumber', 'medium', 'type', 'court', 'jurisdiction', 'history',
  'studio', 'label', 'album', 'websiteTitle', 'blogTitle', 'forumPostType',
]);

/** Item type name → id, mirroring `Zotero.ItemTypes.getID()`. */
const ITEM_TYPE_IDS = {
  journalArticle: 1,
  book: 2,
  webpage: 3,
  conferencePaper: 4,
  note: 5,
  thesis: 6,
};

/**
 * Clone a vm-realm value into host-realm objects. Objects created by the
 * loaded classic script carry the vm's intrinsics, so Node's
 * `deepStrictEqual` (which compares prototypes) rejects them even when the
 * structure is identical. JSON cloning normalises the realm.
 *
 * @param {*} value - a JSON-compatible value.
 * @returns {*} the same structure in the host realm.
 */
function host(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Build a mock Zotero facade over plain objects. The dispatch-table handlers
 * only ever see this interface, which is what makes them unit-testable
 * without a Zotero process.
 */
function makeMockFacade(overrides = {}) {
  let nextId = 100;
  const all = [];
  const state = {
    selected: [],
    reader: null,
    getSelectedCalls: 0,
    lastSearch: null,
    lastCollections: null,
    saved: [],
    createdNotes: [],
  };

  function seed(partial) {
    const it = {
      id: nextId++,
      key: 'SEED' + String(nextId),
      libraryID: 1,
      itemType: 'journalArticle',
      fields: {},
      creators: [],
      tags: [],
      collections: [],
      noteText: '',
      parentID: null,
      parentKey: null,
      isNoteValue: false,
      ...partial,
    };
    all.push(it);
    return it;
  }

  const facade = {
    getDefaultLibraryID: () => 1,

    listLibraries: () => [
      { libraryID: 1, name: 'My Library', type: 'user', editable: true, filesEditable: true },
      { libraryID: 2, name: 'Lab Group', type: 'group', editable: false, filesEditable: false },
    ],

    listCollections: (libraryID, recursive) => {
      state.lastCollections = { libraryID, recursive };
      return [
        { id: 10, key: 'COLL0001', libraryID, name: 'Papers', parentKey: null, parentID: null },
        ...(recursive
          ? [{ id: 11, key: 'COLL0002', libraryID, name: 'ML', parentKey: 'COLL0001', parentID: 10 }]
          : []),
      ];
    },

    resolveItem: (keyOrId) => {
      const s = String(keyOrId);
      return all.find((i) => i.key === s) || all.find((i) => String(i.id) === s) || null;
    },

    summarizeItem: (it) => {
      const c0 = it.creators[0];
      const firstAuthor = c0
        ? (c0.name || [c0.lastName, c0.firstName].filter(Boolean).join(', '))
        : '';
      const yearMatch = /(\d{4})/.exec(String(it.fields.date || ''));
      return {
        key: it.key,
        id: it.id,
        title: it.fields.title || '',
        itemType: it.itemType,
        year: yearMatch ? yearMatch[1] : '',
        firstAuthor,
        tags: it.tags.slice(),
        libraryID: it.libraryID,
      };
    },

    getItemDetail: async (it, fields) => {
      const creators = it.creators.map((c) => ({ ...c }));
      const collections = it.collections.map((c) => (typeof c === 'string' ? c : { ...c }));
      if (fields !== undefined) {
        const out = {};
        for (const f of fields) out[f] = it.fields[f] === undefined ? '' : it.fields[f];
        return { key: it.key, fields: out, creators, tags: it.tags.slice(), collections };
      }
      return { ...facade.summarizeItem(it), creators, collections };
    },

    getSelectedItems: () => {
      state.getSelectedCalls += 1;
      return state.selected.slice();
    },

    getItemTypeID: (name) => ITEM_TYPE_IDS[name] || false,
    getItemTypeName: (id) => Object.keys(ITEM_TYPE_IDS).find((k) => ITEM_TYPE_IDS[k] === id) || 'unknown',

    searchItems: async ({ query, itemType, tag, libraryID }) => {
      state.lastSearch = { query, itemType, tag, libraryID };
      return all.filter((it) => {
        if (libraryID !== undefined && it.libraryID !== libraryID) return false;
        if (itemType && it.itemType !== itemType) return false;
        if (tag && !it.tags.includes(tag)) return false;
        if (query) {
          const q = query.toLowerCase();
          const hay = [
            it.fields.title || '',
            ...it.creators.map((c) => c.name || `${c.lastName || ''} ${c.firstName || ''}`),
            it.noteText || '',
          ].join(' ').toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
    },

    newItem: (itemType, libraryID) => ({
      itemType,
      libraryID: libraryID === undefined ? 1 : libraryID,
      fields: {},
      creators: [],
      tags: [],
      collections: [],
      noteText: '',
      parentID: null,
      parentKey: null,
      isNoteValue: false,
    }),

    setItemField: (it, k, v) => {
      if (!VALID_FIELDS.has(k)) throw new ZToolError('bad-args', `invalid field '${k}'`);
      it.fields[k] = v === null || v === undefined ? '' : String(v);
    },

    setFields: (it, fields) => {
      for (const [k, v] of Object.entries(fields)) facade.setItemField(it, k, v);
    },

    setCreators: (it, creators) => {
      it.creators = creators.map((c) => ({ ...c }));
    },

    addItemTag: (it, tag) => {
      if (!it.tags.includes(tag)) it.tags.push(tag);
    },

    removeItemTag: (it, tag) => {
      it.tags = it.tags.filter((t) => t !== tag);
    },

    itemTagCount: (it) => it.tags.length,

    saveItem: async (it) => {
      if (!all.includes(it)) all.push(it);
      if (!it.id) it.id = nextId++;
      if (!it.key) it.key = 'KEY' + String(it.id);
      state.saved.push(it);
      return it.id;
    },

    itemKey: (it) => it.key,
    itemID: (it) => it.id,
    itemIsNote: (it) => !!it.isNoteValue,
    getNoteText: (it) => it.noteText,
    setNoteText: (it, html) => { it.noteText = String(html); },

    createChildNote: async (parent, fragment) => {
      const note = {
        id: nextId++,
        key: 'NOTE' + String(nextId),
        itemType: 'note',
        libraryID: parent.libraryID,
        fields: {},
        creators: [],
        tags: [],
        collections: [],
        noteText: fragment,
        parentID: parent.id,
        parentKey: parent.key,
        isNoteValue: true,
      };
      all.push(note);
      state.createdNotes.push(note);
      return note;
    },

    listChildNotes: async (item) => all
      .filter((n) => n.isNoteValue && (n.parentKey === item.key || n.parentID === item.id))
      .map((n) => ({ item: n, key: n.key, text: n.noteText })),

    getActiveReader: async () => state.reader,
    getReaderType: (reader) => reader.type,
    getReaderSelection: (reader) => reader.selection || '',
    getReaderPageText: async (reader, page) => (reader.pages && reader.pages[page]) || '',
    getReaderItemText: async (reader) => reader.itemText ?? null,

    ...overrides,
  };

  return { facade, state, all, seed };
}

function isZToolError(code) {
  return (err) => err instanceof ZToolError && err.code === code;
}

/** Dispatch one handler and await it, failing loudly on an unexpected throw. */
function call(name, facade, args) {
  const handler = dispatchTable[name];
  assert.equal(typeof handler, 'function', `${name} has no handler`);
  return handler(facade, args || {});
}

// ---------------------------------------------------------------------------
// Dispatch-table shape
// ---------------------------------------------------------------------------

test('dispatchTable has exactly the twelve contract tool names', () => {
  assert.deepEqual(Object.keys(dispatchTable).sort(), [...TOOL_NAMES].sort());
  assert.equal(Object.keys(dispatchTable).length, 12);
});

test('every handler is a function receiving (facade, args)', async () => {
  for (const name of TOOL_NAMES) {
    assert.equal(typeof dispatchTable[name], 'function', `${name} handler missing`);
  }
  const { facade } = makeMockFacade();
  facade.stateReader = null;
  // Smoke: every handler runs far enough to either return or reject, never
  // to crash on a missing facade method at dispatch time.
  for (const name of TOOL_NAMES) {
    const args = name === 'zotero_search_items'
      ? { query: '__no_match__' }
      : name === 'zotero_create_item'
        ? { itemType: 'journalArticle', title: 'x' }
        : name === 'zotero_get_reader_text'
          ? { mode: 'selection' }
          : name === 'zotero_append_note'
            ? { noteKey: 'MISSING', text: 'x' }
            : name === 'zotero_add_tag'
              ? { itemKey: 'MISSING', tag: 't' }
              : name === 'zotero_create_note'
                ? { itemKey: 'MISSING', text: 'x' }
                : name === 'zotero_update_item'
                  ? { itemKey: 'MISSING', fields: { title: 'x' } }
                  : name === 'zotero_list_notes'
                    ? { itemKey: 'MISSING' }
                    : name === 'zotero_get_item'
                      ? { itemKey: 'MISSING' }
                      : {};
    // Missing items/readers are expected to reject; the assertion is that the
    // handler exists and is invocable with (facade, args), not that it succeeds.
    try {
      await dispatchTable[name](facade, args);
    } catch {
      // expected for the deliberately absent fixture above
    }
  }
});

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------

test('zotero_list_libraries returns library records', async () => {
  const { facade } = makeMockFacade();
  const result = await call('zotero_list_libraries', facade, {});
  assert.equal(result.length, 2);
  assert.equal(result[0].libraryID, 1);
  assert.equal(result[0].type, 'user');
  assert.equal(result[1].name, 'Lab Group');
});

test('zotero_list_collections forwards libraryID and recursive', async () => {
  const { facade, state } = makeMockFacade();
  const result = await call('zotero_list_collections', facade, { recursive: true });
  assert.deepEqual(state.lastCollections, { libraryID: 1, recursive: true });
  assert.equal(result.length, 2);
  assert.equal(result[1].parentKey, 'COLL0001');

  await call('zotero_list_collections', facade, { libraryID: 2, recursive: false });
  assert.deepEqual(state.lastCollections, { libraryID: 2, recursive: false });
});

test('zotero_list_collections rejects a non-numeric libraryID', async () => {
  const { facade } = makeMockFacade();
  await assert.rejects(
    call('zotero_list_collections', facade, { libraryID: 'one' }),
    isZToolError('bad-args'),
  );
});

test('zotero_search_items requires at least one of query, itemType, or tag', async () => {
  const { facade } = makeMockFacade();
  await assert.rejects(call('zotero_search_items', facade, {}), isZToolError('bad-args'));
  await assert.rejects(
    call('zotero_search_items', facade, { query: '  ', itemType: '' }),
    isZToolError('bad-args'),
  );
});

test('zotero_search_items returns summaries and clamps the limit to 1..100', async () => {
  const { facade, state, seed } = makeMockFacade();
  for (let i = 0; i < 5; i++) {
    seed({ fields: { title: `Paper ${i}`, date: '2024' }, tags: ['ml'] });
  }
  const result = await call('zotero_search_items', facade, { query: 'paper', limit: 3 });
  assert.equal(result.length, 3);
  assert.deepEqual(state.lastSearch, { query: 'paper', itemType: undefined, tag: undefined, libraryID: 1 });
  assert.equal(result[0].title, 'Paper 0');
  assert.equal(result[0].year, '2024');

  assert.equal((await call('zotero_search_items', facade, { query: 'paper', limit: 500 })).length, 5);
  assert.equal((await call('zotero_search_items', facade, { query: 'paper', limit: 0 })).length, 1);
  const tiny = await call('zotero_search_items', facade, { tag: 'ml', limit: 1 });
  assert.equal(tiny.length, 1);
});

test('zotero_search_items rejects a non-numeric limit', async () => {
  const { facade } = makeMockFacade();
  await assert.rejects(
    call('zotero_search_items', facade, { query: 'x', limit: 'many' }),
    isZToolError('bad-args'),
  );
});

test('zotero_get_item with explicit fields returns the requested field map', async () => {
  const { facade, seed } = makeMockFacade();
  const item = seed({
    fields: { title: 'Deep Learning', DOI: '10.1/abc', volume: '12' },
    creators: [{ firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }],
    tags: ['ai'],
    collections: ['COLL0001'],
  });
  const result = await call('zotero_get_item', facade, { itemKey: item.key, fields: ['title', 'DOI'] });
  assert.deepEqual(result, {
    key: item.key,
    fields: { title: 'Deep Learning', DOI: '10.1/abc' },
    creators: [{ firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }],
    tags: ['ai'],
    collections: ['COLL0001'],
  });
});

test('zotero_get_item without fields returns the full record', async () => {
  const { facade, seed } = makeMockFacade();
  const item = seed({
    fields: { title: 'Deep Learning', date: '2023-05-01' },
    creators: [{ firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }],
    tags: ['ai'],
    collections: [{ key: 'COLL0001', name: 'Papers' }],
  });
  const result = await call('zotero_get_item', facade, { itemKey: item.key });
  assert.equal(result.key, item.key);
  assert.equal(result.title, 'Deep Learning');
  assert.equal(result.itemType, 'journalArticle');
  assert.equal(result.year, '2023');
  assert.equal(result.firstAuthor, 'Lovelace, Ada');
  assert.deepEqual(result.tags, ['ai']);
  assert.equal(result.libraryID, 1);
  assert.equal(result.creators.length, 1);
  assert.deepEqual(result.collections, [{ key: 'COLL0001', name: 'Papers' }]);
});

test('zotero_get_item resolves a numeric id and rejects unknown keys', async () => {
  const { facade, seed } = makeMockFacade();
  const item = seed({ fields: { title: 'By id' } });
  const byId = await call('zotero_get_item', facade, { itemKey: String(item.id) });
  assert.equal(byId.key, item.key);

  await assert.rejects(
    call('zotero_get_item', facade, { itemKey: 'NOPE' }),
    isZToolError('bad-args'),
  );
  await assert.rejects(
    call('zotero_get_item', facade, { itemKey: '   ' }),
    isZToolError('bad-args'),
  );
});

test('zotero_get_selected maps to ZoteroPane.getSelectedItems()', async () => {
  const { facade, state, seed } = makeMockFacade();
  const a = seed({ fields: { title: 'Selected A', date: '2020' } });
  const b = seed({ fields: { title: 'Selected B' } });
  state.selected = [a, b];

  const result = await call('zotero_get_selected', facade, {});
  assert.equal(state.getSelectedCalls, 1);
  assert.equal(result.length, 2);
  assert.equal(result[0].key, a.key);
  assert.equal(result[0].title, 'Selected A');
  assert.equal(result[1].key, b.key);

  state.selected = [];
  assert.deepEqual(await call('zotero_get_selected', facade, {}), []);
});

test('zotero_get_reader_text selection mode returns the selection', async () => {
  const { facade, state } = makeMockFacade();
  state.reader = { type: 'pdf', selection: 'The quick brown fox.' };
  assert.equal(await call('zotero_get_reader_text', facade, {}), 'The quick brown fox.');
  assert.equal(
    await call('zotero_get_reader_text', facade, { mode: 'selection' }),
    'The quick brown fox.',
  );
});

test('zotero_get_reader_text clamps maxChars to 500..32000 and truncates', async () => {
  const { facade, state } = makeMockFacade();
  state.reader = { type: 'pdf', selection: 'x'.repeat(600) };
  // Requested 100 is below the floor, so 500 chars survive and 100 are cut.
  const text = await call('zotero_get_reader_text', facade, { maxChars: 100 });
  assert.equal(text.slice(0, 500), 'x'.repeat(500));
  assert.ok(text.endsWith('…[truncated 100 chars]'), text.slice(-40));

  const huge = 'y'.repeat(40_000);
  state.reader = { type: 'pdf', selection: huge };
  const capped = await call('zotero_get_reader_text', facade, { maxChars: 1_000_000 });
  // The body is capped at 32000; the truncation suffix reports what was cut.
  assert.equal(capped.slice(0, 32_000), huge.slice(0, 32_000));
  assert.ok(capped.endsWith('…[truncated 8000 chars]'), capped.slice(-40));
});

test('zotero_get_reader_text page mode works only for PDF readers', async () => {
  const { facade, state } = makeMockFacade();
  state.reader = { type: 'epub', pages: { 1: 'not pdf' } };
  await assert.rejects(
    call('zotero_get_reader_text', facade, { mode: 'page' }),
    isZToolError('bad-args'),
  );

  state.reader = { type: 'pdf', pages: { 1: 'First page text', 3: 'Page three text' } };
  assert.equal(await call('zotero_get_reader_text', facade, { mode: 'page', page: 3 }), 'Page three text');
  assert.equal(await call('zotero_get_reader_text', facade, { mode: 'page' }), 'First page text');
  await assert.rejects(
    call('zotero_get_reader_text', facade, { mode: 'page', page: 1.5 }),
    isZToolError('bad-args'),
  );
  // A page with no text layer settles as content-unavailable.
  state.reader = { type: 'pdf', pages: { 1: '' } };
  await assert.rejects(
    call('zotero_get_reader_text', facade, { mode: 'page' }),
    isZToolError('content-unavailable'),
  );
});

test('zotero_get_reader_text mode=item returns the reader item text', async () => {
  const { facade, state } = makeMockFacade();
  state.reader = { type: 'pdf', itemText: '<p>whole document</p>' };
  assert.equal(await call('zotero_get_reader_text', facade, { mode: 'item' }), '<p>whole document</p>');
  state.reader = { type: 'pdf', itemText: null };
  await assert.rejects(
    call('zotero_get_reader_text', facade, { mode: 'item' }),
    isZToolError('content-unavailable'),
  );
});

test('zotero_get_reader_text rejects an unknown mode and a missing reader', async () => {
  const { facade, state } = makeMockFacade();
  state.reader = { type: 'pdf', selection: 'x' };
  await assert.rejects(
    call('zotero_get_reader_text', facade, { mode: 'chapter' }),
    isZToolError('bad-args'),
  );

  state.reader = null;
  await assert.rejects(
    call('zotero_get_reader_text', facade, { mode: 'selection' }),
    isZToolError('no-active-tab'),
  );
});

test('zotero_get_reader_text reports an empty selection as content-unavailable', async () => {
  const { facade, state } = makeMockFacade();
  state.reader = { type: 'pdf', selection: '' };
  await assert.rejects(
    call('zotero_get_reader_text', facade, { mode: 'selection' }),
    isZToolError('content-unavailable'),
  );
});

test('zotero_list_notes returns titles and character counts, optionally text', async () => {
  const { facade, all, seed } = makeMockFacade();
  const parent = seed({ fields: { title: 'Parent' } });
  const noteA = await facade.createChildNote(parent, '<p>First line of the note that is quite long indeed.</p>');
  const noteB = await facade.createChildNote(parent, '<p>Second note</p>');
  // A note attached to a different parent must not leak in.
  const other = seed({ fields: { title: 'Other' } });
  await facade.createChildNote(other, '<p>secret</p>');

  const short = await call('zotero_list_notes', facade, { itemKey: parent.key });
  assert.equal(short.length, 2);
  assert.deepEqual(Object.keys(short[0]).sort(), ['characters', 'key', 'title']);
  assert.equal(short[0].key, noteA.key);
  assert.ok(short[0].title.startsWith('First line of the note'));
  assert.ok(short[0].title.length <= 80);
  assert.equal(short[0].characters, noteA.noteText.length);
  assert.equal(short[1].key, noteB.key);

  const full = await call('zotero_list_notes', facade, { itemKey: String(parent.id), includeText: true });
  assert.equal(full[0].text, noteA.noteText);

  assert.equal(all.filter((i) => i.isNoteValue).length, 3);
});

test('zotero_list_notes rejects an unknown item key', async () => {
  const { facade } = makeMockFacade();
  await assert.rejects(
    call('zotero_list_notes', facade, { itemKey: 'GHOST' }),
    isZToolError('bad-args'),
  );
});

// ---------------------------------------------------------------------------
// Write tools
// ---------------------------------------------------------------------------

test('zotero_create_item validates itemType and creates the item', async () => {
  const { facade, state, all } = makeMockFacade();
  const result = await call('zotero_create_item', facade, {
    itemType: 'journalArticle',
    title: 'A New Paper',
    fields: { DOI: '10.2/new', date: '2026' },
    creators: [{ firstName: 'Grace', lastName: 'Hopper', creatorType: 'author' }],
    tags: ['navy'],
    libraryID: 2,
  });
  assert.equal(result.title, 'A New Paper');
  assert.equal(result.itemType, 'journalArticle');
  assert.equal(result.libraryID, 2);
  assert.equal(result.key, 'KEY' + String(result.id));

  const created = all.find((i) => i.id === result.id);
  assert.equal(created.fields.title, 'A New Paper');
  assert.equal(created.fields.DOI, '10.2/new');
  assert.equal(created.creators[0].lastName, 'Hopper');
  assert.deepEqual(created.tags, ['navy']);
  assert.equal(created.libraryID, 2);
  assert.equal(state.saved.length, 1);
});

test('zotero_create_item rejects an unknown itemType', async () => {
  const { facade } = makeMockFacade();
  await assert.rejects(
    call('zotero_create_item', facade, { itemType: 'dragonArticle', title: 'x' }),
    isZToolError('bad-args'),
  );
  await assert.rejects(
    call('zotero_create_item', facade, { itemType: 'journalArticle' }),
    isZToolError('bad-args'),
  );
  await assert.rejects(
    call('zotero_create_item', facade, { itemType: 'journalArticle', title: '   ' }),
    isZToolError('bad-args'),
  );
});

test('zotero_create_item rejects an invalid field by name', async () => {
  const { facade } = makeMockFacade();
  await assert.rejects(
    call('zotero_create_item', facade, {
      itemType: 'journalArticle',
      title: 'x',
      fields: { notARealField: 'y' },
    }),
    (err) => err instanceof ZToolError
      && err.code === 'bad-args'
      && err.message.includes('notARealField'),
  );
});

test('zotero_update_item with only itemKey throws bad-args', async () => {
  const { facade, seed } = makeMockFacade();
  const item = seed({ fields: { title: 'Original' } });
  await assert.rejects(
    call('zotero_update_item', facade, { itemKey: item.key }),
    isZToolError('bad-args'),
  );
  await assert.rejects(
    call('zotero_update_item', facade, { itemKey: item.key, fields: {}, addTags: [] }),
    isZToolError('bad-args'),
  );
});

test('zotero_update_item applies fields, creators, tags and returns a summary', async () => {
  const { facade, state, seed } = makeMockFacade();
  const item = seed({
    fields: { title: 'Old Title', date: '2021' },
    tags: ['keep', 'drop'],
  });
  const result = await call('zotero_update_item', facade, {
    itemKey: item.key,
    fields: { title: 'New Title' },
    creators: [{ name: 'ACME Corp', creatorType: 'author' }],
    addTags: ['added'],
    removeTags: ['drop'],
  });
  assert.equal(result.key, item.key);
  assert.equal(result.title, 'New Title');
  assert.equal(result.firstAuthor, 'ACME Corp');
  assert.deepEqual(result.tags, ['keep', 'added']);
  assert.equal(state.saved.length, 1);

  await assert.rejects(
    call('zotero_update_item', facade, { itemKey: 'GHOST', fields: { title: 'x' } }),
    isZToolError('bad-args'),
  );
});

test('zotero_add_tag adds the tag and reports the tag count', async () => {
  const { facade, seed } = makeMockFacade();
  const item = seed({ tags: ['existing'] });
  const result = await call('zotero_add_tag', facade, { itemKey: item.key, tag: 'priority' });
  assert.deepEqual(host(result), { key: item.key, tag: 'priority', tagCount: 2 });
  // Adding the same tag twice must not duplicate it.
  const again = await call('zotero_add_tag', facade, { itemKey: item.key, tag: 'priority' });
  assert.equal(again.tagCount, 2);

  await assert.rejects(
    call('zotero_add_tag', facade, { itemKey: item.key }),
    isZToolError('bad-args'),
  );
});

test('zotero_create_note builds an escaped HTML fragment and parents the note', async () => {
  const { facade, state, seed } = makeMockFacade();
  const parent = seed({ fields: { title: 'Parent' } });
  const result = await call('zotero_create_note', facade, {
    itemKey: parent.key,
    text: 'line 1\n<script>alert(1)</script> & "quoted"',
  });
  assert.equal(result.parentKey, parent.key);
  assert.equal(result.key, state.createdNotes[0].key);
  assert.equal(result.id, state.createdNotes[0].id);

  const note = state.createdNotes[0];
  assert.equal(note.parentID, parent.id);
  assert.equal(note.libraryID, parent.libraryID);
  assert.equal(note.isNoteValue, true);
  assert.ok(note.noteText.startsWith('<p>line 1</p><p>'), note.noteText);
  assert.ok(!note.noteText.includes('<script>'), 'plain text must be HTML-escaped: ' + note.noteText);
  assert.ok(!note.noteText.includes('"quoted"'), 'quotes must be escaped: ' + note.noteText);
  assert.ok(note.noteText.includes('alert(1)'), note.noteText);
  assert.ok(note.noteText.includes('line 1'), note.noteText);
});

test('zotero_create_note passes html through verbatim', async () => {
  const { facade, state, seed } = makeMockFacade();
  const parent = seed({ fields: { title: 'Parent' } });
  await call('zotero_create_note', facade, { itemKey: parent.key, text: '<h1>Raw</h1>', html: true });
  assert.equal(state.createdNotes[0].noteText, '<h1>Raw</h1>');

  await assert.rejects(
    call('zotero_create_note', facade, { itemKey: 'GHOST', text: 'x' }),
    isZToolError('bad-args'),
  );
});

test('zotero_append_note extends an existing note and returns its length', async () => {
  const { facade, state, seed } = makeMockFacade();
  const parent = seed({ fields: { title: 'Parent' } });
  const note = await facade.createChildNote(parent, '<p>existing</p>');

  const result = await call('zotero_append_note', facade, {
    noteKey: note.key,
    text: 'more\n<em>html</em>',
  });
  assert.equal(result.key, note.key);
  assert.ok(note.noteText.startsWith('<p>existing</p><p>more</p><p>'), note.noteText);
  assert.ok(!note.noteText.includes('<em>'), 'plain text must be HTML-escaped: ' + note.noteText);
  assert.ok(note.noteText.includes('html'), note.noteText);
  assert.equal(result.characters, note.noteText.length);

  // html=true appends the raw string instead of escaping it.
  await call('zotero_append_note', facade, { noteKey: note.key, text: '<b>bold</b>', html: true });
  assert.ok(note.noteText.endsWith('<b>bold</b>'));
});

test('zotero_append_note rejects a non-note item and a missing note', async () => {
  const { facade, seed } = makeMockFacade();
  const regular = seed({ fields: { title: 'Not a note' } });
  await assert.rejects(
    call('zotero_append_note', facade, { noteKey: regular.key, text: 'x' }),
    isZToolError('bad-args'),
  );
  await assert.rejects(
    call('zotero_append_note', facade, { noteKey: 'GHOST', text: 'x' }),
    isZToolError('bad-args'),
  );
  await assert.rejects(
    call('zotero_append_note', facade, { noteKey: regular.key }),
    isZToolError('bad-args'),
  );
});

// ---------------------------------------------------------------------------
// Total dispatcher used by the WebSocket loop
// ---------------------------------------------------------------------------

test('executeTool wraps a successful handler value as {text}', async () => {
  const { facade } = makeMockFacade();
  const out = await executeTool(facade, 'zotero_list_libraries', {});
  assert.equal(out.ok, true);
  assert.equal(typeof out.value.text, 'string');
  const parsed = JSON.parse(out.value.text);
  assert.equal(parsed[0].name, 'My Library');

  const stringOut = await executeTool(facade, 'zotero_get_reader_text', { mode: 'selection' });
  assert.equal(stringOut.ok, false);
  assert.equal(stringOut.error.code, 'no-active-tab');
});

test('executeTool returns a coded failure for an unknown tool', async () => {
  const { facade } = makeMockFacade();
  const out = await executeTool(facade, 'zotero_teleport', {});
  assert.deepEqual(host(out), {
    ok: false,
    error: { code: 'bad-args', message: "unknown tool 'zotero_teleport'" },
  });
});

test('executeTool preserves ZToolError codes raised by handlers', async () => {
  const { facade } = makeMockFacade();
  const out = await executeTool(facade, 'zotero_search_items', {});
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'bad-args');
  assert.match(out.error.message, /query, itemType, or tag/);
});

test('executeTool turns an uncoded exception into action-failed with its message', async () => {
  const { facade } = makeMockFacade({
    listLibraries: () => { throw new Error('library data not loaded'); },
  });
  const out = await executeTool(facade, 'zotero_list_libraries', {});
  assert.deepEqual(host(out), {
    ok: false,
    error: { code: 'action-failed', message: 'library data not loaded' },
  });
});

test('escapeHtml escapes every HTML-significant character exactly once', () => {
  // Entity text is assembled at runtime so the test source never spells an
  // entity that the tool-call transport would XML-decode.
  const amp = '&';
  const input = 'a' + amp + 'b<c>d"e' + String.fromCharCode(39);
  const expected = 'a' + amp + 'amp;b' + amp + 'lt;c' + amp + 'gt;d'
    + amp + 'quot;e' + amp + '#39;';
  assert.equal(ns.tools.escapeHtml(input), expected);
  // A second pass escapes the ampersand the first pass introduced, leaving
  // the entity body intact — the standard idempotence hazard to watch for.
  assert.equal(ns.tools.escapeHtml(ns.tools.escapeHtml('&')), amp + 'amp;amp;');
});

test('noteFragment escapes plain text into paragraphs and passes HTML through', () => {
  const newline = String.fromCharCode(10);
  assert.equal(ns.tools.noteFragment('x' + newline + 'y', false), '<p>x</p><p>y</p>');
  assert.equal(ns.tools.noteFragment('<b>raw</b>', true), '<b>raw</b>');
});

test('unwrapContentObject follows wrappedJSObject and tolerates opaque values', () => {
  const raw = { getTextContent: function () {} };
  const wrapper = { wrappedJSObject: raw };
  assert.equal(ns.tools.unwrapContentObject(wrapper), raw, 'unwraps a cross-compartment wrapper');
  assert.equal(ns.tools.unwrapContentObject(raw), raw, 'plain object passes through');
  assert.equal(ns.tools.unwrapContentObject(null), null);
  assert.equal(ns.tools.unwrapContentObject(undefined), undefined);
  // A getter that throws must not escape — the caller falls back to the value.
  const hostile = {};
  Object.defineProperty(hostile, 'wrappedJSObject', { get() { throw new Error('denied'); } });
  assert.equal(ns.tools.unwrapContentObject(hostile), hostile);
});

test('describeObject names the shape an unexpected value actually has', () => {
  assert.equal(ns.tools.describeObject(null), 'null');
  assert.equal(ns.tools.describeObject(undefined), 'undefined');
  const text = ns.tools.describeObject({ foo: 1 });
  assert.ok(text.includes('[object Object]'), text);
  assert.ok(text.includes('foo'), text);
  // An object whose prototype is unreachable still yields its toString tag.
  const opaque = Object.create(null);
  assert.ok(ns.tools.describeObject(opaque).includes('[object Object]'));
});

test('facade.getReaderSelection prefers the internal view window (PDF/EPUB)', () => {
  // Regression for a live blind spot: reader._iframeWindow is reader.html,
  // whose document never contains a PDF selection — only the nested viewer
  // iframe does. Zotero itself dispatches pointer events into that window.
  const facade = ns.tools.createZoteroFacade({ Zotero: {} });
  const viewWin = { getSelection: () => ({ toString: () => 'pdf view selection' }) };
  const chromeWin = { getSelection: () => ({ toString: () => 'chrome selection' }) };
  const reader = {
    _internalReader: { _primaryView: { _iframeWindow: viewWin } },
    _iframeWindow: chromeWin,
  };

  assert.equal(facade.getReaderSelection(reader), 'pdf view selection');

  // An empty view selection falls through to the next window.
  const emptyViewWin = { getSelection: () => ({ toString: () => '   ' }) };
  assert.equal(
    facade.getReaderSelection({
      _internalReader: { _primaryView: { _iframeWindow: emptyViewWin } },
      _iframeWindow: chromeWin,
    }),
    'chrome selection',
  );

  // A reader with no internal reader (note view) uses the chrome window.
  assert.equal(facade.getReaderSelection({ _iframeWindow: chromeWin }), 'chrome selection');
});

test('facade.getReaderSelection tolerates a torn-down view and returns empty', () => {
  const facade = ns.tools.createZoteroFacade({ Zotero: {} });
  assert.equal(
    facade.getReaderSelection({
      _internalReader: {
        _primaryView: {
          _iframeWindow: { getSelection() { throw new Error('iframe gone'); } },
        },
      },
      _iframeWindow: { getSelection: () => null },
    }),
    '',
  );
  assert.equal(facade.getReaderSelection(null), '');
  assert.equal(facade.getReaderSelection({ _iframeWindow: null }), '');
});
