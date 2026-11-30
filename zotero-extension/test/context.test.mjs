/**
 * Task P9 — Zotero context capture (`src/context.js`).
 *
 * Loads protocol → tools → context into ONE vm sandbox, exactly the order
 * `bootstrap.js` uses, so the tests exercise the real namespace wiring:
 * `DSHZotero.context` really does read `DSHZotero.tools.createZoteroFacade`
 * and `DSHZotero.tools.extractReaderText`.
 *
 * Two test styles, as the task requires:
 *  - Real-extractor tests build a fake Zotero reader and let the REAL
 *    `extractReaderText` run against it through the REAL facade — this is
 *    what proves the DRY wiring, not a stub of it.
 *  - Orchestration tests wrap `DSHZotero.tools.extractReaderText` /
 *    `DSHZotero.context.formatItemSummary` with spies/stubs to prove the
 *    collector's per-stage isolation.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createScriptContext, runScriptInContext } from './load-script.mjs';

// One sandbox, three classic scripts, bootstrap dependency order.
const ctx = createScriptContext();
runScriptInContext(ctx, 'protocol.js');
runScriptInContext(ctx, 'tools.js');
runScriptInContext(ctx, 'context.js');
const ns = ctx.DSHZotero;

const {
  createContextCollector,
  formatItemSummary,
  DEFAULT_MAX_CHARS,
} = ns.context;
const { createZoteroFacade, extractReaderText, executeTool } = ns.tools;

/** English field labels, mirroring what bootstrap would pass in. */
const LABELS = {
  title: 'Title',
  itemType: 'Type',
  year: 'Year',
  author: 'Author',
  collections: 'Collections',
  abstract: 'Abstract',
};

/**
 * Clone a vm-realm value into host-realm objects. Objects created by the
 * loaded classic script carry the vm's intrinsics, so Node's `deepStrictEqual`
 * (which compares prototypes) rejects them even when the structure is
 * identical. JSON cloning normalises the realm.
 */
function host(value) {
  return JSON.parse(JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

let itemSeed = 1000;

/**
 * A Zotero-like item: field/creator/note getters that behave like the real
 * ones (unknown fields throw), plus plain data the facade can read.
 */
function makeItem(partial = {}) {
  const item = {
    id: itemSeed++,
    key: 'K' + String(itemSeed),
    libraryID: 1,
    itemTypeID: 1,
    itemType: 'journalArticle',
    parentID: null,
    parentKey: null,
    parentItem: null,
    fields: {
      title: 'A Default Title',
      date: '2023-05-01',
      abstractNote: 'A default abstract.',
    },
    creators: [{ firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }],
    tags: [],
    noteText: '',
    notes: [],
    isNoteValue: false,
    getField(name) {
      if (!Object.prototype.hasOwnProperty.call(this.fields, name)) {
        throw new Error("invalid field '" + name + "'");
      }
      return this.fields[name];
    },
    getCreators() { return this.creators.slice(); },
    getTags() { return this.tags.map((tag) => ({ tag })); },
    isNote() { return this.isNoteValue; },
    getNote() { return this.noteText; },
    getNotes() { return this.notes.slice(); },
    ...partial,
  };
  return item;
}

/**
 * A Zotero-reader-shaped object exposing exactly the surfaces tools.js's
 * facade reads: selection iframe, PDF.js viewer, item id.
 */
function makeReader({
  type = 'pdf',
  selection = '',
  title,
  itemID = null,
  currentPage = 1,
  pageText = (number) => 'Page ' + number + ' text.',
  exposeCurrentPage = true,
} = {}) {
  const reader = {
    _type: type,
    itemID,
    _iframeWindow: {
      getSelection: () => ({ toString: () => selection }),
    },
  };
  if (title !== undefined) reader._title = title;
  if (type === 'pdf') {
    reader._internalReader = {
      _primaryView: {
        _iframeWindow: {
          PDFViewerApplication: {
            pdfViewer: {
              ...(exposeCurrentPage ? { currentPageNumber: currentPage } : {}),
              firstPagePromise: Promise.resolve(),
              pdfDocument: {
                getPage: async (number) => ({
                  getTextContent: async () => ({ items: [{ str: pageText(number) }] }),
                }),
              },
            },
          },
        },
      },
    };
  }
  return reader;
}

/**
 * Build a collector over fakes. Returns the collector plus the spy
 * bookkeeping the tests assert on (`selectedCalls`, `logs`).
 */
function buildCollector({
  items = [],
  selected = [],
  readers = {},
  selectedTab = 'library',
  collectionsById = {},
  strings = LABELS,
  paneThrows = false,
  log,
  now,
} = {}) {
  const logs = [];
  const selectedCalls = { count: 0 };
  const itemById = new Map(items.map((item) => [item.id, item]));
  const itemByKey = new Map(items.filter((item) => item.key).map((item) => [item.key, item]));

  const Zotero = {
    Items: {
      get(id) {
        if (Array.isArray(id)) return id.map((entry) => itemById.get(entry)).filter(Boolean);
        return itemById.get(id) || null;
      },
      getByLibraryAndKey(_libraryID, key) {
        return itemByKey.get(key) || null;
      },
    },
    ItemTypes: {
      getName(id) {
        return { 1: 'journalArticle', 2: 'book', 5: 'note', 7: 'attachment', 9: 'annotation' }[id] || '';
      },
      getLocalizedString(id) {
        return { 1: 'Journal Article', 2: 'Book', 5: 'Note', 7: 'Attachment', 9: 'Annotation' }[id] || '';
      },
      getID(name) {
        return { journalArticle: 1, book: 2, note: 5, attachment: 7, annotation: 9 }[name] || false;
      },
    },
    Collections: {
      getCollectionsContainingItems(ids) {
        return ids.flatMap((id) => (collectionsById[id] || [])
          .map((entry) => (typeof entry === 'string' ? { name: entry } : entry)));
      },
    },
    Reader: {
      getByTabID(tabID) { return readers[tabID] || null; },
    },
    Libraries: {
      userLibraryID: 1,
      getAll: () => [{ libraryID: 1, name: 'My Library', type: 'user', editable: true, filesEditable: true }],
    },
    getString(key) { throw new Error('missing string: ' + key); },
    version: '10.0.8',
  };

  const ZoteroPane = {
    getSelectedItems() {
      selectedCalls.count += 1;
      if (paneThrows) throw new Error('pane exploded');
      return selected.slice();
    },
  };
  const Zotero_Tabs = { selectedID: selectedTab };

  const collector = createContextCollector({
    Zotero,
    ZoteroPane,
    Zotero_Tabs,
    getMainWindow: () => null,
    strings,
    log: log || ((message) => { logs.push(String(message)); }),
    now: now || (() => 1000),
  });

  return { collector, logs, selectedCalls, Zotero, ZoteroPane, Zotero_Tabs };
}

// ---------------------------------------------------------------------------
// Stage 1 — reader capture (real extractor against a fake reader)
// ---------------------------------------------------------------------------

test('capture returns null when no reader is open and nothing is selected', async () => {
  const { collector } = buildCollector();
  assert.equal(await collector.capture(), null);
});

test('capture with no reader and a selected item returns a labelled selection summary', async () => {
  const item = makeItem({
    fields: { title: 'Selected Paper', date: '2021-04', abstractNote: 'The abstract body.' },
    creators: [{ firstName: 'Grace', lastName: 'Hopper', creatorType: 'author' }],
  });
  const { collector } = buildCollector({ selected: [item] });

  const result = await collector.capture();
  assert.ok(result, 'expected a selection context');
  assert.deepEqual(Object.keys(result).sort(), ['kind', 'text', 'title']);
  assert.equal(result.kind, 'selection');
  assert.equal(result.title, 'Selected Paper');
  assert.match(result.text, /^Title: Selected Paper$/m);
  assert.match(result.text, /^Type: Journal Article$/m);
  assert.match(result.text, /Year: 2021/);
  assert.match(result.text, /Author: Hopper, Grace/);
  assert.match(result.text, /Abstract: The abstract body\./);
  assert.ok(result.text.length <= DEFAULT_MAX_CHARS, `budget: ${result.text.length}`);
});

test('capture prefers a non-empty reader selection and never consults selected items', async () => {
  const doc = makeItem({ fields: { title: 'Reader Paper' } });
  const reader = makeReader({ selection: 'Selected passage.', itemID: doc.id, title: 'Tab Label' });
  const distractor = makeItem({ fields: { title: 'Should Not Appear' } });

  const { collector, selectedCalls } = buildCollector({
    items: [doc, distractor],
    selected: [distractor],
    readers: { 'tab-r': reader },
    selectedTab: 'tab-r',
  });

  const result = await collector.capture();
  assert.equal(result.kind, 'reader');
  assert.equal(result.title, 'Reader Paper');
  assert.equal(result.text, 'Selected passage.');
  assert.equal(
    selectedCalls.count,
    0,
    'getSelectedItems must not be consulted when reader text exists',
  );
});

test('capture falls back to item text when the reader selection is empty', async () => {
  const note = makeItem({
    itemTypeID: 5,
    itemType: 'note',
    isNoteValue: true,
    fields: {},
    noteText: '<p>Whole note document.</p>',
    creators: [],
  });
  const reader = makeReader({ selection: '', itemID: note.id, title: 'Note Doc Title' });
  const { collector } = buildCollector({
    items: [note],
    readers: { 'tab-r': reader },
    selectedTab: 'tab-r',
    selected: [makeItem({ fields: { title: 'Distractor' } })],
  });

  const result = await collector.capture();
  assert.equal(result.kind, 'reader');
  assert.equal(result.title, 'Note Doc Title');
  assert.equal(result.text, '<p>Whole note document.</p>');
});

test('auto falls back to the current PDF page when selection and item text are empty', async () => {
  const attachment = makeItem({
    itemTypeID: 7,
    itemType: 'attachment',
    fields: { title: 'paper.pdf' },
    notes: [],
    creators: [],
  });
  const reader = makeReader({
    selection: '',
    itemID: attachment.id,
    currentPage: 3,
    pageText: (number) => 'Current page ' + number + ' body.',
  });
  const { collector } = buildCollector({
    items: [attachment],
    readers: { 'tab-r': reader },
    selectedTab: 'tab-r',
  });

  const result = await collector.capture();
  assert.equal(result.kind, 'reader');
  assert.ok(result.text.includes('Current page 3'), result.text);
});

test('a reader whose item is an annotation child uses the parent item title', async () => {
  const parent = makeItem({ id: 501, key: 'PARENT1', fields: { title: 'Parent Paper Title' } });
  const annotation = makeItem({
    id: 502,
    key: 'ANNOT01',
    itemTypeID: 9,
    itemType: 'annotation',
    parentID: 501,
    parentKey: 'PARENT1',
    fields: { annotationText: 'highlighted bit' },
    creators: [],
  });
  const reader = makeReader({ selection: 'highlighted bit', itemID: annotation.id });
  const { collector } = buildCollector({
    items: [parent, annotation],
    readers: { 'tab-r': reader },
    selectedTab: 'tab-r',
  });

  const result = await collector.capture();
  assert.equal(result.kind, 'reader');
  assert.equal(result.title, 'Parent Paper Title');
});

test("title falls back to '(untitled reader)' when the item and reader have no title", async () => {
  const bare = makeItem({ fields: {}, creators: [] });
  const reader = makeReader({ selection: 'Some text.', itemID: bare.id }); // no `_title`
  const { collector } = buildCollector({
    items: [bare],
    readers: { 'tab-r': reader },
    selectedTab: 'tab-r',
  });

  const result = await collector.capture();
  assert.equal(result.kind, 'reader');
  assert.equal(result.title, '(untitled reader)');
});

test('reader text carries the truncation marker when it exceeds maxChars', async () => {
  const doc = makeItem({ fields: { title: 'Long Doc' } });
  const reader = makeReader({ selection: 'z'.repeat(2000), itemID: doc.id });
  const { collector } = buildCollector({
    items: [doc],
    readers: { 'tab-r': reader },
    selectedTab: 'tab-r',
  });

  const result = await collector.capture({ maxChars: 600 });
  assert.equal(result.kind, 'reader');
  assert.ok(result.text.startsWith('z'.repeat(600)), result.text.slice(0, 20));
  assert.match(result.text, /…\[truncated \d+ chars\]/);
  // Legacy tool contract: the body is capped, then the suffix is appended.
  assert.ok(result.text.length > 600);
});

// ---------------------------------------------------------------------------
// Stage 2 — selected-item capture
// ---------------------------------------------------------------------------

test('multiple selected items are summarized by the FIRST item only', async () => {
  const first = makeItem({ fields: { title: 'First Selected', abstractNote: 'first abstract' } });
  const second = makeItem({ fields: { title: 'Second Selected', abstractNote: 'second abstract' } });
  const { collector } = buildCollector({ selected: [first, second] });

  const result = await collector.capture();
  assert.equal(result.kind, 'selection');
  assert.ok(result.text.includes('First Selected'));
  assert.ok(!result.text.includes('Second Selected'), result.text);
  assert.ok(!result.text.includes('second abstract'), result.text);
});

test('the collector includes collection names when it can resolve them', async () => {
  const item = makeItem({ fields: { title: 'Collected' } });
  const { collector } = buildCollector({
    selected: [item],
    collectionsById: { [item.id]: [{ name: 'Papers' }, { name: 'ML' }] },
  });

  const result = await collector.capture();
  assert.match(result.text, /Collections: Papers, ML/);
});

test('maxChars defaults to 8000: a longer abstract is truncated at the default budget', async () => {
  const item = makeItem({ fields: { title: 'Long Paper', abstractNote: 'A'.repeat(9000) } });
  const { collector } = buildCollector({ selected: [item] });

  const result = await collector.capture();
  assert.equal(DEFAULT_MAX_CHARS, 8000);
  assert.equal(result.kind, 'selection');
  assert.ok(result.text.length <= 8000, `default budget, got ${result.text.length}`);
  assert.match(result.text, /…\[truncated \d+ chars\]/);
});

test('an explicit maxChars budget is respected and marks the truncation', async () => {
  const item = makeItem({ fields: { title: 'Budgeted', abstractNote: 'B'.repeat(5000) } });
  const { collector } = buildCollector({ selected: [item] });

  const result = await collector.capture({ maxChars: 600 });
  assert.equal(result.kind, 'selection');
  assert.ok(result.text.length <= 600, `explicit budget 600, got ${result.text.length}`);
  assert.ok(result.text.startsWith('Title: Budgeted'), result.text.slice(0, 40));
  assert.match(result.text, /…\[truncated \d+ chars\]/);
});

// ---------------------------------------------------------------------------
// formatItemSummary (testable pure-ish helper)
// ---------------------------------------------------------------------------

test('formatItemSummary labels fields and tolerates missing date, creators and abstract', () => {
  const item = makeItem({ fields: { title: 'Sparse Item' }, creators: [] });
  const summary = formatItemSummary(item, { maxChars: 2000 });

  assert.equal(summary.title, 'Sparse Item');
  assert.match(summary.text, /^Title: Sparse Item$/m);
  assert.match(summary.text, /^Type: Journal Article$/m);
  assert.ok(!/^Year:/m.test(summary.text), summary.text);
  assert.ok(!/^Author:/m.test(summary.text), summary.text);
  assert.ok(!/^Abstract:/m.test(summary.text), summary.text);
});

test('formatItemSummary survives getters that throw and falls back to (untitled)', () => {
  const hostile = makeItem({
    getField() { throw new Error('database is locked'); },
    getCreators() { throw new Error('database is locked'); },
    isNote() { return false; },
  });
  const summary = formatItemSummary(hostile, { maxChars: 2000 });

  assert.equal(summary.title, '(untitled)');
  assert.equal(typeof summary.text, 'string');
  assert.ok(summary.text.length > 0);
});

test('formatItemSummary honours string label overrides', () => {
  const item = makeItem({ fields: { title: 'T' } });
  const summary = formatItemSummary(item, {
    strings: { title: '标题', itemType: '类型' },
    maxChars: 2000,
  });
  assert.match(summary.text, /^标题: T$/m);
  assert.match(summary.text, /^类型: Journal Article$/m);
});

// ---------------------------------------------------------------------------
// Per-stage isolation and the never-reject contract
// ---------------------------------------------------------------------------

test('a reader extraction failure still falls through to the selected-item summary', async () => {
  const item = makeItem({ fields: { title: 'Fallback Paper', date: '2020' } });
  const { collector, logs } = buildCollector({ selected: [item] });

  const original = ns.tools.extractReaderText;
  ns.tools.extractReaderText = async () => { throw new Error('extractor exploded'); };
  try {
    const result = await collector.capture();
    assert.equal(result.kind, 'selection');
    assert.equal(result.title, 'Fallback Paper');
    assert.ok(
      logs.some((line) => line.includes('reader: extractor exploded')),
      `expected a reader diagnostic, got:\n${logs.join('\n')}`,
    );
  } finally {
    ns.tools.extractReaderText = original;
  }
});

test('capture never rejects: a throwing pane and a throwing extractor resolve to null', async () => {
  const { collector, logs } = buildCollector({ paneThrows: true });

  const original = ns.tools.extractReaderText;
  ns.tools.extractReaderText = async () => { throw new Error('nope'); };
  try {
    let result;
    await assert.doesNotReject(async () => {
      result = await collector.capture();
    });
    assert.equal(result, null);
    assert.ok(
      logs.some((line) => line.startsWith('dsh-zotero context: reader:')),
      `expected a reader diagnostic, got:\n${logs.join('\n')}`,
    );
  } finally {
    ns.tools.extractReaderText = original;
  }
});

test('a selection-stage failure is caught and also settles as null', async () => {
  const item = makeItem({ fields: { title: 'Boom' } });
  const { collector, logs } = buildCollector({ selected: [item] });

  const original = ns.context.formatItemSummary;
  ns.context.formatItemSummary = () => { throw new Error('formatter exploded'); };
  try {
    let result;
    await assert.doesNotReject(async () => {
      result = await collector.capture();
    });
    assert.equal(result, null);
    assert.ok(
      logs.some((line) => line.includes('selection: formatter exploded')),
      `expected a selection diagnostic, got:\n${logs.join('\n')}`,
    );
  } finally {
    ns.context.formatItemSummary = original;
  }
});

test('auto yields nothing when the current PDF page is not derivable, then falls through', async () => {
  const attachment = makeItem({
    itemTypeID: 7,
    fields: { title: 'x.pdf' },
    notes: [],
    creators: [],
  });
  const reader = makeReader({
    selection: '',
    itemID: attachment.id,
    exposeCurrentPage: false,
  });
  const selected = makeItem({ fields: { title: 'Selected Instead' } });
  const { collector } = buildCollector({
    items: [attachment],
    readers: { 'tab-r': reader },
    selectedTab: 'tab-r',
    selected: [selected],
  });

  const result = await collector.capture();
  assert.equal(result.kind, 'selection');
  assert.equal(result.title, 'Selected Instead');
});

test('an epub reader with no text and no selection falls through to null', async () => {
  const epubItem = makeItem({ fields: { title: 'Epub Doc' }, notes: [], creators: [] });
  const reader = makeReader({ type: 'epub', selection: '', itemID: epubItem.id });
  const { collector } = buildCollector({
    items: [epubItem],
    readers: { 'tab-r': reader },
    selectedTab: 'tab-r',
  });

  assert.equal(await collector.capture(), null);
});

// ---------------------------------------------------------------------------
// Shared implementation and payload contract
// ---------------------------------------------------------------------------

test('DSHZotero.tools.extractReaderText is the shared implementation capture uses', async () => {
  assert.equal(typeof ns.tools.extractReaderText, 'function');
  assert.equal(typeof extractReaderText, 'function');

  const doc = makeItem({ fields: { title: 'Shared Doc' } });
  const reader = makeReader({ selection: 'Shared text.', itemID: doc.id });
  const { collector } = buildCollector({
    items: [doc],
    readers: { 'tab-r': reader },
    selectedTab: 'tab-r',
  });

  const original = ns.tools.extractReaderText;
  const calls = [];
  ns.tools.extractReaderText = async (facade, options) => {
    calls.push({
      options: { ...options },
      facadeHasReader: typeof facade.getActiveReader === 'function',
    });
    return original(facade, options);
  };
  try {
    const result = await collector.capture({ maxChars: 1234 });
    assert.equal(result.kind, 'reader');
    assert.equal(result.text, 'Shared text.');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].options, { mode: 'auto', maxChars: 1234 });
    assert.equal(calls[0].facadeHasReader, true);
  } finally {
    ns.tools.extractReaderText = original;
  }
});

test('capture returns EXACTLY kind/title/text with a permitted kind', async () => {
  const item = makeItem({ fields: { title: 'Key Guard' } });
  const selectionCollector = buildCollector({ selected: [item] }).collector;
  const selection = await selectionCollector.capture();
  assert.deepEqual(Object.keys(selection).sort(), ['kind', 'text', 'title']);
  assert.ok(['reader', 'selection'].includes(selection.kind));

  const doc = makeItem({ fields: { title: 'Key Guard Reader' } });
  const reader = makeReader({ selection: 'reader text', itemID: doc.id });
  const readerCollector = buildCollector({
    items: [doc],
    readers: { 'tab-r': reader },
    selectedTab: 'tab-r',
  }).collector;
  const readerResult = await readerCollector.capture();
  assert.deepEqual(Object.keys(readerResult).sort(), ['kind', 'text', 'title']);
  assert.equal(readerResult.kind, 'reader');
});

test('the collector builds its facade through DSHZotero.tools.createZoteroFacade', () => {
  const original = ns.tools.createZoteroFacade;
  let calls = 0;
  ns.tools.createZoteroFacade = (deps) => {
    calls += 1;
    return original(deps);
  };
  try {
    const { collector } = buildCollector();
    assert.equal(calls, 1);
    assert.equal(typeof collector.facade.getActiveReader, 'function');
  } finally {
    ns.tools.createZoteroFacade = original;
  }
});

test('createContextCollector refuses to run without tools.js loaded first', () => {
  const saved = ns.tools;
  ns.tools = undefined;
  try {
    assert.throws(
      () => createContextCollector({ Zotero: {} }),
      /requires src\/tools\.js/,
    );
  } finally {
    ns.tools = saved;
  }
});

// ---------------------------------------------------------------------------
// Regression: the zotero_get_reader_text tool contract is unchanged
// ---------------------------------------------------------------------------

test('zotero_get_reader_text dispatch contract is unchanged after the DRY refactor', async () => {
  // Minimal facade in the spirit of tools.test.mjs (its builder is not
  // exported), driving the REAL handler → REAL extractReaderText path.
  let reader = null;
  const facade = {
    getActiveReader: async () => reader,
    getReaderType: (entry) => entry.type,
    getReaderSelection: (entry) => entry.selection || '',
    getReaderPageText: async (entry, page) => (entry.pages && entry.pages[page]) || '',
    getReaderItemText: async (entry) => entry.itemText ?? null,
  };

  reader = { type: 'pdf', selection: 'The quick brown fox.' };
  const ok = await executeTool(facade, 'zotero_get_reader_text', {});
  assert.equal(ok.ok, true);
  assert.deepEqual(host(ok), { ok: true, value: { text: 'The quick brown fox.' } });

  reader = null;
  const none = await executeTool(facade, 'zotero_get_reader_text', { mode: 'selection' });
  assert.equal(none.ok, false);
  assert.equal(none.error.code, 'no-active-tab');

  reader = { type: 'pdf', selection: '' };
  const empty = await executeTool(facade, 'zotero_get_reader_text', { mode: 'selection' });
  assert.equal(empty.ok, false);
  assert.equal(empty.error.code, 'content-unavailable');

  reader = { type: 'epub', selection: 'x' };
  const badPage = await executeTool(facade, 'zotero_get_reader_text', { mode: 'page' });
  assert.equal(badPage.ok, false);
  assert.equal(badPage.error.code, 'bad-args');

  reader = { type: 'pdf', selection: 'y'.repeat(600) };
  const truncated = await executeTool(facade, 'zotero_get_reader_text', { maxChars: 100 });
  assert.equal(truncated.ok, true);
  assert.ok(truncated.value.text.startsWith('y'.repeat(500)));
  assert.ok(truncated.value.text.endsWith('…[truncated 100 chars]'));
});
