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
 * Unit tests for hypotheses in `memlab_ladder_probe`: `metrics` values of
 * the form `{code, expect, cap?}`, the `grows` / `absent` / `present`
 * expectations, boolean results as 1 / 0, and the PASS / FAIL /
 * INCONCLUSIVE table, end to end over three heap snapshots of this process.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import {after, test} from 'node:test';
import os from 'os';
import path from 'path';
import v8 from 'v8';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const probe = await load('tools/ladder-probe.js');
if (probe.hypothesisVerdict == null) {
  console.error(
    'check-ladder-hypotheses: dist/tools/ladder-probe.js has no hypothesisVerdict; build first.',
  );
  process.exit(1);
}
const {extractNumber, hypothesisVerdict, registerLadderProbe} = probe;
const {judgeExpectation} = await load('probe-sets.js');
const {z} = await import('zod');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-hypo-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

class TrackedSourceFixture {
  constructor(i) {
    this.i = [i];
  }
}
const trackedSubscribers = new Set();
// A function created per item: its name is carried only by closures.
const closureHandlers = [];
const singleStartHandlers = [];
const delayedInstances = [];
class DelayedClassFixture {}
globalThis.__trackedKeep = () =>
  trackedSubscribers.size +
  closureHandlers.length +
  singleStartHandlers.length +
  delayedInstances.length +
  DelayedClassFixture.name.length;
// Written while the module loads, before any test has parsed a snapshot
// into this heap, so the three rungs stay small enough to walk quickly.
const classHypFiles = [0, 1, 2].map(i => {
  while (delayedInstances.length < i * 20) {
    delayedInstances.push(new DelayedClassFixture());
  }
  while (singleStartHandlers.length < 1 + i * 20) {
    const slot = singleStartHandlers.length;
    singleStartHandlers.push(function singleStartHandlerFixture() {
      return slot;
    });
  }
  while (trackedSubscribers.size < 20 + i * 20) {
    const src = new TrackedSourceFixture(trackedSubscribers.size);
    trackedSubscribers.add(() => src.i);
    closureHandlers.push(function closureOnlyHandlerFixture() {
      return src.i;
    });
  }
  return v8.writeHeapSnapshot(path.join(tmp, `class_hyp_${i}.heapsnapshot`));
});

test('grows / absent / present expectations', () => {
  assert.match(judgeExpectation([1, 3, 7], 'grows'), /^OK \(grows: \+6/);
  assert.match(
    judgeExpectation([1, 3, 3], 'grows'),
    /^VIOLATED \(expected grows, step 2 went 3 → 3\)$/,
  );
  assert.equal(
    judgeExpectation([0, 0, 0], 'absent'),
    'OK (absent: 0 at every rung)',
  );
  assert.match(
    judgeExpectation([0, 2, 0], 'absent'),
    /^VIOLATED \(expected absent, peaked at 2\)$/,
  );
  assert.equal(
    judgeExpectation([0, 0, 4], 'present'),
    'OK (present: 4 at the last rung)',
  );
  assert.match(judgeExpectation([3, 0], 'present'), /^VIOLATED/);
  // One readable rung is enough to say absent / present, not grows.
  assert.match(judgeExpectation([null, 0], 'absent'), /^OK/);
  // -1 (holder not found) at some rung is no verdict either way.
  assert.match(judgeExpectation([0, -1, 0], 'absent'), /^CANNOT JUDGE/);
  assert.match(judgeExpectation([3, 5, -1], 'present'), /^CANNOT JUDGE/);
  assert.match(judgeExpectation([-1, 5, 9], 'grows'), /^CANNOT JUDGE/);
  assert.match(judgeExpectation([5, -1, 9], 'grows'), /^CANNOT JUDGE/);
  assert.match(judgeExpectation([5, -1, 5], 'flat'), /^CANNOT JUDGE/);
  assert.match(judgeExpectation([5], 'grows'), /^CANNOT JUDGE/);
  assert.match(judgeExpectation([], 'present'), /^CANNOT JUDGE/);
  // Unchanged: flat and bounded.
  assert.equal(judgeExpectation([10, 10], 'flat'), 'OK (flat)');
  assert.match(judgeExpectation([1, 2, 3], 'bounded', 2), /^VIOLATED/);
});

test('a boolean result counts as 1 / 0', () => {
  assert.equal(extractNumber('true'), 1);
  assert.equal(extractNumber('false\n\n--- nodes_visited: 3'), 0);
  assert.equal(extractNumber('{"a": true}'), null);
});

test('PASS / FAIL / INCONCLUSIVE', () => {
  const ok = {rungErrors: 0, blind: false, notFound: false, allZero: false};
  assert.deepEqual(
    hypothesisVerdict('OK (grows: +4 over 1 step(s))', {...ok, lost: 1}),
    {verdict: 'INCONCLUSIVE', why: 'holder not found (-1) at 1 rung(s)'},
  );
  assert.deepEqual(hypothesisVerdict('OK (flat)', ok), {
    verdict: 'PASS',
    why: 'flat',
  });
  assert.equal(
    hypothesisVerdict('VIOLATED (expected flat, grew +3)', ok).verdict,
    'FAIL',
  );
  assert.equal(
    hypothesisVerdict('CANNOT JUDGE (fewer than 2 readable rungs)', ok).verdict,
    'INCONCLUSIVE',
  );
  assert.match(
    hypothesisVerdict('OK (flat)', {...ok, rungErrors: 1}).why,
    /1 rung\(s\) gave no reading/,
  );
  assert.equal(
    hypothesisVerdict('OK (absent: 0 at every rung)', {
      ...ok,
      allZero: true,
      blind: true,
    }).verdict,
    'INCONCLUSIVE',
  );
  assert.equal(
    hypothesisVerdict('OK (absent: 0 at every rung)', {...ok, allZero: true})
      .verdict,
    'PASS',
  );
  assert.equal(
    hypothesisVerdict('OK (flat)', {...ok, notFound: true}).verdict,
    'INCONCLUSIVE',
  );
});

function ladderProbe() {
  let shape = null;
  let handler = null;
  registerLadderProbe({
    tool: (...a) => {
      if (a[0] !== 'memlab_ladder_probe') return;
      shape = a.find((x, i) => i > 0 && x != null && typeof x === 'object');
      handler = a.at(-1);
    },
  });
  return {shape, handler};
}

test('metrics take {code, expect, cap}; an unknown expect is refused', () => {
  const {shape} = ladderProbe();
  const schema = z.object(shape);
  const parsed = schema.parse({
    paths: ['a', 'b'],
    metrics: {a: 'result = 1', b: {code: 'result = 2', expect: 'grows'}},
  });
  assert.deepEqual(parsed.metrics.b, {code: 'result = 2', expect: 'grows'});
  assert.throws(() =>
    schema.parse({
      paths: ['a'],
      metrics: {b: {code: 'x', expect: 'sometimes'}},
    }),
  );
});

class HypoItem {
  constructor(k) {
    this.k = k;
  }
}

test('end to end: one table over three rungs', async () => {
  const {shape, handler} = ladderProbe();
  globalThis.__hypoItems = [];
  const paths = [0, 1, 2].map(i => {
    for (let k = 0; k < 50; k++) globalThis.__hypoItems.push(new HypoItem(k));
    return v8.writeHeapSnapshot(
      path.join(tmp, `rung_0${i}_c${i * 10}.heapsnapshot`),
    );
  });
  const count = "result = helpers.byClass('HypoItem', {type: 'object'}).length";
  const res = await handler(
    z.object(shape).parse({
      paths,
      cycles_per_rung: [0, 10, 20],
      metrics: {
        items_grow: {code: count, expect: 'grows'},
        // `cap` is read only by `bounded`, so the table does not show it here.
        items_flat: {code: count, expect: 'flat', cap: 5},
        no_ghosts: {
          code: "result = helpers.byClass('NoSuchGhost').length",
          expect: 'absent',
        },
        items_present: {
          code: `${count.replace('result =', 'result = (')}) > 0`,
          expect: 'present',
        },
        broken: {code: 'result = notDefined.x', expect: 'flat'},
        plain: count,
      },
    }),
    {},
  );
  const text = res.content.map(c => c.text).join('\n');
  assert.ok(!res.isError, text);
  const table = text.slice(text.indexOf('### Hypotheses'));
  assert.ok(text.indexOf('### Hypotheses') < text.indexOf('### `items_grow`'));
  assert.match(
    table,
    /\| items_grow +\| grows +\| 50 → 100 → 150 +\| \*\*PASS\*\* grows/,
  );
  assert.match(
    table,
    /\| items_flat +\| flat +\| .* \| \*\*FAIL\*\* expected flat, grew \+100/,
  );
  // Its own section finds no holder (UNRESOLVABLE), so the 0 is no PASS.
  assert.match(
    table,
    /\| no_ghosts +\| absent +\| 0 → 0 → 0 +\| \*\*INCONCLUSIVE\*\* UNRESOLVABLE: the probe found no holder/,
  );
  assert.match(
    table,
    /\| items_present +\| present +\| 1 → 1 → 1 +\| \*\*PASS\*\*/,
  );
  assert.match(
    table,
    /\| broken +\| flat +\| \? → \? → \? +\| \*\*INCONCLUSIVE\*\* unmeasured/,
  );
  assert.doesNotMatch(table.split('\n\n**')[0], /\| plain /);
  // The UNRESOLVABLE rewrite lands in the all-zero metric's own section,
  // below the table spliced in above it.
  const section = name => {
    const at = text.indexOf(`### \`${name}\``);
    const next = text.indexOf('\n### ', at + 1);
    return text.slice(at, next < 0 ? undefined : next);
  };
  assert.match(section('no_ghosts'), /\*\*Verdict:\*\* UNRESOLVABLE/);
  assert.doesNotMatch(section('items_present'), /UNRESOLVABLE/);
  assert.match(
    text,
    /\*\*2 PASS \/ 1 FAIL \/ 2 INCONCLUSIVE\*\* of 5 hypothesis\(es\)/,
  );
});

test('an UNRESOLVABLE `code` metric does not overturn a `metrics` hypothesis of the same name', async () => {
  const {shape, handler} = ladderProbe();
  globalThis.__hypoItems = [];
  const paths = [0, 1, 2].map(i => {
    for (let k = 0; k < 50; k++) globalThis.__hypoItems.push(new HypoItem(k));
    return v8.writeHeapSnapshot(
      path.join(tmp, `same_name_0${i}_c${i * 10}.heapsnapshot`),
    );
  });
  const count = "result = helpers.byClass('HypoItem', {type: 'object'}).length";
  const res = await handler(
    z.object(shape).parse({
      paths,
      cycles_per_rung: [0, 10, 20],
      code: "result = helpers.byClass('NoSuchGhostTwin').length",
      metrics: {probe: {code: count, expect: 'grows'}},
    }),
    {},
  );
  const text = res.content.map(c => c.text).join('\n');
  assert.ok(!res.isError, text);
  assert.match(text, /\*\*UNRESOLVABLE — `probe`/);
  assert.match(
    text,
    /\| probe +\| grows +\| 50 → 100 → 150 +\| \*\*PASS\*\* grows/,
  );
  assert.match(
    text,
    /\*\*1 PASS \/ 0 FAIL \/ 0 INCONCLUSIVE\*\* of 1 hypothesis\(es\)/,
  );
});

test('rung tools default max_nodes to the graph-scaled budget, as eval_across does', async () => {
  const tools = [
    ['tools/eval-across.js', 'registerEvalAcross'],
    ['tools/ladder-probe.js', 'registerLadderProbe'],
    ['tools/replicate.js', 'registerReplicate'],
    ['tools/ab-compare.js', 'registerAbCompare'],
    ['tools/judges.js', 'registerJudges'],
    ['tools/calibrate-judges.js', 'registerCalibrateJudges'],
    ['tools/switch-matrix.js', 'registerSwitchMatrix'],
  ];
  for (const [file, fn] of tools) {
    const shapes = [];
    (await load(file))[fn]({
      tool: (...a) =>
        shapes.push(
          a.find((x, i) => i > 0 && x != null && typeof x === 'object'),
        ),
    });
    for (const shape of shapes) {
      assert.equal(shape.max_nodes.parse(undefined), undefined, fn);
    }
  }
});

test('when no metric has two usable rungs, the error carries each rung error', async () => {
  const {shape, handler} = ladderProbe();
  globalThis.__hypoItems = [];
  const paths = [0, 1].map(i => {
    for (let k = 0; k < 50; k++) globalThis.__hypoItems.push(new HypoItem(k));
    return v8.writeHeapSnapshot(
      path.join(tmp, `unusable_0${i}_c${i * 10}.heapsnapshot`),
    );
  });
  const res = await handler(
    z.object(shape).parse({
      paths,
      code: "result = helpers.byClass('HypoItem', {type: 'object'}).length > 75 ? missingOnLaterRung.x : 1",
    }),
    {},
  );
  const text = res.content.map(c => c.text).join('\n');
  assert.ok(res.isError, text);
  assert.match(text, /No metric produced two usable rungs/);
  assert.match(text, /unusable_01_c10[^\n]*missingOnLaterRung/);
});

const {registerHypothesis, classHypotheses} = await load('tools/hypothesis.js');

test('memlab_hypothesis class_name: generated predicates all compile', () => {
  const specs = classHypotheses('Some"Class');
  assert.equal(specs[0].expect, undefined);
  assert.ok(specs.length >= 7);
  for (const s of specs.slice(1)) assert.equal(s.expect, 'grows');
  for (const s of specs) {
    // eslint-disable-next-line no-new-func
    assert.doesNotThrow(() => new Function('node', `return ${s.predicate};`));
  }
});

async function classHypothesisText(className) {
  let shape;
  let handler;
  registerHypothesis({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const res = await handler(
    z.object(shape).parse({paths: classHypFiles, class_name: className}),
  );
  assert.ok(!res.isError, res.content.map(c => c.text ?? '').join('\n'));
  return res.content.map(c => c.text ?? '').join('\n');
}

function classPopulationRow(text, className) {
  return text.split('\n').find(l => l.startsWith(`| all ${className}`)) ?? '';
}

test('memlab_hypothesis class_name: a closure-only name counts its closures', async () => {
  const name = 'closureOnlyHandlerFixture';
  const text = await classHypothesisText(name);
  assert.match(
    classPopulationRow(text, name),
    /\| \+40 +\| ↑ every step/,
    text,
  );
  assert.match(text, /names only closures in the first rung/);
});

test('memlab_hypothesis class_name: later instances are counted instead of a constructor', async () => {
  const name = 'DelayedClassFixture';
  const text = await classHypothesisText(name);
  assert.match(
    classPopulationRow(text, name),
    /\| +0 +\| +20 +\| +40 +\|/,
    text,
  );
  assert.doesNotMatch(text, /names only closures in the first rung/);
});

test('memlab_hypothesis class_name: a closure population can start with one', async () => {
  const name = 'singleStartHandlerFixture';
  const text = await classHypothesisText(name);
  assert.match(
    classPopulationRow(text, name),
    /\| +1 +\| +21 +\| +41 +\|/,
    text,
  );
  assert.match(text, /names only closures in the first rung/);
});

test('memlab_hypothesis class_name: two classes never share a label', () => {
  const a = classHypotheses('AFixture').map(s => s.label);
  const b = classHypotheses('BFixture').map(s => s.label);
  assert.equal(new Set(a).size, a.length);
  assert.deepEqual(
    a.filter(l => b.includes(l)),
    [],
  );
});

test('memlab_hypothesis class_name: the subscriber-set row PASSes with an example id', async () => {
  const files = classHypFiles;
  let shape;
  let handler;
  registerHypothesis({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const res = await handler(
    z.object(shape).parse({paths: files, class_name: 'TrackedSourceFixture'}),
  );
  const text = res.content.map(c => c.text ?? '').join('\n');
  const row = label => text.split('\n').find(l => l.startsWith(`| ${label}`));
  assert.match(
    row('all TrackedSourceFixture') ?? '',
    /\| \+40 +\| ↑ every step/,
    text,
  );
  assert.match(
    row('captured by closures in a Set/Map') ?? '',
    /✅ PASS .*\| @\d+ +\|$/,
    text,
  );
  assert.match(row('a Map value or plain-Object') ?? '', /❌ FAIL.*\| — +\|$/);
  assert.match(row('captured by a timer or listener') ?? '', /❌ FAIL/);
  assert.match(text, /Example \(last rung\)/);
  const refused = await handler(
    z.object(shape).parse({paths: files, class_name: 'X', auto: true}),
  );
  assert.equal(refused.isError, true);
});
