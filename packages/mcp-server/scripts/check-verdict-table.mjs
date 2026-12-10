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
const {registerValidateFinding} = await import(
  pathToFileURL(path.join(dist, 'tools', 'validate-finding.js')).href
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
// One instance at every rung, holding a Map that grows: a key naming the
// class exactly also names the growing collection.
class FlatHolderFixture {
  constructor() {
    this.items = new Map();
  }
}
const flatHolder = new FlatHolderFixture();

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
  flatHolder,
};
globalThis.__verdictChain = () => chain;

function grow(i) {
  for (let k = 0; k < 40; k++) leaks.push(new LeakItemFixture());
  for (let k = 0; k < 25; k++) traced.push(new TracedItemFixture());
  for (let k = 0; k < 30; k++) leakMap.set(`key-${i}-${k}`, {i, k});
  for (let k = 0; k < 12; k++) flatHolder.items.set(`flat-${i}-${k}`, {i, k});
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

test('the header states the rule and the columns', () => {
  assert.equal(res.isError, undefined, text.slice(0, 800));
  assert.match(text, /## Verdict table \(4 rungs/);
  assert.match(text, /settle `rung_99_settle\.heapsnapshot`/);
  assert.match(text, /Leak candidate \(`yes`\) = the `Validate` gate PASSes/);
  assert.match(text, /\| Validate +\| Bound +\|/);
  assert.match(text, /`Bound` is memlab_bound_evidence/);
});

test('a second settle-named path is neither a driven rung nor the settle rung', async () => {
  const early = path.join(dir, 'rung_98_settle.heapsnapshot');
  fs.copyFileSync(settle, early);
  const r = await handler(
    z
      .object(shape)
      .parse({paths: [...rungs, early, settle], families, top: 50}),
    {},
  );
  const t = r.content.map(c => c.text).join('\n');
  const leak = r.structuredContent.rows.find(
    x => x.kind === 'class' && x.key === 'LeakItemFixture',
  );
  assert.deepEqual(leak?.series, [0, 40, 80, 120], t.slice(0, 2000));
  assert.equal(leak.shape, 'linear');
  assert.equal(r.structuredContent.settle, 'rung_99_settle.heapsnapshot');
  assert.match(
    t,
    /2 paths are named like a settle capture: the last, `rung_99_settle\.heapsnapshot`, is the settle rung; `rung_98_settle\.heapsnapshot` is neither a driven rung nor read/,
  );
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
  assert.deepEqual(r.validate, {
    verdict: 'PASS',
    classification: 'leak',
    reasons: [],
  });
  // Read on candidates only; this capture has no numeric values.
  assert.equal(r.bound.verdict, 'numbers not captured');
  assert.equal(r.bound.numbers_captured, false);
});

test('the Bound column is read only on rows that pass the rest of the gate', () => {
  for (const r of rows) {
    if (!r.candidate) assert.equal(r.bound, null, r.key);
  }
  assert.match(text, /\| numbers not captured +\|/);
});

test('every candidate is a Validate PASS and every other row a FAIL', () => {
  for (const r of rows) {
    assert.equal(r.validate.verdict === 'PASS', r.candidate, r.key);
    if (!r.candidate) assert.ok(r.validate.reasons.length > 0, r.key);
  }
  assert.match(text, /\*\*PASS\*\*/);
});

test('an aggregate engine class row fails the gate', () => {
  const agg = rows.filter(
    r => r.kind === 'class' && /^(system \/ |\()|^Object$|^Array$/.test(r.key),
  );
  for (const r of agg) {
    assert.equal(r.candidate, false, r.key);
    if (r.validate.reasons.every(x => x.id === 'aggregate')) {
      assert.equal(r.validate.classification, 'aggregate', r.key);
    }
  }
});

test('V8 engine classes are left out of the class rows', () => {
  assert.ok(!rows.some(r => r.kind === 'class' && r.artifact === 'engine'));
});

test('a step then flat is not a candidate', () => {
  const r = row('class', 'StepItemFixture');
  assert.equal(r?.shape, 'step→flat');
  assert.equal(r.candidate, false);
  assert.equal(r.validate.classification, 'one-time');
  assert.ok(r.validate.reasons.some(x => x.id === 'shape'));
  assert.ok(r.validate.reasons.some(x => x.id === 'last_interval'));
});

test('a time-bounded known family is not a candidate', () => {
  const r = row('class', 'TracedItemFixture');
  assert.equal(r?.shape, 'linear');
  assert.equal(r.known_family, 'traced');
  assert.match(r.known_family_note, /known: traced items, time-bounded/);
  assert.equal(r.candidate, false);
  assert.equal(r.validate.classification, 'bounded');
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
  assert.equal(r.validate.classification, 'transient');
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

test('a small linear row kept at settle is not crowded out by bigger steps', async () => {
  // top 1: the collection with the largest Δ is the one-time step (+200).
  const narrow = await handler(
    z.object(shape).parse({paths: [...rungs, settle], families, top: 1}),
    {},
  );
  const t = narrow.content.map(c => c.text).join('\n');
  const nrows = narrow.structuredContent?.rows ?? [];
  const cols = nrows.filter(r => r.kind === 'collection');
  assert.ok(cols.length > 1, JSON.stringify(cols.map(r => r.key)));
  assert.notEqual(cols[0].shape, 'linear');
  const m = cols.find(r => /leakMap/.test(r.key));
  assert.ok(m != null, JSON.stringify(cols.map(r => [r.key, r.shape])));
  assert.equal(m.shape, 'linear');
  assert.match(t, /then up to 5 more per kind whose Shape is a leak candidate/);
  assert.match(t, /_Not shown: [\d,]+ growing class row\(s\)/);
  assert.ok(
    nrows
      .filter(r => r.kind === 'class')
      .every(r => r.series.at(-1) > r.series[0]),
  );
  assert.ok(narrow.structuredContent.cut.class.growing > 0);
});

let vShape;
let validate;
registerValidateFinding({
  tool: (...a) => {
    vShape = a[2];
    validate = a.at(-1);
  },
});
const gate = async args => {
  const out = await validate(
    z.object(vShape).parse({paths: [...rungs, settle], families, ...args}),
    {},
  );
  return {out, text: out.content.map(c => c.text).join('\n')};
};

test('validate_finding gates one population by key: PASS', async () => {
  const {out, text: t} = await gate({key: 'LeakItemFixture'});
  assert.equal(out.isError, undefined, t);
  assert.equal(out.structuredContent.verdict, 'PASS', t);
  assert.match(t, /## Leak gate: `LeakItemFixture`/);
  assert.match(t, /✅ \*\*PASS\*\*/);
  assert.match(t, /\| last-interval Δ > 0 +\| ✅/);
});

test('validate_finding names the class a FAIL is reported as', async () => {
  const step = await gate({key: 'StepItemFixture', kind: 'class'});
  assert.equal(step.out.structuredContent.verdict, 'FAIL');
  assert.match(
    step.text,
    /FAIL — report it as one-time\*\*, not as a production leak/,
  );
  const traced = await gate({population: 'class:TracedItemFixture'});
  assert.match(traced.text, /report it as bounded/);
  const gone = await gate({key: 'transientitem'});
  assert.match(gone.text, /report it as transient/, gone.text);
});

test('validate_finding names rows that only contain an exact key', async () => {
  const {text: t} = await gate({key: 'StepItemFixture', kind: 'class'});
  assert.doesNotMatch(t, /Also containing the key/);
  const loose = await gate({key: 'ItemFixture'});
  assert.ok(loose.out.structuredContent.rows.length >= 4, loose.text);
});

test('a flat exact match also gates the growing rows containing the key', async () => {
  const {out, text: t} = await gate({key: 'FlatHolderFixture'});
  assert.match(t, /The exact match for the key did not grow/, t);
  const rows = out.structuredContent.rows;
  assert.ok(
    rows.some(r => r.kind === 'class' && r.shape === 'flat'),
    t,
  );
  assert.ok(
    rows.some(
      r => r.kind === 'collection' && /FlatHolderFixture\.items/.test(r.key),
    ),
    t,
  );
  // Never the flat class's FAIL alone.
  assert.notEqual(out.structuredContent.verdict, 'FAIL');
  // A growing exact match is gated alone, as before.
  const grow = await gate({key: 'LeakItemFixture'});
  assert.doesNotMatch(grow.text, /did not grow/);
});

test('a substring key that matches several populations is AMBIGUOUS, not a PASS', async () => {
  const {out, text: t} = await gate({key: 'ItemFixture'});
  assert.ok(out.structuredContent.rows.length > 1, t);
  assert.ok(
    out.structuredContent.rows.some(r => r.validate.verdict === 'PASS'),
    t,
  );
  assert.equal(out.structuredContent.verdict, 'AMBIGUOUS', t);
  assert.match(t, /\*\*Overall: AMBIGUOUS, not a PASS\*\*/);
  const one = await gate({population: 'class:LeakItemFixture'});
  assert.equal(one.out.structuredContent.verdict, 'PASS', one.text);
  const {gateOutcome} = await import(
    pathToFileURL(path.join(dist, 'tools', 'validate-finding.js')).href
  );
  const row = (kind, pass, key = 'object::LeakItemFixture') => ({
    kind,
    classKey: kind === 'class' ? key : null,
    gate: {pass},
  });
  // One name in two kinds (a class and a collection) is ambiguous.
  assert.deepEqual(
    gateOutcome([row('class', false), row('collection', true)], true),
    {pass: false, ambiguous: true},
  );
  // One class split by node type, one of them growing, is that class.
  assert.deepEqual(
    gateOutcome([row('class', true), row('class', false)], true),
    {pass: true, ambiguous: false},
  );
  // Both of its rows passing is more evidence, not less.
  assert.deepEqual(
    gateOutcome([row('class', true), row('class', true)], true),
    {pass: true, ambiguous: false},
  );
  assert.deepEqual(
    gateOutcome([row('class', true), row('class', false)], false),
    {pass: false, ambiguous: true},
  );
  assert.deepEqual(gateOutcome([row('class', false)], false), {
    pass: false,
    ambiguous: false,
  });
  // One class split by node type is one population.
  assert.deepEqual(
    gateOutcome(
      [row('class', true, 'object::Foo'), row('class', false, 'closure::Foo')],
      true,
    ),
    {pass: true, ambiguous: false},
  );
  // Two pending chains one owner roots are two populations, though one kind.
  assert.deepEqual(
    gateOutcome(
      [
        row('pending', true, 'Owner ⟵ creatorA'),
        row('pending', false, 'Owner ⟵ creatorB'),
      ],
      true,
    ),
    {pass: false, ambiguous: true},
  );
  assert.deepEqual(
    gateOutcome(
      [
        row('collection', true, 'mod:Store.items'),
        row('collection', false, 'other:Store.items'),
      ],
      true,
    ),
    {pass: false, ambiguous: true},
  );
});

test('validate_finding gates a population that did not grow', async () => {
  const {out, text: t} = await gate({key: 'StepItemFixture'});
  assert.equal(out.structuredContent.rows[0].kind, 'class');
  assert.match(t, /last-interval Δ 0/);
});

test('validate_finding gates node ids by their presence at each rung', async () => {
  const snap = await core.utils.getSnapshotFromFile(rungs[3], {
    buildNodeIdIndex: true,
  });
  const ids = [];
  snap.nodes.forEach(n => {
    if (n.type === 'object' && n.name === 'LeakItemFixture') ids.push(n.id);
  });
  assert.equal(ids.length, 120);
  const {out, text: t} = await gate({node_ids: ids});
  const r = out.structuredContent.rows[0];
  assert.deepEqual(r.series, [0, 40, 80, 120], t);
  assert.equal(r.settle, 120);
  assert.equal(out.structuredContent.verdict, 'PASS', t);
});

test('validate_finding says when no population has that key', async () => {
  const {out, text: t} = await gate({key: 'NoSuchPopulationAnywhere'});
  assert.equal(out.structuredContent.verdict, 'FAIL');
  assert.match(
    t,
    /No class, collection, detached, pending, listener or update population/,
  );
});

test('validate_finding still checks a write-up, alone or with the gate', async () => {
  const alone = await validate(
    z.object(vShape).parse({finding: {claim: 'leak', checks: {}}}),
    {},
  );
  assert.match(alone.content[0].text, /INVALID/);
  const both = await gate({
    key: 'LeakItemFixture',
    finding: {claim: 'not_a_leak', checks: {}},
  });
  assert.match(both.text, /## Leak gate[\s\S]*## Finding check/);
  assert.equal(both.out.structuredContent.finding, 'INVALID');
});

const {registerEvalAcross} = await import(
  pathToFileURL(path.join(dist, 'tools', 'eval-across.js')).href
);
let eShape;
let evalAcross;
registerEvalAcross({
  tool: (...a) => {
    eShape = a[2];
    evalAcross = a.at(-1);
  },
});
const idsOf = cls =>
  `const ids = []; snapshot.nodes.forEach(n => { if (n.type === 'object' && n.name === '${cls}') ids.push(n.id); }); result = {ids, count: ids.length};`;
const saveAcross = async (name, cls) => {
  const out = await evalAcross(
    z
      .object(eShape)
      .parse({paths: [...rungs, settle], code: idsOf(cls), save_as: name}),
    {},
  );
  return out.content.map(c => c.text).join('\n');
};

test('eval_across save_as saves one id list per rung and prints the counts', async () => {
  const t = await saveAcross('leakItems', 'LeakItemFixture');
  // The rung where the code found no instance is an empty list: 0 there.
  assert.match(
    t,
    /\*\*Saved population `leakItems`: 0 → 40 → 80 → 120 → 120 node id\(s\)\*\* over 5 rung\(s\)/,
    t.slice(-1500),
  );
  assert.doesNotMatch(t, /Not saved on/);
  assert.match(t, /Pass `population: "leakItems"` to memlab_validate_finding/);
});

test('validate_finding gates a per-rung saved population on its own rungs', async () => {
  await saveAcross('leakItems2', 'LeakItemFixture');
  const out = await validate(
    z.object(vShape).parse({population: 'leakItems2', families}),
    {},
  );
  const t = out.content.map(c => c.text).join('\n');
  assert.equal(out.isError, undefined, t);
  assert.match(t, /## Leak gate: saved population `leakItems2`/);
  const r = out.structuredContent.rows[0];
  assert.deepEqual(r.series, [0, 40, 80, 120], t);
  assert.equal(r.settle, 120);
  assert.equal(out.structuredContent.verdict, 'PASS', t);
  const step = await saveAcross('stepItems', 'StepItemFixture');
  assert.match(step, /200 → 200 → 200 → 200/);
  const s = await validate(
    z.object(vShape).parse({population: 'saved:stepItems', families}),
    {},
  );
  assert.equal(s.structuredContent.verdict, 'FAIL');
  assert.match(s.content[0].text, /report it as (one-time|flat)/);
});

test('a rung with no node-id list leaves a gap: the gate reads the Shape as unknown', async () => {
  const code =
    "const ids = []; snapshot.nodes.forEach(n => { if (n.type === 'object' && n.name === 'LeakItemFixture') ids.push(n.id); }); result = helpers.rung.label === 'rung_02_c20' ? 'not ids' : {ids};";
  const saved = await evalAcross(
    z.object(eShape).parse({paths: [...rungs, settle], code, save_as: 'gappy'}),
    {},
  );
  const st = saved.content.map(c => c.text).join('\n');
  assert.match(st, /Not saved on `rung_02_c20\.heapsnapshot`/, st.slice(-1500));
  const out = await validate(
    z.object(vShape).parse({population: 'gappy', families}),
    {},
  );
  const t = out.content.map(c => c.text).join('\n');
  const r = out.structuredContent.rows[0];
  assert.deepEqual(r.series, [0, 40, 120], t);
  assert.equal(r.shape, 'unknown', t);
  assert.equal(out.structuredContent.verdict, 'FAIL', t);
  assert.match(t, /No node-id list on `rung_02_c20\.heapsnapshot`/);
});

test('a missing settle rung under a handle label is no settle reading, not a gap', async () => {
  const {getPopulation, savePopulationAcross} = await import(
    pathToFileURL(path.join(dist, 'result-handles.js')).href
  );
  const {savePopulationOf} = await import(
    pathToFileURL(path.join(dist, 'tools', 'eval-across.js')).href
  );
  await saveAcross('handleSettle', 'LeakItemFixture');
  const driven = getPopulation('handleSettle').rungs.slice(0, 4);
  const targets = [...driven, null].map((r, i) => ({
    label: `s${i} — ${path.basename(r?.file ?? settle)}`,
    path: r?.file ?? settle,
  }));
  const reply = savePopulationOf('handleSettle2', targets, [...driven, null]);
  assert.doesNotMatch(reply.join('\n'), /Shape as `unknown`/);
  assert.match(reply.join('\n'), /Not saved on the settle rung `s4`/);
  assert.deepEqual(getPopulation('handleSettle2').missingSettle, ['s4']);
  const out = await validate(
    z.object(vShape).parse({population: 'handleSettle2', families}),
    {},
  );
  const t = out.content.map(c => c.text).join('\n');
  const r = out.structuredContent.rows[0];
  assert.deepEqual(r.series, [0, 40, 80, 120], t);
  assert.notEqual(r.shape, 'unknown', t);
  assert.doesNotMatch(t, /Shape is `unknown`/);
  assert.match(t, /No node-id list on the settle rung `s4`/);
  // Saved without the settle mark, the same label reads as a driven gap.
  savePopulationAcross('handleSettle3', driven, ['s4']);
  const gap = await validate(
    z.object(vShape).parse({population: 'handleSettle3', families}),
    {},
  );
  assert.equal(gap.structuredContent.rows[0].shape, 'unknown');
});

test('a saved population with two settle-named rungs gates the driven ones only', async () => {
  const early = path.join(dir, 'rung_98_settle.heapsnapshot');
  if (!fs.existsSync(early)) fs.copyFileSync(settle, early);
  await evalAcross(
    z.object(eShape).parse({
      paths: [...rungs, early, settle],
      code: idsOf('LeakItemFixture'),
      save_as: 'twoSettles',
    }),
    {},
  );
  const out = await validate(
    z.object(vShape).parse({population: 'twoSettles', families}),
    {},
  );
  const t = out.content.map(c => c.text).join('\n');
  const r = out.structuredContent.rows[0];
  assert.deepEqual(r.series, [0, 40, 80, 120], t);
  assert.equal(r.settle, 120);
  assert.equal(out.structuredContent.verdict, 'PASS', t);
  assert.match(
    t,
    /`rung_98_settle\.heapsnapshot` is neither a driven rung nor read/,
  );
});

test('an unsaved settle rung beside a saved one names the settle rung the gate reads', async () => {
  const early = path.join(dir, 'rung_98_settle.heapsnapshot');
  if (!fs.existsSync(early)) fs.copyFileSync(settle, early);
  const code =
    "const ids = []; snapshot.nodes.forEach(n => { if (n.type === 'object' && n.name === 'LeakItemFixture') ids.push(n.id); }); result = helpers.rung.label.includes('rung_98') ? 'not ids' : {ids};";
  const saved = await evalAcross(
    z.object(eShape).parse({
      paths: [...rungs, early, settle],
      code,
      save_as: 'oneSettleSaved',
    }),
    {},
  );
  const st = saved.content.map(c => c.text).join('\n');
  assert.match(
    st,
    /Not saved on the settle rung `rung_98_settle\.heapsnapshot`: the leak gate reads the saved settle rung `rung_99_settle\.heapsnapshot` instead\./,
    st.slice(-1500),
  );
  assert.doesNotMatch(st, /no settle reading/);
  const out = await validate(
    z.object(vShape).parse({population: 'oneSettleSaved', families}),
    {},
  );
  const t = out.content.map(c => c.text).join('\n');
  assert.equal(out.structuredContent.rows[0].settle, 120, t);
  assert.doesNotMatch(t, /no settle reading|save it again/);
  assert.match(
    t,
    /No node-id list on the settle rung `rung_98_settle\.heapsnapshot`; the gate reads the saved settle rung `rung_99_settle\.heapsnapshot` instead/,
  );
});

test('a saved name that is not a node-id list is refused with what is saved', async () => {
  const out = await evalAcross(
    z
      .object(eShape)
      .parse({paths: rungs.slice(0, 2), code: 'result = 1', save_as: 'notIds'}),
    {},
  );
  assert.match(
    out.content[0].text,
    /Not saved as "notIds": no rung's `result` was a list of node ids/,
  );
  const v = await validate(
    z.object(vShape).parse({population: 'saved:notIds'}),
    {},
  );
  assert.equal(v.isError, true);
  assert.match(
    v.content[0].text,
    /No saved result named "notIds"\. Saved: .*leakItems/,
  );
});

const {registerCounterevidence} = await import(
  pathToFileURL(path.join(dist, 'tools', 'counterevidence.js')).href
);
let cShape;
let counter;
registerCounterevidence({
  tool: (...a) => {
    cShape = a[2];
    counter = a.at(-1);
  },
});
const counterOf = async args => {
  const out = await counter(
    z.object(cShape).parse({paths: [...rungs, settle], families, ...args}),
    {},
  );
  return {out, text: out.content.map(c => c.text).join('\n')};
};

test('counterevidence ranks a plateau first for a step population', async () => {
  const {out, text: t} = await counterOf({
    key: 'StepItemFixture',
    kind: 'class',
  });
  assert.equal(out.isError, undefined, t);
  const r = out.structuredContent.rows[0];
  assert.equal(r.counterevidence[0].id, 'plateau', t);
  assert.equal(r.counterevidence[0].strength, 'strong');
  assert.match(t, /\*\*Strongest: Shape `step→flat`/);
});

test('counterevidence names the drain, the family and the missing numbers', async () => {
  const gone = await counterOf({key: 'TransientItemFixture'});
  assert.equal(
    gone.out.structuredContent.rows[0].counterevidence[0].id,
    'drains_at_settle',
    gone.text,
  );
  const traced = await counterOf({population: 'class:TracedItemFixture'});
  const ids = traced.out.structuredContent.rows[0].counterevidence.map(
    c => c.id,
  );
  assert.ok(ids.includes('known_family'), traced.text);
  const leak = await counterOf({key: 'LeakItemFixture'});
  const c = leak.out.structuredContent.rows[0];
  assert.equal(c.gate, 'PASS');
  // Only weak reasons against a PASS on this capture.
  assert.ok(
    c.counterevidence.every(x => x.strength === 'weak'),
    leak.text,
  );
  assert.ok(c.counterevidence.some(x => x.id === 'numbers_not_captured'));
});

test('counterevidence takes a saved population', async () => {
  const {out, text: t} = await counterOf({population: 'leakItems'});
  assert.equal(out.isError, undefined, t);
  assert.match(t, /saved:leakItems/);
  assert.equal(out.structuredContent.rows[0].gate, 'PASS');
});

test('the census cache holds a ladder longer than its default size', async () => {
  const {shouldAutoJob} = await import(
    pathToFileURL(path.join(dist, 'auto-job.js')).href
  );
  const long = fs.mkdtempSync(path.join(os.tmpdir(), 'verdict-long-'));
  const items = [];
  globalThis.__verdictLongFixture = items;
  const files = [];
  for (let i = 0; i < 13; i++) {
    for (let k = 0; k < 10; k++) items.push(new LeakItemFixture());
    files.push(
      v8.writeHeapSnapshot(
        path.join(
          long,
          i < 12
            ? `rung_${String(i).padStart(2, '0')}_c${i * 10}.heapsnapshot`
            : 'rung_99_settle.heapsnapshot',
        ),
      ),
    );
  }
  delete globalThis.__verdictLongFixture;
  const out = await handler(z.object(shape).parse({paths: files, top: 5}), {});
  assert.notEqual(out.isError, true);
  // A validate_finding over the same 13 rungs right after parses and scans
  // none of them.
  const est = shouldAutoJob('memlab_validate_finding', {
    paths: files,
    key: 'LeakItemFixture',
    background: true,
  });
  assert.equal(est.toParse, 0, JSON.stringify(est));
  assert.equal(est.scanMs, 0, JSON.stringify(est));
  fs.rmSync(long, {recursive: true, force: true});
});
