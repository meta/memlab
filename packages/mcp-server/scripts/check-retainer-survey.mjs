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
 * Unit tests for the retainer survey: `memlab_trace_all` with
 * `sample_order: "newest"` (tools/trace-all.ts), `n` / `sample` read as
 * `sample_target` (param-aliases.ts), and `memlab_retainer_summary` on one
 * listed id pointing at the survey instead of claiming a single root cause;
 * `class_name` in trace_all and `memlab_what_if` selecting instances only,
 * not the constructor, prototype, code or string named after the class;
 * `sample_strategy: "newest"` in retainer_summary, the sample_order /
 * sample_strategy names read as each other, and memlab_cohort_owners taking
 * `class_name` / `limit`; a compact retainer_summary pattern always printing
 * its last hops; retainer_trace on a scope listing its variables by size.
 *
 *   npm run build-pkg && node scripts/check-retainer-survey.mjs
 *
 * Runs against the BUILT dist/, on a heap snapshot of this process.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'trace-all.js'))) {
  console.error('check-retainer-survey: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerTraceAll, newestNodes, cohortIdRange} =
  await load('tools/trace-all.js');
const {registerRetainerSummary, formatTraceChain, formatTraceChainCompact} =
  await load('tools/retainer-summary.js');
const {registerWhatIf} = await load('tools/what-if.js');
const {registerCohortOwners} = await load('tools/cohort-owners.js');
const {registerRetainerTrace} = await load('tools/retainer-trace.js');
const {translateAliases} = await load('param-aliases.js');
const {capEdgeName, EDGE_NAME_MAX} = await load('utils.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

function handlerOf(register) {
  let handler;
  let shape;
  register({
    tool: (_name, _description, schema, cb) => {
      shape = schema;
      handler = cb;
    },
  });
  return {handler, shape};
}
const textOf = r => r.content.map(c => c.text ?? '').join('\n');

class SurveyItemFixture {
  constructor(i) {
    this.i = i;
  }
}
// 60 old instances in one holder, then 20 newer ones in another (the class
// prototype and constructor share the name, so the population is a few more).
// Heap-object ids are handed out when the profiler first sees an object, so a
// first snapshot before the newer ones exist gives the old ones lower ids, as
// a ladder's earlier rungs do.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retainer-survey-'));
const holders = {
  surveyOldList: Array.from({length: 60}, (_, i) => new SurveyItemFixture(i)),
};
globalThis.surveyHoldersFixture = holders;
fs.unlinkSync(v8.writeHeapSnapshot(path.join(dir, 'first.heapsnapshot')));
holders.surveyNewMap = new Map(
  Array.from({length: 20}, (_, i) => [i, new SurveyItemFixture(100 + i)]),
);
// Four lists that share every hop but the last two, for the compact tail.
class TailItemFixture {
  constructor(i) {
    this.i = i;
  }
}
const tailLeaf = {};
for (const k of ['alpha', 'beta', 'gamma', 'delta']) {
  tailLeaf[k] = Array.from({length: 8}, (_, i) => new TailItemFixture(i));
}
globalThis.tailHolderFixture = {a: {b: {c: {d: {e: {f: {g: tailLeaf}}}}}}};
// A scope whose largest variable is a cache, for retainer_trace on a Context.
globalThis.scopeFixtureFn = (() => {
  const assessmentCacheFixture = Array.from({length: 5000}, (_, i) => ({i}));
  const smallFixtureVar = [1, 2, 3];
  return () => assessmentCacheFixture.length + smallFixtureVar.length;
})();
const file = v8.writeHeapSnapshot(path.join(dir, 's.heapsnapshot'));

const trace = handlerOf(registerTraceAll);
const whatIf = handlerOf(registerWhatIf);
const summary = handlerOf(registerRetainerSummary);
const cohort = handlerOf(registerCohortOwners);
const retainerTrace = handlerOf(registerRetainerTrace);
const defaults = {
  framework_filter: true,
  limit: 8,
  exact_bytes: false,
  max_trace: 200000,
  exclude_dev: true,
};

test('newestNodes takes the highest odd ids first', () => {
  const ns = [5, 2, 9, 7, 4, 11].map(id => ({id}));
  assert.deepEqual(
    newestNodes(ns, 3).map(n => n.id),
    [11, 9, 7],
  );
  assert.deepEqual(
    newestNodes(ns, 5).map(n => n.id),
    [11, 9, 7, 5, 4],
  );
  // A cohort filled with even ids is not one descending list.
  assert.equal(
    cohortIdRange(
      newestNodes(
        [7, 5, 100, 2].map(id => ({id})),
        3,
      ),
    ),
    'ids @5–@7, plus 1 even-id node(s), which have no age',
  );
  assert.equal(cohortIdRange(newestNodes(ns, 3)), 'ids @7–@11');
});

test('sample_order newest surveys the newest cohort; spread sees both holders', async () => {
  await withSnapshotAt(file, async () => {
    const newest = textOf(
      await trace.handler({
        ...defaults,
        class_name: 'SurveyItemFixture',
        sample_target: 20,
        sample_order: 'newest',
      }),
    );
    assert.match(newest, /_Newest 20 of \d+ by heap-object id/);
    assert.match(
      newest,
      /\*\*20 of \d+ traced\*\* into \*\*1 distinct path\*\*/,
    );
    assert.match(newest, /surveyNewMap/);
    assert.doesNotMatch(newest, /surveyOldList/);
    const spread = textOf(
      await trace.handler({
        ...defaults,
        class_name: 'SurveyItemFixture',
        sample_target: 20,
        sample_order: 'spread',
      }),
    );
    assert.match(spread, /_Stratified sample: 20 of \d+/);
    assert.match(spread, /\*\*\d+ distinct paths\*\*/);
    assert.match(spread, /surveyNewMap/);
    assert.match(spread, /surveyOldList/);
  });
});

test('n and sample are read as sample_target on trace_all only', () => {
  const r = translateAliases({class_name: 'X', n: 50}, trace.shape);
  assert.equal(r.args.sample_target, 50);
  assert.equal(r.args.n, undefined);
  const s = translateAliases({class_name: 'X', sample: 7}, trace.shape);
  assert.equal(s.args.sample_target, 7);
  // retainer_summary declares `sample` itself: left alone.
  const own = translateAliases({class_name: 'X', sample: 7}, summary.shape);
  assert.equal(own?.args?.sample ?? 7, 7);
  assert.equal(own?.args?.sample_target, undefined);
});

test('retainer_summary on one listed id points at the survey', async () => {
  await withSnapshotAt(file, async snap => {
    let id = null;
    snap.nodes.forEach(n => {
      if (id == null && n.name === 'SurveyItemFixture') id = n.id;
    });
    const text = textOf(
      await summary.handler({node_ids: [id], framework_filter: true}),
    );
    assert.match(text, /1 listed instance, one retainer path/);
    assert.match(
      text,
      /memlab_trace_all\(\{class_name: "SurveyItemFixture", sample_target: 200, sample_order: "newest"\}\)/,
    );
    assert.doesNotMatch(text, /single root cause/);
  });
});

test('class_name selects the instances, not what V8 names after the class', async () => {
  await withSnapshotAt(file, async () => {
    const traced = textOf(
      await trace.handler({...defaults, class_name: 'SurveyItemFixture'}),
    );
    assert.match(traced, /\*\*80 of 80 traced\*\*/, traced);
    assert.doesNotMatch(traced, /awaiting collection/, traced);
    const freed = textOf(
      await whatIf.handler({
        class_name: 'SurveyItemFixture',
        breakdown: true,
        limit: 12,
        cascade: false,
      }),
    );
    assert.match(freed, /- Population: 80 object\(s\)/, freed);
  });
});

test('retainer_summary sample_strategy newest samples the newest cohort', async () => {
  await withSnapshotAt(file, async () => {
    const text = textOf(
      await summary.handler({
        class_name: 'SurveyItemFixture',
        sample: 10,
        sample_strategy: 'newest',
        framework_filter: false,
        exclude_dev: true,
      }),
    );
    assert.match(text, /surveyNewMap/, text);
    assert.doesNotMatch(text, /surveyOldList/, text);
  });
});

test('sample_order and sample_strategy are read as each other, with the same values', () => {
  const onSummary = translateAliases(
    {class_name: 'X', sample_order: 'newest'},
    summary.shape,
  );
  assert.equal(onSummary.args.sample_strategy, 'newest');
  assert.equal(onSummary.args.sample_order, undefined);
  assert.equal(summary.shape.sample_strategy.safeParse('spread').success, true);
  const onTrace = translateAliases(
    {class_name: 'X', sample_strategy: 'newest'},
    trace.shape,
  );
  assert.equal(onTrace.args.sample_order, 'newest');
  assert.equal(trace.shape.sample_order.safeParse('stratified').success, true);
});

test('cohort_owners reads class_name as classes and limit as n', () => {
  const r = translateAliases({class_name: 'Foo', limit: 50}, cohort.shape);
  assert.deepEqual(r.args.classes, ['Foo']);
  assert.equal(r.args.n, 50);
  assert.equal(r.args.class_name, undefined);
  assert.equal(r.args.limit, undefined);
  // A tool that declares class_name keeps it.
  const own = translateAliases({class_name: 'Foo', limit: 5}, summary.shape);
  assert.equal(own.args.class_name, 'Foo');
  assert.equal(own.args.classes, undefined);
});

test('compact retainer_summary prints the tail of a pattern whose line is elided', async () => {
  await withSnapshotAt(file, async () => {
    const text = textOf(
      await summary.handler({
        class_name: 'TailItemFixture',
        sample: 32,
        sample_strategy: 'stratified',
        compact: true,
        framework_filter: true,
        exclude_dev: true,
      }),
    );
    assert.match(
      text,
      /_Same as Pattern 1 for its first \d+ steps, then:_/,
      text,
    );
    const tails = text.match(
      /Tail \(last 6 hops\): … → Object\.e → Object\.f → Object\.g → Object\.(alpha|beta|gamma|delta) → Array\.\d+ → TailItemFixture/g,
    );
    assert.equal(tails?.length, 3, text);
    // A line printed whole needs no tail.
    const first = text.split('### Pattern 2')[0];
    assert.doesNotMatch(first, /Tail \(last/, text);
  });
});

test('trace_all format compact: one line per path, shared heads named, no table', async () => {
  await withSnapshotAt(file, async () => {
    const args = {...defaults, class_name: 'TailItemFixture'};
    const full = textOf(await trace.handler(args));
    const text = textOf(await trace.handler({...args, format: 'compact'}));
    assert.doesNotMatch(text, /\| # \| Objects/, text);
    assert.doesNotMatch(text, /### Path/, text);
    const rows = text.match(/^\*\*#\d+\*\* ×8 \(25\.0%\): .* · e\.g\. @\d+$/gm);
    assert.equal(rows?.length, 4, text);
    assert.match(rows[0], /Object\.g → Object\.(alpha|beta|gamma|delta) → /);
    assert.match(
      rows[1],
      /= #1 for \d+ hops, then … → Object\.g → Object\.(alpha|beta|gamma|delta) → /,
    );
    assert.ok(text.length < full.length, `${text.length} vs ${full.length}`);
  });
});

test('retainer_summary format is read as compact', async () => {
  await withSnapshotAt(file, async () => {
    const args = {
      class_name: 'TailItemFixture',
      sample: 32,
      sample_strategy: 'stratified',
      framework_filter: true,
      exclude_dev: true,
    };
    const viaFlag = textOf(await summary.handler({...args, compact: true}));
    const viaFormat = textOf(
      await summary.handler({...args, compact: false, format: 'compact'}),
    );
    assert.equal(viaFormat, viaFlag);
    const full = textOf(
      await summary.handler({...args, compact: true, format: 'full'}),
    );
    assert.doesNotMatch(full, /Tail \(last/);
  });
});

test('capEdgeName clips the middle and keeps both ends', () => {
  const pair =
    'part of key (Object @11) -> value (Array @12) pair in WeakMap (table @13)';
  const clipped = capEdgeName(pair);
  assert.equal(clipped.length, EDGE_NAME_MAX);
  assert.ok(clipped.startsWith('part of key'), clipped);
  assert.ok(clipped.endsWith('WeakMap (table @13)'), clipped);
  assert.equal(capEdgeName('short'), 'short');
});

test('a long edge name is clipped on a path line', () => {
  const long = `cacheKey:${'x'.repeat(120)}`;
  const steps = [
    {name: 'Object', type: 'object', edgeName: long},
    {name: 'ItemFixture', type: 'object'},
  ];
  for (const line of [
    formatTraceChain(steps),
    formatTraceChainCompact(steps, false),
  ]) {
    assert.ok(!line.includes(long), line);
    assert.match(line, /cacheKey:x+…x+ ?(-->|→) ItemFixture/, line);
    assert.ok(line.length < 100, line);
  }
});

test('retainer_trace on a scope lists its variables by retained size', async () => {
  await withSnapshotAt(file, async snap => {
    let ctx = null;
    snap.nodes.forEach(n => {
      if (ctx != null || n.name !== 'system / Context') return;
      for (const e of n.references) {
        if (String(e.name_or_index) === 'assessmentCacheFixture') ctx = n;
      }
    });
    assert.ok(ctx != null);
    const r = await retainerTrace.handler({
      node_id: ctx.id,
      mode: 'shortest',
      max_nodes: 200,
      max_siblings: 5,
      expand: false,
      exclude_dev: true,
    });
    const text = textOf(r);
    assert.match(
      text,
      /\*\*@\d+ is a scope \(`system \/ Context`\); its variables by retained size:\*\* `assessmentCacheFixture` → [\d.]+ KB \(@\d+ Array\), `smallFixtureVar` → /,
      text,
    );
    assert.equal(
      r.structuredContent.context_variables[0].variable,
      'assessmentCacheFixture',
    );
  });
});
