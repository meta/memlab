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
 * Unit tests for `memlab_cohort_owners` (cohort-owners.ts,
 * tools/cohort-owners.ts) and the leak report's "Top retainer" vote, which
 * uses it: the owners of a class's NEWEST instances, by owner path label, so
 * a large static collection does not win the vote over the one that grew.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/. The rungs are real heap snapshots of this
 * process.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'cohort-owners.js'))) {
  console.error(
    'check-cohort-owners: dist/cohort-owners.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {cohortOwners, newestFirst, nearestOwner, ownerKindCell} =
  await load('cohort-owners.js');
const {
  registerCohortOwners,
  topGrowers,
  canonicalClassLabel,
  cohortClassLabel,
} = await load('tools/cohort-owners.js');
const {registerLeakReport} = await load('tools/leak-report.js');
const {ownerLabelKind} = await load('heap-families.js');
const {withSnapshotAt, runWithRungStats} = await load('snapshot-borrow.js');

const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

/** The tool's handler, with its schema's defaults applied as the SDK does. */
function handlerOf(register) {
  let handler;
  let shape;
  register({
    tool: (_name, _description, schema, cb) => {
      shape = schema;
      handler = cb;
    },
  });
  return args => handler(z.object(shape).parse(args));
}

const textOf = r => r.content.map(c => c.text ?? '').join('\n');

class CohortItemFixture {
  constructor(i) {
    this.i = i;
  }
}

/**
 * Rungs of a page with a large STATIC Map of items, filled before the first
 * rung, and a Set that gains 100 items per rung. The last rung also has
 * 10 items in harness state (`__memlabStash`).
 */
function writeRound() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohort-owners-'));
  fs.mkdirSync(path.join(dir, 'snapshots'));
  globalThis.__fixtureStatic = new Map();
  for (let i = 0; i < 600; i++) {
    globalThis.__fixtureStatic.set(i, new CohortItemFixture(i));
  }
  globalThis.__fixtureGrowing = new Set();
  const rungs = [];
  for (let r = 0; r < 3; r++) {
    for (let i = 0; i < 100; i++) {
      globalThis.__fixtureGrowing.add(
        new CohortItemFixture(1000 + r * 100 + i),
      );
    }
    if (r === 2) {
      globalThis.__memlabStash = Array.from(
        {length: 10},
        (_, i) => new CohortItemFixture(-i),
      );
    }
    const file = v8.writeHeapSnapshot(
      path.join(dir, 'snapshots', `rung_0${r}_c${r * 10}.heapsnapshot`),
    );
    rungs.push({index: r, path: file, cycles: r * 10});
  }
  delete globalThis.__fixtureStatic;
  delete globalThis.__fixtureGrowing;
  delete globalThis.__memlabStash;
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({rungs, totals: {cycles: 20}}),
  );
  return {dir, rungs: rungs.map(r => r.path)};
}

const round = writeRound();

function items(snap) {
  const out = [];
  snap.nodes.forEach(n => {
    if (n.name === 'CohortItemFixture' && n.type === 'object' && n.hasPathEdge)
      out.push(n);
  });
  return out;
}

test('owner labels of dev globals, dev modules and the harness are marked', () => {
  assert.equal(
    ownerLabelKind('global:$RefreshSig$.allSignaturesByType'),
    'dev',
  );
  assert.equal(ownerLabelKind('harness:__memlabWork'), 'harness');
  assert.equal(ownerLabelKind('global:Store.ChatCollection'), null);
});

test('topGrowers ranks by instance delta and drops shrinkers', () => {
  const g = topGrowers(
    new Map([
      ['A', 10],
      ['B', 5],
      ['C', 9],
    ]),
    new Map([
      ['A', 12],
      ['B', 50],
      ['C', 1],
      ['D', 3],
    ]),
    2,
  );
  assert.deepEqual(g, [
    {name: 'B', delta: 45},
    {name: 'D', delta: 3},
  ]);
});

test('the newest cohort is owned by the collection that grew', async () => {
  await withSnapshotAt(round.rungs[1], snap => {
    const all = items(snap);
    assert.ok(all.length >= 800);
    const owner = nearestOwner(all[0]);
    assert.ok(owner?.named, 'a Map or Set, not its backing store');
    const newest = cohortOwners(snap, newestFirst(all, 60), {top: 3});
    assert.equal(newest.sampled, 60);
    assert.equal(newest.rows[0].label, 'global:__fixtureGrowing');
    assert.equal(newest.rows[0].count, 60);
    assert.equal(newest.rows[0].owners, 1);
    // Over the whole population the static Map wins: the vote the leak
    // report no longer takes.
    const everyone = cohortOwners(snap, all, {top: 1});
    assert.equal(everyone.rows[0].label, 'global:__fixtureStatic');
    // A deadline in the past stops at once.
    assert.equal(
      cohortOwners(snap, all, {deadline: Date.now() - 1}).timedOut,
      true,
    );
  });
});

test('memlab_cohort_owners picks growers from the round and marks the harness', async () => {
  const run = handlerOf(registerCohortOwners);
  const text = textOf(
    await run({run_dir: round.dir, classes: ['CohortItemFixture'], n: 100}),
  );
  assert.match(text, /### `CohortItemFixture` — 100 newest of 91\d/);
  assert.match(text, /`harness:__memlabStash`[^\n]*⚙ harness/);
  assert.match(text, /`global:__fixtureGrowing`/);
  const picked = textOf(await run({run_dir: round.dir, max_classes: 3}));
  assert.match(picked, /CohortItemFixture` — \d+ newest of 91\d \(\+\d+/);
});

test('leak_report names the growing collection as Top retainer', async () => {
  const run = handlerOf(registerLeakReport);
  const text = textOf(await run({run_dir: round.dir, min_growth_count: 20}));
  const row = text.split('\n').find(l => l.startsWith('| CohortItemFixture'));
  assert.ok(row, text);
  assert.match(row, /__fixtureGrowing/);
  assert.doesNotMatch(row, /__fixtureStatic/);
  assert.match(text, /tallies the owners of the class's 200 NEWEST/);
});

class CohortHolderFixture {
  constructor(i) {
    this.items = Array.from({length: 4}, (_, k) => ({i, k, pad: 'x'}));
  }
}

test('one dev-held owner does not mark a label dev-only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohort-holders-'));
  globalThis.__fixtureHolders = Array.from(
    {length: 5},
    (_, i) => new CohortHolderFixture(i),
  );
  const file = v8.writeHeapSnapshot(path.join(dir, 'holders.heapsnapshot'));
  delete globalThis.__fixtureHolders;
  await withSnapshotAt(file, snap => {
    const holders = [];
    const arrays = [];
    snap.nodes.forEach(n => {
      if (n.name === 'CohortHolderFixture' && n.type === 'object') {
        holders.push(n);
        const a = n.references.find(e => e.name_or_index === 'items')?.toNode;
        if (a != null) arrays.push(a);
      }
    });
    assert.equal(holders.length, 5);
    const reached = new Uint8Array(snap.nodes.length).fill(1);
    reached[holders[0].nodeIndex] = 0;
    const some = cohortOwners(snap, arrays, {reached}).rows;
    assert.equal(some.length, 1, JSON.stringify(some));
    assert.equal(some[0].owners, 5);
    assert.equal(some[0].devOwners, 1);
    assert.equal(some[0].kind, null);
    assert.equal(
      ownerKindCell(some[0].kind, some[0].devOwners, some[0].owners),
      '1 of 5 owners dev-held',
    );
    for (const h of holders) reached[h.nodeIndex] = 0;
    const all = cohortOwners(snap, arrays, {reached}).rows;
    assert.equal(all[0].kind, 'dev');
    assert.equal(ownerKindCell(all[0].kind, 5, 5), 'dev-only');
  });
});

test('picking the growers parses the target rung once', async () => {
  const fresh = writeRound();
  const run = handlerOf(registerCohortOwners);
  const prev = process.env.MEMLAB_SESSION_RUNGS;
  process.env.MEMLAB_SESSION_RUNGS = '0';
  try {
    const {result, stats} = await runWithRungStats(() =>
      run({run_dir: fresh.dir, max_classes: 2}),
    );
    assert.match(textOf(result), /CohortItemFixture` — \d+ newest/);
    // The baseline and the target, each once.
    assert.equal(stats.parsed, 2);
  } finally {
    if (prev == null) delete process.env.MEMLAB_SESSION_RUNGS;
    else process.env.MEMLAB_SESSION_RUNGS = prev;
  }
});

test('class labels are read as the leak report prints them', () => {
  assert.equal(canonicalClassLabel('(unnamed array)'), '(unnamed array)');
  assert.equal(canonicalClassLabel('array::'), '(unnamed array)');
  assert.equal(
    canonicalClassLabel('system / Context / scope @620753'),
    'system / Context / scope',
  );
  assert.equal(canonicalClassLabel('object::Foo @…'), 'Foo');
  assert.equal(
    cohortClassLabel({name: '', type: 'closure'}),
    '(unnamed closure)',
  );
  assert.equal(
    cohortClassLabel({name: 'system / Context / scope @77', type: 'object'}),
    'system / Context / scope',
  );
});

test('memlab_cohort_owners explains unnamed closures by their leak-report label', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohort-unnamed-'));
  globalThis.__fixtureAnon = [];
  for (let i = 0; i < 300; i++) {
    globalThis.__fixtureAnon.push(
      (
        j => () =>
          j
      )(i),
    );
  }
  const file = v8.writeHeapSnapshot(path.join(dir, 'anon.heapsnapshot'));
  delete globalThis.__fixtureAnon;
  const run = handlerOf(registerCohortOwners);
  const text = textOf(
    await run({snapshot: file, classes: ['(unnamed closure)'], n: 50}),
  );
  assert.match(text, /### `\(unnamed closure\)` — 50 newest of \d+/, text);
  assert.match(text, /global:__fixtureAnon/, text);
});
