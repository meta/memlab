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
const {boundEvidence} = await load('bound-evidence.js');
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
globalThis.__boundFixture = {capped, lru, unboundedFixture, polledFixture};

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
