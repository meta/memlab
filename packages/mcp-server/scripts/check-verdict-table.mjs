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
 * `memlab_verdict_table` (tools/verdict-table.ts): one row per candidate
 * population of a ladder, with the shared Shape, the last-interval Δ, the
 * settle residual, the production owner after the dev cut, the artifact
 * class, the known family and the leak-candidate rule.
 *
 *   npm run build-pkg && node scripts/check-verdict-table.mjs
 *
 * Runs against the BUILT dist/. The ladder is four real V8 heap snapshots of
 * this process plus a settle rung: a module-level array gains objects at a
 * steady rate (a candidate), another class arrives in one step and stays flat,
 * a third grows steadily but matches a time-bounded known family, a Map gains
 * entries, a promise chain deepens, listener records accumulate, and a
 * transient class is gone at settle.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'verdict-table.js'))) {
  console.error(
    'check-verdict-table: dist/tools/verdict-table.js is missing; build first.',
  );
  process.exit(1);
}
const {registerVerdictTable, familyRulesOut} = await import(
  pathToFileURL(path.join(dist, 'tools', 'verdict-table.js')).href
);
const {z} = await import('zod');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verdict-table-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class LeakItemFixture {}
class StepItemFixture {}
class TracedItemFixture {}
class TransientItemFixture {}

const leaks = [];
const steps = [];
const traced = [];
const transient = [];
const leakMap = new Map();
const listeners = [];
function onFixtureEvent() {}
// The app holds the never-settling root; each turn adds links to its chain.
const chainRoot = new Promise(() => {});
let chain = chainRoot;
globalThis.__verdictFixture = {
  leaks,
  steps,
  traced,
  transient,
  leakMap,
  listeners,
  chainRoot,
};
globalThis.__verdictChain = () => chain;

function grow(i) {
  for (let k = 0; k < 40; k++) leaks.push(new LeakItemFixture());
  for (let k = 0; k < 25; k++) traced.push(new TracedItemFixture());
  for (let k = 0; k < 30; k++) leakMap.set(`key-${i}-${k}`, {i, k});
  for (let k = 0; k < 15; k++) {
    listeners.push({callback: onFixtureEvent, context: {i, k}});
  }
  for (let k = 0; k < 5; k++)
    chain = chain.then(function chainStepFixture() {});
  globalThis.__verdictChain = () => chain;
  if (i === 1) for (let k = 0; k < 200; k++) steps.push(new StepItemFixture());
  for (let k = 0; k < 30; k++) transient.push(new TransientItemFixture());
}

const rungs = [];
for (let i = 0; i < 4; i++) {
  if (i > 0) grow(i);
  rungs.push(
    v8.writeHeapSnapshot(path.join(dir, `rung_0${i}_c${i * 10}.heapsnapshot`)),
  );
}
transient.length = 0;
const settle = v8.writeHeapSnapshot(
  path.join(dir, 'rung_99_settle.heapsnapshot'),
);

const families = path.join(dir, 'families.test.json');
fs.writeFileSync(
  families,
  JSON.stringify({
    families: [
      {
        id: 'traced',
        label: 'traced items',
        keys: ['^TracedItemFixture$'],
        verdict: 'time-bounded (cleanup timer)',
      },
    ],
  }),
);

let shape;
let handler;
registerVerdictTable({
  tool: (...a) => {
    shape = a[2];
    handler = a.at(-1);
  },
});
const res = await handler(
  z.object(shape).parse({paths: [...rungs, settle], families, top: 50}),
  {},
);
const text = res.content.map(c => c.text).join('\n');
const rows = res.structuredContent?.rows ?? [];
const row = (kind, key) =>
  rows.find(
    r =>
      r.kind === kind &&
      (key instanceof RegExp ? key.test(r.key) : r.key === key),
  );

test('the header states the rule and the placeholders', () => {
  assert.equal(res.isError, undefined, text.slice(0, 800));
  assert.match(text, /## Verdict table \(4 rungs/);
  assert.match(text, /settle `rung_99_settle\.heapsnapshot`/);
  assert.match(text, /Leak candidate \(`yes`\) = Shape `linear`/);
  assert.match(text, /\| Validate \| Bound +\|/);
});

test('steady growth that survives settle in production is a candidate', () => {
  const r = row('class', 'LeakItemFixture');
  assert.ok(r != null, text.slice(0, 3000));
  assert.equal(r.shape, 'linear');
  assert.equal(r.last_interval_delta, 40);
  assert.equal(r.settle_residual, 120);
  assert.notEqual(r.owner_kind, 'dev-only');
  assert.notEqual(r.production_owner, '—');
  assert.equal(r.candidate, true);
  assert.equal(r.validate, null);
  assert.equal(r.bound, null);
});

test('V8 engine classes are left out of the class rows', () => {
  assert.ok(!rows.some(r => r.kind === 'class' && r.artifact === 'engine'));
});

test('a step then flat is not a candidate', () => {
  const r = row('class', 'StepItemFixture');
  assert.equal(r?.shape, 'step→flat');
  assert.equal(r.candidate, false);
});

test('a time-bounded known family is not a candidate', () => {
  const r = row('class', 'TracedItemFixture');
  assert.equal(r?.shape, 'linear');
  assert.equal(r.known_family, 'traced');
  assert.match(r.known_family_note, /known: traced items, time-bounded/);
  assert.equal(r.candidate, false);
  assert.ok(
    familyRulesOut({id: 'x', label: 'x', shapes: [], kind: 'dev_only'}),
  );
  assert.ok(
    !familyRulesOut({id: 'x', label: 'x', shapes: [], verdict: 'known leak'}),
  );
});

test('drained at settle is not a candidate', () => {
  const r = row('class', 'TransientItemFixture');
  assert.equal(r?.shape, 'drains-at-settle');
  assert.equal(r.candidate, false);
});

test('collections, pending chains and listener groups get rows too', () => {
  const m = row('collection', /leakMap/);
  assert.ok(
    m != null,
    JSON.stringify(
      rows.filter(r => r.kind === 'collection').map(r => [r.key, r.series]),
    ),
  );
  assert.deepEqual(m.series, [0, 30, 60, 90]);
  assert.equal(m.shape, 'linear');
  const p = row('pending', /chainStepFixture/);
  assert.ok(p != null, JSON.stringify(rows.filter(r => r.kind === 'pending')));
  assert.ok(p.series.at(-1) > p.series[0]);
  const l = row('listener', 'onFixtureEvent');
  assert.deepEqual(l?.series, [0, 15, 30, 45]);
});
