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
 * `memlab_verdict_table` saves each row's instances on the last driven rung
 * as `vt:<kind>:<key>` (a class, detached-element or listener row's nodes, a
 * collection row's collections, a pending-chain row's promises, an update
 * row's pending update records), names it in `rows[].population` and under
 * the table, and `memlab_retainer_summary({population, snapshot})` reads it
 * there.
 *
 *   npm run build-pkg && node scripts/check-verdict-table-populations.mjs
 *
 * Runs against the BUILT dist/. The rungs are real heap snapshots of this
 * process.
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
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {
  registerVerdictTable,
  rowPopulationName,
  savedPopulationsNote,
  uniqueRowPopulationName,
} = await load('tools/verdict-table.js');
const {registerRetainerSummary} = await load('tools/retainer-summary.js');
const {getPopulation} = await load('result-handles.js');
const {installAnalysisGuardrail} = await load('guardrail.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verdict-populations-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class SavedRowFixture {}
const held = [];
const growingMap = new Map();
const chains = [];
const owners = [];
const keep = s => s;

// One Map per instance: a collection row of more instances than the census
// profiles, read again from the rung.
class CacheOwnerFixture {
  constructor(n) {
    this.ownedCache = new Map([[`k${n}`, {n}]]);
  }
}

/** One queue with `n` pending update records, its dispatch held as `setLevel`. */
function queueOf(n) {
  const dispatch = function dispatchAction() {};
  let head = null;
  for (let i = 0; i < n; i++) {
    head = {
      action: keep,
      lane: 'DefaultLane',
      hasEagerState: false,
      eagerState: null,
      next: head,
    };
  }
  return {
    holder: {setLevel: dispatch},
    queue: {pending: head, lanes: 0, dispatch, lastRenderedState: {level: 1}},
  };
}

const rungs = [0, 1, 2].map(i => {
  for (let k = 0; k < 50 * i; k++) held.push(new SavedRowFixture());
  while (growingMap.size < 20 * (i + 1)) {
    growingMap.set(`k${growingMap.size}`, {n: growingMap.size});
  }
  while (owners.length < 5 * (i + 1)) owners.push(new CacheOwnerFixture(i));
  while (chains.length < 4 * i) {
    const root = new Promise(() => {});
    chains.push([root, root.then(function savedChainHandler() {})]);
  }
  globalThis.__savedRowFixture = {
    held,
    growingMap,
    owners,
    chains,
    queue: queueOf(30 * (i + 1)),
  };
  return v8.writeHeapSnapshot(
    path.join(dir, `rung_0${i}_c${i * 10}.heapsnapshot`),
  );
});
delete globalThis.__savedRowFixture;

function fakeServer() {
  const handlers = new Map();
  let wrapped = null;
  const server = {
    server: {
      setRequestHandler: (_s, h) => {
        wrapped = h;
      },
    },
    tool: (...a) => {
      handlers.set(a[0], {shape: a[2], handler: a[a.length - 1]});
      return {};
    },
  };
  installAnalysisGuardrail(server);
  server.server.setRequestHandler({}, async req => {
    const {shape, handler} = handlers.get(req.params.name);
    return handler(z.object(shape).parse(req.params.arguments ?? {}), {});
  });
  const call = (name, args) =>
    wrapped({method: 'tools/call', params: {name, arguments: args}}, {});
  return {server, call};
}

const {server, call} = fakeServer();
registerVerdictTable(server);
registerRetainerSummary(server);
const text = r => r.content.map(c => c.text).join('\n');

test('a class row is saved on the last rung and named in its row', async () => {
  const res = await call('memlab_verdict_table', {paths: rungs, top: 10});
  const row = res.structuredContent.rows.find(
    r => r.kind === 'class' && r.key === 'SavedRowFixture',
  );
  assert.ok(row, text(res));
  assert.equal(row.population, rowPopulationName('class', 'SavedRowFixture'));
  assert.equal(row.population, 'vt:class:SavedRowFixture');
  const pop = getPopulation(row.population);
  assert.equal(pop.rungs.length, 1);
  assert.equal(pop.rungs[0].file, rungs[2]);
  assert.equal(pop.rungs[0].ids.length, 150);
  assert.match(
    text(res),
    /\*\*Populations\*\* \(\d+, saved on `rung_02_c20\.heapsnapshot`.*\): `vt:/,
  );
});

test('collection, pending-chain and update rows are saved too, and named under the table', async () => {
  const res = await call('memlab_verdict_table', {paths: rungs, top: 10});
  const rowOf = (kind, match) =>
    res.structuredContent.rows.find(r => r.kind === kind && match.test(r.key));
  const expected = [
    // The Map itself: its owner holds the entries the row counts.
    ['collection', /growingMap/, () => 1],
    // One Map per owner.
    ['collection', /ownedCache/, () => 15],
    // The promises of every chain, as many as the row counts.
    ['pending', /savedChainHandler/, row => row.series.at(-1)],
    // The queue's pending update records, as many as the row counts.
    ['update', /setLevel/, row => row.series.at(-1)],
  ];
  const lines = text(res)
    .split('\n')
    .filter(l => l.startsWith('**Populations**'));
  assert.equal(lines.length, 1, text(res));
  for (const [kind, match, count] of expected) {
    const row = rowOf(kind, match);
    assert.ok(
      row,
      `${kind}: ${JSON.stringify(res.structuredContent.rows.map(r => [r.kind, r.key]))}`,
    );
    assert.equal(row.population, rowPopulationName(kind, row.key));
    const pop = getPopulation(row.population);
    assert.equal(pop.rungs[0].file, rungs[2]);
    assert.ok(count(row) > 0, kind);
    assert.equal(pop.rungs[0].ids.length, count(row), kind);
  }
});

test('the populations line lists candidates first and counts the rest', () => {
  const rows = Array.from({length: 15}, (_, i) => ({candidate: i === 14}));
  const pops = new Map(rows.map((r, i) => [r, `vt:class:C${i}`]));
  const line = savedPopulationsNote(pops, '/x/rung_09.heapsnapshot');
  assert.match(
    line,
    /^\*\*Populations\*\* \(15, saved on `rung_09\.heapsnapshot`/,
  );
  assert.match(line, /\): `vt:class:C14`, `vt:class:C0`, /);
  assert.match(
    line,
    /\(\+3 more in `structuredContent\.rows\[\]\.population`\)\.$/,
  );
});

test('retainer_summary reads the saved population on that rung', async () => {
  const res = await call('memlab_retainer_summary', {
    population: 'vt:class:SavedRowFixture',
    snapshot: rungs[2],
  });
  assert.ok(!res.isError, text(res));
  assert.match(text(res), /__savedRowFixture|SavedRowFixture/);
});

test('two rows with one label get two population names', () => {
  const used = new Set();
  const a = uniqueRowPopulationName('class', 'Foo', 'object::Foo', used);
  const b = uniqueRowPopulationName('class', 'Foo', 'closure::Foo', used);
  assert.equal(a, 'vt:class:Foo');
  assert.equal(b, 'vt:class:Foo [closure::Foo]');
  assert.notEqual(a, b);
});
