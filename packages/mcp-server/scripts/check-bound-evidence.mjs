/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

/**
 * `memlab_bound_evidence` (bound-evidence.ts, tools/bound-evidence.ts) and
 * the numeric values it reads (numeric-values.ts, `helpers.value`).
 *
 *   npm run build-pkg && node scripts/check-bound-evidence.mjs
 *
 * Runs against the BUILT dist/, on two real heap snapshots of this process:
 * one with numeric values (`exposeNumericValues: true`) and one without. The
 * heap holds a Map under a `limit` cap, an LRU (a Map plus a linked list), a
 * Map each entry of which a `setTimeout` deletes, a Map nothing bounds, and a
 * Map a top-level interval only reads.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'bound-evidence.js'))) {
  console.error(
    'check-bound-evidence: dist/bound-evidence.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {boundEvidence, capLine, capUnit, isCapName} =
  await load('bound-evidence.js');
const {numberValue, numbersCaptured, propertyNumber} =
  await load('numeric-values.js');
const {registerBoundEvidence} = await load('tools/bound-evidence.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bound-evidence-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class CappedStoreFixture {
  constructor() {
    this.limit = 500;
    this.entries = new Map();
  }
  put(k, v) {
    if (this.entries.size >= this.limit) {
      this.entries.delete(this.entries.keys().next().value);
    }
    this.entries.set(k, v);
  }
}
class LruCacheFixture {
  constructor() {
    this.map = new Map();
    this.head = {key: null, next: null};
    this.tail = this.head;
  }
}
const capped = new CappedStoreFixture();
const lru = new LruCacheFixture();
const sessionsFixture = new Map();
const unboundedFixture = new Map();
const polledFixture = new Map();
const timers = [];
function addSessionFixture(k) {
  sessionsFixture.set(k, {k});
  timers.push(
    setTimeout(function expireSessionFixture() {
      sessionsFixture.delete(k);
    }, 60_000),
  );
}
timers.push(
  setInterval(function pollFixture() {
    return polledFixture.size;
  }, 5_000),
);
for (let i = 0; i < 50; i++) {
  capped.put(`k${i}`, {i});
  lru.map.set(`k${i}`, {i});
  addSessionFixture(`s${i}`);
  unboundedFixture.set(`u${i}`, {i});
  polledFixture.set(`p${i}`, {i});
}
// Counters that only contain the letters of a cap word.
class EscapeCounterFixture {
  constructor() {
    this.escapeCount = 1000;
    this.captureId = 900;
    this.items = new Map();
  }
}
const escapes = new EscapeCounterFixture();
for (let i = 0; i < 50; i++) escapes.items.set(`e${i}`, {i});
// Each entry keeps a timer that already fired; its callback still closes
// over the key but never deletes the entry.
const firedFixture = new Map();
for (let i = 0; i < 20; i++) {
  const k = `f${i}`;
  firedFixture.set(k, {
    k,
    timer: setTimeout(function staleTimerFixture() {
      return k;
    }, 1),
  });
}
// A module-scope constant beside a module-scope Map it does not cap, and a
// cap in characters on the owner of a log array.
const RENDER_INFO_SIZE_LIMIT = 10_000;
const tracedScope = new Map();
for (let i = 0; i < 30; i++) tracedScope.set(`t${i}`, {i});
const MAX_SPAN_CACHE = 2_000;
const spanCache = new Map();
for (let i = 0; i < 30; i++) spanCache.set(`sp${i}`, {i});
class LogStoreFixture {
  constructor() {
    this.maxRetainedLogChars = 62_914_560;
    this.logs = new Map();
  }
}
const logStore = new LogStoreFixture();
for (let i = 0; i < 40; i++) logStore.logs.set(`l${i}`, {i});
// A per-item limit in bytes beside a growing Map, and a retention period and
// a character count beside a small one: none of them caps its Map.
class MessageQueueFixture {
  constructor() {
    this.maxMessageBytes = 1024;
    this.pending = new Map();
  }
}
const queue = new MessageQueueFixture();
for (let i = 0; i < 60; i++) queue.pending.set(`m${i}`, {i});
class RetentionFixture {
  constructor() {
    this.maxRetentionDays = 30;
    this.maxCharacterCount = 50;
    this.items = new Map();
  }
}
const retention = new RetentionFixture();
for (let i = 0; i < 10; i++) retention.items.set(`r${i}`, {i});
// Byte and character limits named for the collection, not for what it keeps:
// each may cap one entry, so none bounds its Map.
class QueryLogFixture {
  constructor() {
    this.maxQueryBytes = 4096;
    this.queries = new Map();
  }
}
const queryLog = new QueryLogFixture();
for (let i = 0; i < 30; i++) queryLog.queries.set(`q${i}`, {i});
class OutboxFixture {
  constructor() {
    this.maxMessageBytes = 1024;
    this.messageQueue = new Map();
  }
}
const outbox = new OutboxFixture();
for (let i = 0; i < 70; i++) outbox.messageQueue.set(`o${i}`, {i});
class LogTailFixture {
  constructor() {
    this.maxLogChars = 100_000;
    this.logs = new Map();
  }
}
const logTail = new LogTailFixture();
for (let i = 0; i < 25; i++) logTail.logs.set(`lt${i}`, {i});
// Limits on something else than the collection's size, beside it on its
// owner: none of them caps how many entries it holds.
class GalleryFixture {
  constructor() {
    this.items = new Map();
    this.maxWidth = 1920;
    this.maxRetries = 5;
    this.rateLimit = 1000;
  }
}
const gallery = new GalleryFixture();
for (let i = 0; i < 300; i++) gallery.items.set(`g${i}`, {i});
// A size cap named for its owner, and one named for the collection.
class ThumbCacheFixture {
  constructor() {
    this.store = new Map();
    this.maxCacheSize = 400;
    this.maxThumbWidth = 4096;
  }
}
const thumbCache = new ThumbCacheFixture();
for (let i = 0; i < 40; i++) thumbCache.store.set(`t${i}`, {i});
class SessionTableFixture {
  constructor() {
    this.sessions = new Map();
    this.maxSessions = 100;
  }
}
const sessionTable = new SessionTableFixture();
for (let i = 0; i < 40; i++) sessionTable.sessions.set(`s${i}`, {i});
// A limit on one item, named like the owner or the collection.
class ImageCacheFixture {
  constructor() {
    this.store = new Map();
    this.maxImageSize = 2048;
  }
}
const imageCache = new ImageCacheFixture();
for (let i = 0; i < 300; i++) imageCache.store.set(`i${i}`, {i});
class PhotoGalleryFixture {
  constructor() {
    this.photoCache = new Map();
    this.maxPhotoWidth = 1920;
  }
}
const photoGallery = new PhotoGalleryFixture();
for (let i = 0; i < 300; i++) photoGallery.photoCache.set(`p${i}`, {i});
class SessionPoolFixture {
  constructor() {
    this.sessionMap = new Map();
    this.maxSessionRetries = 500;
  }
}
const sessionPool = new SessionPoolFixture();
for (let i = 0; i < 300; i++) sessionPool.sessionMap.set(`r${i}`, {i});
// A count cap naming the collection in the singular, and a size cap on
// another container than the collection, named like the owner.
class PeerTableFixture {
  constructor() {
    this.sessions = new Map();
    this.maxSessionCount = 100;
  }
}
const peerTable = new PeerTableFixture();
for (let i = 0; i < 40; i++) peerTable.sessions.set(`s${i}`, {i});
class AlbumFixture {
  constructor() {
    this.images = new Map();
    this.maxImageSize = 2048;
  }
}
const album = new AlbumFixture();
for (let i = 0; i < 300; i++) album.images.set(`a${i}`, {i});
class UploadQueueFixture {
  constructor() {
    this.pending = new Map();
    this.retryQueue = [];
    this.maxRetryQueueSize = 500;
  }
}
const uploadQueue = new UploadQueueFixture();
for (let i = 0; i < 300; i++) uploadQueue.pending.set(`u${i}`, {i});
class PreviewCacheFixture {
  constructor() {
    this.store = new Map();
    this.thumbQueue = [];
    this.maxPreviewQueueSize = 500;
  }
}
const previewCache = new PreviewCacheFixture();
for (let i = 0; i < 300; i++) previewCache.store.set(`v${i}`, {i});
const scopeReader = () => [
  RENDER_INFO_SIZE_LIMIT,
  tracedScope,
  MAX_SPAN_CACHE,
  spanCache,
];
await new Promise(resolve => setTimeout(resolve, 50));
globalThis.__boundFixture = {
  scopeReader,
  logStore,
  queue,
  retention,
  queryLog,
  outbox,
  logTail,
  gallery,
  thumbCache,
  sessionTable,
  imageCache,
  photoGallery,
  sessionPool,
  peerTable,
  album,
  uploadQueue,
  previewCache,
  capped,
  lru,
  unboundedFixture,
  polledFixture,
  escapes,
  firedFixture,
};

const withNumbers = v8.writeHeapSnapshot(
  path.join(dir, 'numbers.heapsnapshot'),
  {
    exposeNumericValues: true,
  },
);
const without = v8.writeHeapSnapshot(path.join(dir, 'plain.heapsnapshot'));
for (const t of timers) clearTimeout(t);
delete globalThis.__boundFixture;

const parse = file =>
  core.utils.getSnapshotFromFile(file, {
    buildNodeIdIndex: true,
    verbose: false,
  });
const snapN = await parse(withNumbers);
const snapP = await parse(without);

/** The Map held under `prop` by an object of class `cls` (or a scope). */
function mapOf(snap, holder, prop) {
  let found = null;
  snap.nodes.forEach(n => {
    if (found != null) return false;
    if (
      n.name !== holder &&
      !(holder === 'scope' && n.name.startsWith('system / Context'))
    ) {
      return;
    }
    for (const e of n.references) {
      if (String(e.name_or_index) === prop && e.toNode.name === 'Map') {
        found = e.toNode;
        return false;
      }
    }
  });
  assert.ok(found != null, `${holder}.${prop}`);
  return found;
}

test('numeric values are read only from a capture that has them', () => {
  assert.equal(numbersCaptured(snapN), true);
  assert.equal(numbersCaptured(snapP), false);
  let owner = null;
  snapN.nodes.forEach(n => {
    if (n.name === 'CappedStoreFixture' && n.type === 'object') {
      owner = n;
      return false;
    }
  });
  assert.equal(propertyNumber(owner, 'limit'), 500);
  assert.equal(numberValue(null), null);
  // A browser's own `int` fields carry a value in every capture; only JS
  // numbers say whether numbers were captured.
  const int = {
    type: 'number',
    name: 'int',
    references: [
      {name_or_index: 'value', toNode: {type: 'string', name: '96'}},
    ],
  };
  const heapNumber = {type: 'number', name: 'heap number', references: []};
  const browser = {
    nodes: {
      forEach(cb) {
        for (const n of [int, heapNumber]) if (cb(n) === false) return;
      },
    },
  };
  assert.equal(numbersCaptured(browser), false);
  assert.equal(numberValue(int), 96);
});

test('a Map under a cap at or above its size is bounded-by-cap', () => {
  const b = boundEvidence(snapN, mapOf(snapN, 'CappedStoreFixture', 'entries'));
  assert.equal(b.verdict, 'bounded-by-cap', b.lines.join('\n'));
  assert.equal(b.entries, 50);
  assert.match(b.summary, /CappedStoreFixture\.limit` = 500/);
  assert.ok(b.lines.some(l => /≥ 50 entries now/.test(l)));
});

test('an unrelated constant of the enclosing scope is not a cap', () => {
  const b = boundEvidence(snapN, mapOf(snapN, 'scope', 'tracedScope'));
  assert.equal(b.verdict, 'no-bound-found', b.lines.join('\n'));
  assert.ok(!b.lines.some(l => /^cap: /.test(l)), b.lines.join('\n'));
  // Still listed as a number of the scope, for the reader.
  assert.ok(
    b.lines.some(l =>
      /numbers in the owning scope: .*RENDER_INFO_SIZE_LIMIT/.test(l),
    ),
    b.lines.join('\n'),
  );
  // A scope constant named for the collection caps it.
  const named = boundEvidence(snapN, mapOf(snapN, 'scope', 'spanCache'));
  assert.equal(named.verdict, 'bounded-by-cap', named.lines.join('\n'));
  assert.match(named.summary, /MAX_SPAN_CACHE` = 2,000/);
});

test('a cap in characters is not compared with the entry count', () => {
  const b = boundEvidence(snapN, mapOf(snapN, 'LogStoreFixture', 'logs'));
  assert.equal(b.verdict, 'bounded-by-cap', b.lines.join('\n'));
  assert.match(b.summary, /maxRetainedLogChars` = 62,914,560 characters$/);
  assert.ok(
    b.lines.some(l =>
      /62,914,560 characters \(not comparable with the 40 entries now\)/.test(
        l,
      ),
    ),
    b.lines.join('\n'),
  );
  assert.ok(!b.lines.some(l => /≥ 40 entries now/.test(l)));
});

test('a per-item limit in bytes is listed but does not bound the collection', () => {
  const b = boundEvidence(
    snapN,
    mapOf(snapN, 'MessageQueueFixture', 'pending'),
  );
  assert.equal(b.verdict, 'no-bound-found', b.lines.join('\n'));
  assert.ok(
    b.lines.some(l =>
      /maxMessageBytes` = 1,024 bytes \(not comparable with the 60 entries now\); not read as this collection's bound/.test(
        l,
      ),
    ),
    b.lines.join('\n'),
  );
});

test("a limit on its owner that is not the collection's size is not a cap", () => {
  const b = boundEvidence(snapN, mapOf(snapN, 'GalleryFixture', 'items'));
  assert.equal(b.verdict, 'no-bound-found', b.lines.join('\n'));
  assert.equal(b.entries, 300);
  assert.ok(
    !b.lines.some(l => /maxWidth|maxRetries|rateLimit/.test(l)),
    b.lines.join('\n'),
  );
  const owner = boundEvidence(
    snapN,
    mapOf(snapN, 'ThumbCacheFixture', 'store'),
  );
  assert.equal(owner.verdict, 'bounded-by-cap', owner.lines.join('\n'));
  assert.match(owner.summary, /maxCacheSize` = 400/);
  assert.ok(
    !owner.lines.some(l => /maxThumbWidth/.test(l)),
    owner.lines.join('\n'),
  );
  const named = boundEvidence(
    snapN,
    mapOf(snapN, 'SessionTableFixture', 'sessions'),
  );
  assert.equal(named.verdict, 'bounded-by-cap', named.lines.join('\n'));
  assert.match(named.summary, /maxSessions` = 100/);
  const singular = boundEvidence(
    snapN,
    mapOf(snapN, 'PeerTableFixture', 'sessions'),
  );
  assert.equal(singular.verdict, 'bounded-by-cap', singular.lines.join('\n'));
  assert.match(singular.summary, /maxSessionCount` = 100/);
});

test('a per-item limit named like the owner or the collection is not a cap', () => {
  for (const [holder, prop, name] of [
    ['ImageCacheFixture', 'store', 'maxImageSize'],
    ['PhotoGalleryFixture', 'photoCache', 'maxPhotoWidth'],
    ['SessionPoolFixture', 'sessionMap', 'maxSessionRetries'],
    ['AlbumFixture', 'images', 'maxImageSize'],
    ['UploadQueueFixture', 'pending', 'maxRetryQueueSize'],
    ['PreviewCacheFixture', 'store', 'maxPreviewQueueSize'],
  ]) {
    const b = boundEvidence(snapN, mapOf(snapN, holder, prop));
    const text = b.lines.join('\n');
    assert.equal(b.verdict, 'no-bound-found', `${holder}: ${text}`);
    assert.ok(!text.includes(name), `${holder}: ${text}`);
  }
});

test('a unit cap that names the collection but not what it keeps does not bound it', () => {
  for (const [holder, prop, line] of [
    [
      'QueryLogFixture',
      'queries',
      /maxQueryBytes` = 4,096 bytes \(not comparable with the 30 entries now\); names this collection, but a bytes cap may be per item, so it is not read as this collection's bound/,
    ],
    [
      'OutboxFixture',
      'messageQueue',
      /maxMessageBytes` = 1,024 bytes \(not comparable with the 70 entries now\); names this collection, but a bytes cap may be per item/,
    ],
    [
      'LogTailFixture',
      'logs',
      /maxLogChars` = 100,000 characters \(not comparable with the 25 entries now\); names this collection, but a characters cap may be per item/,
    ],
  ]) {
    const b = boundEvidence(snapN, mapOf(snapN, holder, prop));
    assert.equal(
      b.verdict,
      'no-bound-found',
      `${holder}\n${b.lines.join('\n')}`,
    );
    assert.ok(
      b.lines.some(l => line.test(l)),
      b.lines.join('\n'),
    );
  }
});

test('a retention period is not a cap, and a character count is not an entry count', () => {
  const b = boundEvidence(snapN, mapOf(snapN, 'RetentionFixture', 'items'));
  assert.equal(b.verdict, 'no-bound-found', b.lines.join('\n'));
  assert.ok(!b.lines.some(l => /maxRetentionDays/.test(l)), b.lines.join('\n'));
  assert.ok(
    b.lines.some(l =>
      /maxCharacterCount` = 50 characters \(not comparable/.test(l),
    ),
    b.lines.join('\n'),
  );
  assert.equal(capUnit('maxCharacterCount'), 'characters');
});

test('a unit cap line with no entry count names no count', () => {
  const cap = (name, governs) => ({
    field: {owner: {name: 'LogStoreFixture'}, name},
    value: 100,
    unit: 'characters',
    governs,
  });
  assert.equal(
    capLine(cap('maxRetainedLogChars', true), null, true),
    'cap: `LogStoreFixture.maxRetainedLogChars` = 100 characters',
  );
  assert.doesNotMatch(
    capLine(cap('maxRetainedLogChars', true), null, true),
    /0 entries/,
  );
  assert.equal(
    capLine({...cap('maxLogChars', false), names: true}, null, true),
    "cap: `LogStoreFixture.maxLogChars` = 100 characters; names this collection, but a characters cap may be per item, so it is not read as this collection's bound",
  );
  assert.equal(
    capLine({...cap('limit', true), unit: null}, null, true),
    'cap: `LogStoreFixture.limit` = 100',
  );
});

test('a Map plus a linked list is an LRU: bounded-by-cap', () => {
  const b = boundEvidence(snapN, mapOf(snapN, 'LruCacheFixture', 'map'));
  assert.equal(b.verdict, 'bounded-by-cap');
  assert.match(b.summary, /LRU shape on `LruCacheFixture`/);
});

test('a Map each entry of which a timer deletes is bounded-by-time', () => {
  const b = boundEvidence(snapN, mapOf(snapN, 'scope', 'sessionsFixture'));
  assert.equal(b.verdict, 'bounded-by-time', b.lines.join('\n'));
  assert.match(b.summary, /expireSessionFixture`, 60,000 ms/);
  // Without numbers the timer is still there; its delay is not.
  const p = boundEvidence(snapP, mapOf(snapP, 'scope', 'sessionsFixture'));
  assert.equal(p.verdict, 'bounded-by-time');
  assert.ok(
    p.lines.some(l => /delay not captured/.test(l)),
    p.lines.join('\n'),
  );
});

test('nothing bounds a plain Map; without numbers that cannot be said', () => {
  const b = boundEvidence(snapN, mapOf(snapN, 'Object', 'unboundedFixture'));
  assert.equal(b.verdict, 'no-bound-found', b.lines.join('\n'));
  const p = boundEvidence(snapP, mapOf(snapP, 'Object', 'unboundedFixture'));
  assert.equal(p.verdict, 'numbers not captured');
  assert.match(
    p.summary,
    /a cap cannot be read from a capture without numeric values/,
  );
  assert.ok(p.lines.some(l => /^numbers not captured: /.test(l)));
});

test('a top-level interval that only shares the scope is not a bound', () => {
  const b = boundEvidence(snapN, mapOf(snapN, 'scope', 'polledFixture'));
  assert.equal(b.verdict, 'no-bound-found', b.lines.join('\n'));
  assert.ok(
    b.lines.some(l => /not counted: .*pollFixture/.test(l)),
    b.lines.join('\n'),
  );
});

test('memlab_bound_evidence by key and by node id on a snapshot path', async () => {
  let shape;
  let handler;
  registerBoundEvidence({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const call = args => handler(z.object(shape).parse(args), {});
  const id = mapOf(snapN, 'CappedStoreFixture', 'entries').id;
  const byId = await call({node_id: id, snapshot: withNumbers});
  const text = byId.content.map(c => c.text).join('\n');
  assert.match(text, /## Bound evidence: @\d+ \(@\d+ Map, 50 entries\)/);
  assert.match(text, /\*\*bounded-by-cap\*\*/);
  assert.equal(byId.structuredContent.verdict, 'bounded-by-cap');
  assert.equal(byId.structuredContent.numbers_captured, true);
  const byKey = await call({
    key: 'CappedStoreFixture.entries',
    snapshot: without,
  });
  assert.equal(byKey.isError, undefined, byKey.content[0].text);
  assert.equal(byKey.structuredContent.verdict, 'numbers not captured');
  const none = await call({key: 'NoSuchCollectionAnywhere', snapshot: without});
  assert.equal(none.isError, true);
});

test('a cap is a whole word of the field name', () => {
  for (const n of ['max', 'maxSize', 'MAX_ENTRIES', 'cacheLimit', 'capacity']) {
    assert.equal(isCapName(n), true, n);
  }
  for (const n of ['escapeCount', 'captureId', 'capped', 'maximize']) {
    assert.equal(isCapName(n), false, n);
  }
  const b = boundEvidence(snapN, mapOf(snapN, 'EscapeCounterFixture', 'items'));
  assert.equal(b.verdict, 'no-bound-found', b.lines.join('\n'));
});

test('a timer that already fired is not a per-entry expiry', () => {
  const b = boundEvidence(snapN, mapOf(snapN, 'Object', 'firedFixture'));
  assert.equal(b.verdict, 'no-bound-found', b.lines.join('\n'));
  assert.ok(
    !b.lines.some(l => /staleTimerFixture/.test(l)),
    b.lines.join('\n'),
  );
  const p = boundEvidence(snapP, mapOf(snapP, 'Object', 'firedFixture'));
  assert.notEqual(p.verdict, 'bounded-by-time', p.lines.join('\n'));
});
