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
 * `memlab_leak_report` reads `memlab_bound_evidence` on the newest instance
 * of a row that would be a LEAK candidate: a class held by an LRU or a capped
 * collection reads "bounded by design", not a leak candidate.
 *
 *   npm run build-pkg && node scripts/check-leak-report-bounded.mjs
 *
 * Runs against the BUILT dist/, on heap snapshots of this process.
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
if (!fs.existsSync(path.join(dist, 'tools/leak-report.js'))) {
  console.error('check-leak-report-bounded: dist/ is missing; build first.');
  process.exit(1);
}
const {registerLeakReport} = await import(
  pathToFileURL(path.join(dist, 'tools/leak-report.js')).href
);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-report-bounded-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class LruEntryFixture {}
class UnboundedEntryFixture {}

function writeRound() {
  const lru = {map: new Map(), head: null, tail: null};
  const plain = [];
  const paths = [0, 60, 120, 180, 180].map((count, i) => {
    while (lru.map.size < count) {
      const e = new LruEntryFixture();
      lru.map.set(lru.map.size, e);
      lru.head ??= e;
      lru.tail = e;
    }
    while (plain.length < count) plain.push(new UnboundedEntryFixture());
    globalThis.__boundedFixture = {lru, plain};
    return v8.writeHeapSnapshot(path.join(dir, `rung_0${i}.heapsnapshot`));
  });
  delete globalThis.__boundedFixture;
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs: paths
        .slice(0, 4)
        .map((p, i) => ({index: i, path: p, cycles: i * 10})),
      settle_rung: {path: paths[4], after_rung_index: 3},
    }),
  );
}
writeRound();

test('a class an LRU holds is bounded by design, not a leak candidate', async () => {
  let schema;
  let handler;
  registerLeakReport({
    tool: (_name, _description, shape, cb) => {
      schema = z.object(shape);
      handler = cb;
    },
  });
  const result = await handler(
    schema.parse({
      run_dir: dir,
      auto_baseline: false,
      compact: false,
      limit: 100,
    }),
    {},
  );
  const text = result.content.map(c => c.text ?? '').join('\n');
  const row = name =>
    text.split('\n').find(l => l.startsWith(`| ${name}`)) ?? '';
  assert.match(row('LruEntryFixture'), /bounded by design — LRU shape/, text);
  assert.doesNotMatch(row('LruEntryFixture'), /LEAK candidate/);
  assert.match(row('UnboundedEntryFixture'), /LEAK candidate/, text);
  assert.match(text, /1 BOUNDED BY DESIGN/);
});

test('a settle rung on a new document is not comparable, in the table and the settle line', async () => {
  const round = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-report-newdoc-'));
  const run = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
  run.settle_rung.new_document = {
    time_origin_last_rung: 1765400000000.5,
    time_origin_settle: 1765400099999,
  };
  fs.writeFileSync(path.join(round, 'run.json'), JSON.stringify(run));
  let schema;
  let handler;
  registerLeakReport({
    tool: (_name, _description, shape, cb) => {
      schema = z.object(shape);
      handler = cb;
    },
  });
  try {
    const result = await handler(
      schema.parse({
        run_dir: round,
        auto_baseline: false,
        compact: false,
        limit: 100,
      }),
      {},
    );
    const text = result.content.map(c => c.text ?? '').join('\n');
    const row = text
      .split('\n')
      .find(l => l.startsWith('| UnboundedEntryFixture'));
    assert.match(row ?? '', /\| not comparable +\|/, text);
    assert.match(row ?? '', /UNSETTLED, the settle rung is a new document/);
    assert.match(
      text,
      /^\*\*Settle: not comparable\*\* — the settle rung is a new document .*; reclaim not measured\./m,
    );
    assert.doesNotMatch(text, /HELD \/ \d+ DRAINED|LEAK candidate/);
  } finally {
    fs.rmSync(round, {recursive: true, force: true});
  }
});

test('the settle line says which rows it counted', async () => {
  let schema;
  let handler;
  registerLeakReport({
    tool: (_name, _description, shape, cb) => {
      schema = z.object(shape);
      handler = cb;
    },
  });
  const result = await handler(
    schema.parse({
      run_dir: dir,
      auto_baseline: false,
      compact: false,
      limit: 100,
    }),
    {},
  );
  const text = result.content.map(c => c.text ?? '').join('\n');
  assert.match(
    text,
    /^\*\*Settle: \d+ class\(es\) HELD \/ \d+ DRAINED\*\* of the \d+ grower\(s\) listed \(`limit: 100`\), against `/m,
    text,
  );
});

test('the Next step names a leak candidate first, and an unnamed class by node', async () => {
  const {candidatesFirst, classNameArg} = await import(
    pathToFileURL(path.join(dist, 'tools/leak-report.js')).href
  );
  const rows = [{key: 'arr'}, {key: 'pet'}, {key: 'enum'}];
  const kinds = new Map([
    ['arr', 'not_candidate'],
    ['pet', 'leak_candidate'],
    ['enum', 'leak_candidate'],
  ]);
  assert.deepEqual(
    candidatesFirst(rows, kinds).map(r => r.key),
    ['pet', 'enum', 'arr'],
  );
  assert.equal(classNameArg({name: 'Foo', type: 'object'}, 7), '"Foo"');
  assert.match(
    classNameArg({name: '', type: 'array'}, 7),
    /^"<\(unnamed array\) has no class name to pass; .*node_id: 7/,
  );
});

const {documentSlotChain, documentSlotNote} = await import(
  pathToFileURL(path.join(dist, 'tools/leak-report.js')).href
);

/** A target-first chain of fake nodes: [[name, type, edge, edgeType], …]. */
function chainOf(target, hops) {
  let cur = {id: 1, name: target[0], type: target[1], hasPathEdge: false};
  const first = cur;
  hops.forEach(([name, type, edge, edgeType], i) => {
    const from = {id: i + 2, name, type, hasPathEdge: false};
    cur.hasPathEdge = true;
    cur.pathEdge = {fromNode: from, name_or_index: edge, type: edgeType};
    cur = from;
  });
  return first;
}

test("a native node held only through the document's internal slots is named so", () => {
  const held = chainOf(
    ['ReadableByteStreamController', 'native'],
    [
      ['InternalNode', 'native', '3', 'element'],
      ['InternalNode', 'native', '10', 'element'],
      ['InternalNode', 'native', '7', 'element'],
      ['HTMLDocument', 'native', '26', 'element'],
    ],
  );
  assert.equal(
    documentSlotChain(held),
    'HTMLDocument → InternalNode[26] → InternalNode[7] → InternalNode[10] → [3] ReadableByteStreamController',
  );
  // A JS object on the path is an owner a fix can change.
  const owned = chainOf(
    ['ReadableByteStreamController', 'native'],
    [
      ['Object', 'object', 'stream', 'property'],
      ['HTMLDocument', 'native', '26', 'element'],
    ],
  );
  assert.equal(documentSlotChain(owned), null);
  assert.equal(documentSlotChain(chainOf(['Object', 'object'], [])), null);
  // One shortest path is read: the note claims no more than that.
  const note = documentSlotNote(2);
  assert.match(note, /sampled instance's shortest path runs only through/);
  assert.match(note, /Longer paths are not checked/);
  assert.doesNotMatch(note, /held only through/);
  assert.doesNotMatch(note, /are listed/);
  // Every matching row is counted, not only the ones listed.
  assert.match(
    documentSlotNote(14, 10),
    /^⚠ \*\*14 growing native population.*; the first 10 are listed\)/,
  );
});

const {lockedRequestPath, requestSeries} = await import(
  pathToFileURL(path.join(dist, 'request-locks.js')).href
);

test('request series: a moved round of archives, and no window before the first driven rung', () => {
  const round = fs.mkdtempSync(path.join(os.tmpdir(), 'request-series-'));
  try {
    const name = i => `rung_0${i}_c${i * 10}.heapsnapshot.gz`;
    fs.writeFileSync(
      path.join(round, 'run.json'),
      JSON.stringify({
        rungs: [0, 1, 2, 3].map(i => ({
          index: i,
          path: `/orig/${name(i)}`,
          requests:
            i === 0
              ? {error: 'capture failed'}
              : {top: [{path: '/ajax/bz', count: i * 10}]},
        })),
      }),
    );
    const driven = [0, 1, 2, 3].map(i => path.join(round, name(i)));
    assert.deepEqual(
      requestSeries(round, driven)?.get('/ajax/bz'),
      [0, 10, 30, 60],
    );
  } finally {
    fs.rmSync(round, {recursive: true, force: true});
  }
});

class PerRequestRecordFixture {}
class PerRequestHolderFixture {}
class SteadyRowFixture {}

test('rows that grow in lockstep with one request path are grouped by it', async () => {
  const round = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-report-locks-'));
  const windows = [5, 10, 30, 15];
  let requests = 0;
  const records = [];
  const holders = [];
  const steady = [];
  const files = [0, 1, 2, 3, 3].map((i, at) => {
    if (at < 4) {
      requests += windows[i];
      while (records.length < 2 * requests)
        records.push(new PerRequestRecordFixture());
      while (holders.length < requests)
        holders.push(new PerRequestHolderFixture());
      while (steady.length < 60 * (i + 1)) steady.push(new SteadyRowFixture());
    }
    globalThis.__lockFixture = {records, holders, steady};
    const name = at < 4 ? `rung_0${i}_c${i * 10}` : 'rung_99_settle';
    return v8.writeHeapSnapshot(path.join(round, `${name}.heapsnapshot`));
  });
  delete globalThis.__lockFixture;
  fs.writeFileSync(
    path.join(round, 'run.json'),
    JSON.stringify({
      rungs: files.slice(0, 4).map((p, i) => ({
        index: i,
        path: p,
        cycles: i * 10,
        requests: {
          total: windows[i] + 3,
          window_s: 60,
          top: [
            {path: '/ajax/bz', count: windows[i], status: {200: windows[i]}},
            {path: '/static/a.js', count: 3, status: {200: 3}},
          ],
        },
      })),
      settle_rung: {path: files[4], after_rung_index: 3},
    }),
  );
  const series = requestSeries(round, files.slice(0, 4));
  assert.deepEqual(series.get('/ajax/bz'), [5, 15, 45, 60]);
  assert.deepEqual(lockedRequestPath([10, 30, 90, 120], series), {
    path: '/ajax/bz',
    perRequest: 2,
    requests: 55,
  });
  // A steady grower matches no counter whose own rate varies.
  assert.equal(lockedRequestPath([60, 120, 180, 240], series), null);

  let schema;
  let handler;
  registerLeakReport({
    tool: (_name, _description, shape, cb) => {
      schema = z.object(shape);
      handler = cb;
    },
  });
  const result = await handler(
    schema.parse({
      run_dir: round,
      auto_baseline: false,
      compact: false,
      limit: 100,
    }),
    {},
  );
  const text = result.content.map(c => c.text ?? '').join('\n');
  const group = text.split('\n').find(l => l.startsWith('- `/ajax/bz`')) ?? '';
  assert.match(text, /row\(s\) grow in lockstep with one request path/, text);
  assert.match(group, /PerRequestRecordFixture` ×2/, text);
  assert.match(group, /PerRequestHolderFixture` ×1/, text);
  assert.doesNotMatch(group, /SteadyRowFixture/);
  fs.rmSync(round, {recursive: true, force: true});
});

class DevHookEntryFixture {}

test('a row held only through dev roots on a dev build is a dev-build artifact', async () => {
  const round = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-report-devbuild-'));
  // Held only by the hook: a local here would keep the entries reachable
  // from this test's own scope.
  globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {entries: []};
  const files = [0, 100, 200, 300, 300].map((count, at) => {
    const hook = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    while (hook.entries.length < count) {
      hook.entries.push(new DevHookEntryFixture());
    }
    const name = at < 4 ? `rung_0${at}_c${at * 10}` : 'rung_99_settle';
    return v8.writeHeapSnapshot(path.join(round, `${name}.heapsnapshot`));
  });
  delete globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  const writeRun = devBuild =>
    fs.writeFileSync(
      path.join(round, 'run.json'),
      JSON.stringify({
        rungs: files
          .slice(0, 4)
          .map((p, i) => ({index: i, path: p, cycles: i * 10})),
        settle_rung: {path: files[4], after_rung_index: 3},
        environment: {dev_build: devBuild},
      }),
    );
  let schema;
  let handler;
  registerLeakReport({
    tool: (_name, _description, shape, cb) => {
      schema = z.object(shape);
      handler = cb;
    },
  });
  const rowOf = async () => {
    const result = await handler(
      schema.parse({
        run_dir: round,
        auto_baseline: false,
        compact: false,
        limit: 100,
      }),
      {},
    );
    const text = result.content.map(c => c.text ?? '').join('\n');
    return (
      text.split('\n').find(l => l.startsWith('| DevHookEntryFixture')) ?? text
    );
  };
  writeRun(true);
  assert.match(
    await rowOf(),
    /dev-build artifact \(100% held only through dev roots/,
  );
  writeRun(false);
  const prod = await rowOf();
  assert.match(prod, /dev\/automation-retained/);
  assert.doesNotMatch(prod, /dev-build artifact/);
  fs.rmSync(round, {recursive: true, force: true});
});
