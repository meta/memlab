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
 * A `memlab_detached_dom` census that runs out of budget keeps its work
 * (tools/detached-dom.ts): the groups or nodes found so far, the fraction of
 * the heap scanned, and a PARTIAL label saying it is a lower bound. An
 * explicit `timeout_ms` is the budget of the whole call, so the ladder and
 * `baseline` paths no longer re-arm a fresh budget per rung. The plain
 * per-node sums, which double-count nested subtrees, print only with
 * `include_naive_sum` (or under their old names for `format: "json"`).
 *
 *   npm run build-pkg && node scripts/check-detached-partial.mjs
 *
 * Runs against the BUILT dist/, on hand-written browser heap snapshots.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import {writeDetachedSnapshot} from './fixtures/detached-snapshots.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'detached-dom.js'))) {
  console.error(
    'check-detached-partial: dist/tools/detached-dom.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerDetachedDom, budgetBanner} = await load('tools/detached-dom.js');
const {detachedTotals} = await load('tools/detached-totals.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const {beginAnalysisBudget, endAnalysisBudget, activeTimeoutMs_} =
  await load('analysis-budget.js');
const {z} = await import('zod');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'detached-partial-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

// The first island sits before 60,000 filler objects and the second after
// them, so a scan that stops at its first budget check (16,384 nodes) has
// seen one and not the other.
const big = writeDetachedSnapshot(path.join(dir, 'big.heapsnapshot'), {
  islands: [
    {nodes: 40, holder: 'EarlyPanelFixture'},
    {nodes: 80, holder: 'LatePanelFixture', fillerBefore: 60000},
  ],
  fillerAfter: 1000,
});
const rungs = [5, 10, 15].map((n, i) =>
  writeDetachedSnapshot(path.join(dir, `rung_0${i}.heapsnapshot`), {
    islands: [{nodes: n, holder: 'EarlyPanelFixture'}],
  }),
);

let shape;
let handler;
registerDetachedDom({
  tool: (...a) => {
    shape = a[2];
    handler = a.at(-1);
  },
});

// 30,000 detached nodes before 30,000 fillers: a census stopped at its
// second budget check has found more than one check's worth of nodes.
const wide = writeDetachedSnapshot(path.join(dir, 'wide.heapsnapshot'), {
  islands: [{nodes: 30000, holder: 'WidePanelFixture'}],
  fillerAfter: 30000,
});
// One island held only through a dev global, 600 objects down: its dominator
// walk is cut short, so its deduped size is an upper bound.
const deep = writeDetachedSnapshot(path.join(dir, 'deep.heapsnapshot'), {
  islands: [
    {nodes: 5, holder: 'ProdPanelFixture'},
    {
      nodes: 5,
      holder: 'DevHookFixture',
      globalEdge: '__REACT_DEVTOOLS_GLOBAL_HOOK__',
      chain: 600,
    },
  ],
});
// A few production nodes and many inside a detached browsing context: the
// pinned-set dedup runs long after the production one has finished.
const ctx = writeDetachedSnapshot(path.join(dir, 'ctx.heapsnapshot'), {
  islands: [
    {nodes: 5, holder: 'ProdPanelFixture'},
    {nodes: 40000, holder: 'Detached Window', byRoot: true},
  ],
});

// A wide nested island (large per-node sum, small deduped size) and one
// big flat node (equal sum and deduped size): the rank must follow the
// deduped figure, the one the table shows.
const ranked = writeDetachedSnapshot(path.join(dir, 'ranked.heapsnapshot'), {
  islands: [
    {nodes: 40, holder: 'NestedPanelFixture', self: 100},
    {nodes: 1, holder: 'FlatPanelFixture', self: 6000},
  ],
});

async function call(args, {file = big, budgetMs = 0} = {}) {
  const run = async () => {
    // What the guardrail does before every call.
    beginAnalysisBudget(budgetMs);
    try {
      const r = await handler(z.object(shape).parse(args), {});
      return {
        text: r.content.map(c => c.text).join('\n'),
        isError: r.isError === true,
        timeoutAfter: activeTimeoutMs_(),
      };
    } finally {
      endAnalysisBudget();
    }
  };
  return file != null ? withSnapshotAt(file, run) : run();
}

/**
 * Run `fn` on a clock that jumps 5 ms at every read, so each budget check
 * trips at its first sample, after exactly 16,384 nodes.
 */
async function onFastClock(fn) {
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + (skew += 5);
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

test('a full census is not labelled partial', async () => {
  const {text, isError} = await call({group_by: 'dominator'});
  assert.equal(isError, false, text);
  assert.doesNotMatch(text, /PARTIAL/);
  assert.match(text, /^\*\*Actionable/m);
  assert.match(text, /EarlyPanelFixture/);
  assert.match(text, /LatePanelFixture/);
});

test('a grouped census that runs out returns the groups found so far, labelled PARTIAL', async () => {
  const {text, isError} = await onFastClock(() =>
    call(
      {group_by: 'dominator', classify_dev_only: false, timeout_ms: 8},
      {budgetMs: 8},
    ),
  );
  assert.equal(isError, false, text);
  assert.doesNotMatch(text, /No complete result/);
  assert.match(
    text,
    /\*\*PARTIAL — a lower bound, not the total\.\*\* The census ran out of its \d+ ms budget after scanning 16,38\d of 61,\d{3} nodes \(26\.\d%\)/,
  );
  assert.match(text, /EarlyPanelFixture/, 'the island scanned is reported');
  assert.doesNotMatch(text, /LatePanelFixture/, 'the one past the stop is not');
  assert.match(text, /40 total nodes/);
  // A digest lifts the headline without the banner, so it says so itself.
  assert.match(text, /^\*\*PARTIAL, at least — Actionable/m);
});

test('a flat census that runs out lists the nodes found so far', async () => {
  const {text, isError} = await onFastClock(() =>
    call({classify_dev_only: false, timeout_ms: 8, limit: 5}, {budgetMs: 8}),
  );
  assert.equal(isError, false, text);
  assert.match(text, /PARTIAL — a lower bound, not the total/);
  assert.match(
    text,
    /\*\*Detached DOM nodes\*\* \(5 of 40 found, largest retained first\)/,
  );
  const ids = await onFastClock(() =>
    call(
      {classify_dev_only: false, timeout_ms: 8, output_mode: 'ids'},
      {budgetMs: 8},
    ),
  );
  assert.match(ids.text, /Detached DOM node IDs \(20 of 40 found/);
});

/**
 * Run `fn` on a clock that ticks 1 ms per read for the first `n` reads and
 * then 1,000 s per read, so every budget checked after read `n` has run out.
 */
async function onClockBreakingAt(n, fn) {
  const realNow = Date.now;
  let reads = 0;
  Date.now = () => 1e12 + (++reads <= n ? reads : n + (reads - n) * 1e6);
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

test('a flat census whose report runs out still lists the nodes found so far', async () => {
  // Which read the clock breaks at decides where the scan stops; some stop
  // the census past its first check, so the report has too many nodes to
  // dedupe in what is left.
  let reportCut = 0;
  for (let n = 1; n <= 30; n++) {
    const {text, isError} = await onClockBreakingAt(n, () =>
      call(
        {classify_dev_only: false, timeout_ms: 60000, limit: 3},
        {file: wide, budgetMs: 60000},
      ),
    );
    assert.equal(isError, false, `clock break at read ${n}: ${text}`);
    if (/The report itself ran out of budget/.test(text)) {
      reportCut++;
      assert.match(text, /PARTIAL — a lower bound, not the total/);
      assert.match(text, /\*\*Detached DOM nodes\*\* \(3 of [\d,]+ found/);
    }
  }
  assert.ok(reportCut > 0, 'no clock break cut the report');
});

test("a baseline read that runs out names its share and the call's timeout_ms", async () => {
  const realNow = Date.now;
  let t = 1e12;
  Date.now = () => (t += 30000);
  let r;
  try {
    r = await call(
      {group_by: 'element', baseline: big, timeout_ms: 120000},
      {budgetMs: 120000},
    );
  } finally {
    Date.now = realNow;
  }
  assert.match(
    r.text,
    /the `baseline` comparison \(ran out of its \d+s share of the call's 120s `timeout_ms` reading it\)/,
    r.text,
  );
});

test('a dominator walk cut short prints its dev-only figure as an upper bound', async () => {
  const grouped = await call({group_by: 'dominator'}, {file: deep});
  assert.equal(grouped.isError, false, grouped.text);
  assert.match(
    grouped.text,
    /⚠ \*\*≤ [\d.]+ K?B \(dominator-deduped\) of this detached DOM is retained ONLY via dev/,
    grouped.text,
  );
  const flat = await call({}, {file: deep});
  assert.match(
    flat.text,
    /^- also pinned, but only through dev roots .*: 5 nodes, ≤ [\d.]+ K?B$/m,
    flat.text,
  );
});

test('detached totals: a cut pinned-set dedup leaves the production figure complete', async () => {
  const full = await withSnapshotAt(ctx, s => detachedTotals(s));
  assert.equal(full.productionCount, 5);
  assert.ok(full.dedupedPinned > full.production);
  let pinnedCut = 0;
  for (let n = 1; n <= 40; n++) {
    const t = await onClockBreakingAt(n, () =>
      withSnapshotAt(ctx, s => {
        beginAnalysisBudget(60000);
        try {
          return detachedTotals(s, {partial: true});
        } catch (e) {
          return null;
        } finally {
          endAnalysisBudget();
        }
      }),
    );
    const cut = t?.partial ?? t?.pinnedPartial;
    if (cut == null) continue;
    if (cut.of === full.pinned) {
      pinnedCut++;
      assert.equal(t.partial, undefined, JSON.stringify(t));
      assert.equal(t.production, full.production);
      assert.ok(t.pinnedPartial.done < t.pinnedPartial.of);
    } else {
      assert.equal(t.partial.of, t.productionCount, JSON.stringify(t));
    }
  }
  assert.ok(pinnedCut > 0, 'no clock break cut only the pinned-set dedup');
});

test('a dev-only pass that runs out is skipped and said so, and the census still runs', async () => {
  const {text, isError} = await onFastClock(() =>
    call({group_by: 'element', timeout_ms: 8}, {budgetMs: 8}),
  );
  assert.equal(isError, false, text);
  assert.match(text, /\*\*Skipped to stay within the budget:\*\*/);
});

test('an explicit timeout_ms governs the ladder: no fresh budget per rung', async () => {
  const explicit = await call(
    {paths: rungs, timeout_ms: 123456},
    {file: null, budgetMs: 123456},
  );
  assert.equal(explicit.isError, false, explicit.text);
  assert.match(explicit.text, /Detached DOM across the ladder/);
  assert.equal(explicit.timeoutAfter, 123456);
  // Without one, each rung still gets a budget sized to its file.
  const scaled = await call({paths: rungs}, {file: null, budgetMs: 90000});
  assert.equal(scaled.timeoutAfter, 60000);
});

test('an explicit timeout_ms governs the baseline read too', async () => {
  const r = await call(
    {group_by: 'dominator', baseline: rungs[0], timeout_ms: 123456},
    {budgetMs: 123456},
  );
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /detached node\(s\) at the baseline/);
  // Still the call's own deadline, not the 60 s a baseline rung of this size
  // is given without `timeout_ms`.
  assert.ok(
    r.timeoutAfter > 100000 && r.timeoutAfter <= 123456,
    String(r.timeoutAfter),
  );
});

test('a partial census is not compared with a full baseline', async () => {
  let compared = 0;
  for (let n = 1; n <= 40; n++) {
    const {text, isError} = await onClockBreakingAt(n, () =>
      call(
        {
          group_by: 'dominator',
          baseline: rungs[0],
          classify_dev_only: false,
          timeout_ms: 60000,
        },
        {budgetMs: 60000},
      ),
    );
    assert.equal(isError, false, `clock break at read ${n}: ${text}`);
    if (!/PARTIAL — a lower bound/.test(text)) continue;
    if (/reading it\), so no group is compared/.test(text)) continue;
    compared++;
    assert.doesNotMatch(text, /Δ since|at the baseline,/, text);
    assert.match(
      text,
      /the `baseline` comparison \(the census is partial: groups past where it stopped would read as shrunk\)/,
      text,
    );
  }
  assert.ok(
    compared > 0,
    'no clock break read the baseline but cut the census',
  );
});

test('groups are ranked by the deduped size the table shows', async () => {
  const {text, isError} = await call(
    {group_by: 'dominator', limit: 1},
    {file: ranked},
  );
  assert.equal(isError, false, text);
  const row = text.split('\n').find(l => /^\| (?!-|Dominator)/.test(l));
  assert.match(row ?? '', /^\| FlatPanelFixture .* 5\.9 KB \|/, text);
});

test('the double-counted sums are hidden by default; the deduped figures stay', async () => {
  for (const args of [{group_by: 'dominator'}, {group_by: 'element'}, {}]) {
    const {text, isError} = await call(args);
    assert.equal(isError, false, text);
    assert.match(
      text,
      /^\*\*Actionable .* reclaimable\*\* \(dominator-deduped\)/m,
    );
    assert.doesNotMatch(text, /sum over all pinned/, JSON.stringify(args));
    assert.doesNotMatch(text, /summed retained|total retained/i);
    assert.doesNotMatch(text, /% of Detached/);
    if (args.group_by != null) assert.match(text, /\| Deduped Retained \|/);
  }
});

test('include_naive_sum prints the sums, each labelled double-counted', async () => {
  const {text} = await call({group_by: 'element', include_naive_sum: true});
  assert.match(
    text,
    /^- sum over all pinned nodes \(double-counted; do not quote\): /m,
  );
  assert.match(
    text,
    /total nodes, [\d.]+ KB summed retained \(double-counted; do not quote\)/,
  );
  assert.match(
    text,
    /\| Total Retained \(double-counted; do not quote\) \| % of Detached \|/,
  );
  assert.match(
    text,
    /_\*\*Total Retained\*\* and \*\*% of Detached\*\* are plain sums/,
  );
  const flat = await call({include_naive_sum: true});
  assert.match(flat.text, /sum over all pinned nodes \(double-counted/);
});

test('format: "json" keeps the summed columns under their old names', async () => {
  const {text} = await call({group_by: 'dominator', format: 'json'});
  assert.match(
    text,
    /\| Deduped Retained \| Total Retained \| % of Detached \|/,
  );
  assert.match(
    text,
    /plain sums over the group \(double-counted; do not quote\)/,
  );
});

test('the banner says partial, how much was scanned, and what was skipped', () => {
  assert.deepEqual(
    budgetBanner({
      partial: false,
      scanned: 10,
      totalNodes: 10,
      budgetMs: 90000,
      skipped: [],
    }),
    [],
  );
  const lines = budgetBanner({
    partial: true,
    scanned: 250,
    totalNodes: 1000,
    budgetMs: 90000,
    skipped: ['x'],
  });
  assert.match(lines[0], /PARTIAL — a lower bound, not the total/);
  assert.match(
    lines[0],
    /90s budget after scanning 250 of 1,000 nodes \(25\.0%\)/,
  );
  assert.match(lines[1], /Skipped to stay within the budget:\*\* x\./);
});
