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
 * Unit tests for `memlab_sweep` (tools/sweep.ts): the direct-holder mark of
 * a top-retained row, the residual call built from the leads, section
 * numbering, and the table-row split used by the ladder section.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'tools', 'sweep.js');
if (!fs.existsSync(built)) {
  console.error('check-sweep: dist/tools/sweep.js is missing; build first.');
  process.exit(1);
}
const sweep = await import(pathToFileURL(built).href);
const {directHolderMark, residualCall} = sweep;
const {ScanTimeoutError} = await import(
  pathToFileURL(path.join(here, '..', 'dist', 'analysis-budget.js')).href
);

const node = (id, name, type = 'object') => ({id, name, type});
const noModule = () => undefined;

test('a node dominated by the GC root is marked root', () => {
  assert.equal(directHolderMark(null, noModule), 'root');
  assert.equal(directHolderMark(node(1, '', 'synthetic'), noModule), 'root');
  assert.equal(directHolderMark(node(3, '(GC roots)'), noModule), 'root');
});

test('a global object and a module scope are named', () => {
  assert.equal(
    directHolderMark(node(10, 'Window / https://x.com'), noModule),
    'global',
  );
  assert.equal(
    directHolderMark(node(11, 'system / Context'), id =>
      id === 11 ? 'ConstUriUtils' : undefined,
    ),
    'module ConstUriUtils',
  );
  assert.equal(directHolderMark(node(12, 'Module'), noModule), 'module');
});

test('an ordinary owner is not marked', () => {
  assert.equal(directHolderMark(node(20, 'RelayModernStore'), noModule), '');
});

/** The entries of a residual call, parsed back. */
function entries(call) {
  const body = call.slice(call.indexOf('['), call.lastIndexOf(']') + 1);
  return JSON.parse(body);
}

test('no leads, no call', () => {
  assert.equal(residualCall([], 10), null);
});

test('sections take turns, largest first, top-retained rows last', () => {
  const leads = [
    {label: 'top big', bytes: 9e6, ids: [1], section: 1},
    {label: 'top small', bytes: 1e6, ids: [2], section: 1},
    {label: 'dead array', bytes: 1e5, ids: [3], section: 2},
    {label: 'dead map', bytes: 5e5, ids: [4], section: 2},
    {label: 'strings Object.src', bytes: 2e6, edge: 'Object.src', section: 3},
    {label: 'growth', bytes: 3e5, ids: [5], section: 11},
    {label: 'stale React ref', bytes: 2e5, ids: [6], section: 7},
    {label: 'async queue', bytes: 4e5, ids: [7], section: 10},
    // React lists are not cuts.
    {label: 'React list: Feed', bytes: 9e9, ids: [8], section: 8},
  ];
  const got = entries(residualCall(leads, 10)).map(e => e.label);
  assert.deepEqual(got, [
    'growth',
    'dead map',
    'stale React ref',
    'async queue',
    'strings Object.src',
    'top big',
    'dead array',
    'top small',
  ]);
});

test('an edge lead becomes an edge entry, ids a node_ids entry', () => {
  const call = residualCall(
    [
      {label: 'strings Object.src', bytes: 2, edge: 'Object.src', section: 3},
      {label: 'queue', bytes: 1, ids: [7], section: 10},
    ],
    10,
  );
  assert.deepEqual(entries(call), [
    {label: 'queue', node_ids: [7]},
    {label: 'strings Object.src', edge: 'Object.src'},
  ]);
  assert.match(call, /^memlab_residual\(\{explained: \[/);
});

test('the same node found twice is cut once; equal labels stay apart', () => {
  const call = residualCall(
    [
      {label: 'closure var a', bytes: 3, ids: [1], section: 2},
      {label: 'closure var timerQueue', bytes: 2, ids: [1], section: 4},
      {label: 'closure var a', bytes: 1, ids: [2], section: 2},
    ],
    10,
  );
  assert.deepEqual(entries(call), [
    {label: 'closure var a', node_ids: [1]},
    {label: 'closure var a #2', node_ids: [2]},
  ]);
});

test('the cap bounds the call, and quotes cannot break it', () => {
  const leads = Array.from({length: 30}, (_, i) => ({
    label: `say "x" ${i}`,
    bytes: 100 - i,
    ids: [i + 1],
    section: 2,
  }));
  const got = entries(residualCall(leads, 10));
  assert.equal(got.length, 10);
  assert.equal(got[0].label, "say 'x' 0");
});

test('every entry has a non-empty label, even for a nameless holder', () => {
  const got = entries(
    residualCall(
      [
        {label: '', bytes: 3, ids: [11], section: 2},
        {label: '   ', bytes: 2, edge: 'Object.src', section: 3},
        {label: undefined, bytes: 1, ids: [12, 13], section: 10},
      ],
      10,
    ),
  );
  assert.equal(got.length, 3);
  for (const e of got)
    assert.ok(typeof e.label === 'string' && e.label.length > 0);
  assert.deepEqual(got.map(e => e.label).sort(), [
    'Object.src',
    '§10 @12,@13',
    '§2 @11',
  ]);
});

test('fields of one record type fold into one row; counts are summed', () => {
  const {foldFields} = sweep;
  const rows = [
    {
      cls: 'FiberNode',
      prop: 'actualDuration',
      count: 54690,
      bytes: 656280,
      sample: 1,
    },
    {
      cls: 'FiberNode',
      prop: 'treeBaseDuration',
      count: 54690,
      bytes: 656280,
      sample: 1,
    },
    {cls: 'Object', prop: 'start', count: 903986, bytes: 1e7, sample: 2},
    {cls: 'Object', prop: 'end', count: 904019, bytes: 1e7, sample: 2},
    {cls: 'FiberNode', prop: 'lanes', count: 47512, bytes: 570144, sample: 3},
  ];
  const got = foldFields(rows).map(r => [r.cls, r.props.join(','), r.count]);
  assert.deepEqual(got, [
    ['Object', 'start,end', 1808005],
    ['FiberNode', 'actualDuration,treeBaseDuration', 109380],
    ['FiberNode', 'lanes', 47512],
  ]);
});

test('numbered: renumbers a section built elsewhere, leaves empty alone', () => {
  const {numbered} = sweep;
  assert.deepEqual(numbered(5, []), []);
  assert.deepEqual(numbered(5, ['## Diagnostic buffers', '', '- a']), [
    '## 5. Diagnostic buffers',
    '',
    '- a',
  ]);
  assert.deepEqual(numbered(7, ['## 9. React state', '']), [
    '## 7. React state',
    '',
  ]);
});

test('cells: padded and compact (terse) table rows split the same way', () => {
  const {cells} = sweep;
  const want = ['Map @12', 'closure var x', 'a.b', '3', '1 KB'];
  assert.deepEqual(cells('| Map @12 | closure var x | a.b | 3 | 1 KB |'), want);
  assert.deepEqual(cells('|Map @12|closure var x|a.b|3|1 KB|'), want);
  // An escaped pipe stays inside its cell.
  assert.deepEqual(cells('|a \\| b|c|'), ['a \\| b', 'c']);
});

test('a section out of budget takes back the leads it pushed', async () => {
  const {runSection} = sweep;
  const leads = [{label: 'kept', bytes: 1, ids: [1], section: 1}];
  const out = await runSection(leads, () => {
    leads.push({label: 'partial', bytes: 2, ids: [2], section: 2});
    throw new ScanTimeoutError(10, 5);
  });
  assert.equal(out, null);
  assert.deepEqual(
    leads.map(l => l.label),
    ['kept'],
  );
  assert.deepEqual(await runSection(leads, () => ['- a']), ['- a']);
  await assert.rejects(
    runSection(leads, () => {
      throw new Error('boom');
    }),
    /boom/,
  );
});

test('a ladder sweep keeps room for section 11 and cuts the snapshot sections first', () => {
  const {fitSections, LADDER_SHARE} = sweep;
  const snap = 'S'.repeat(20_000);
  const ladder = '## 11. Growth\n' + 'L'.repeat(5_000);
  const out = fitSections(snap, ladder, 10_000, 15_000);
  assert.ok(out.includes('## 11. Growth'), 'section 11 heading kept');
  const kept = out.length - out.indexOf('## 11. Growth');
  assert.ok(kept >= 10_000 * LADDER_SHARE, `section 11 kept ${kept} chars`);
  assert.ok(out.length <= 10_000 + 200, `fits the room: ${out.length}`);
  assert.equal(fitSections('abc', 'def', 100, 15_000), 'abc\ndef');
  assert.equal(fitSections('abc', '', 100, 15_000), 'abc');
  const small = fitSections(snap, '## 11.\nshort', 10_000, 15_000);
  assert.ok(
    small.endsWith('## 11.\nshort'),
    'a short section 11 is kept whole',
  );
  assert.ok(
    small.length > 9_000,
    'the snapshot sections use the room it leaves',
  );
});

test('a growth lead prints signed bytes; other leads a size', async () => {
  const {SWEEP_SECTION} = await import(
    pathToFileURL(path.join(here, '..', 'dist', 'lead-registry.js')).href
  );
  const mb = 1024 * 1024;
  assert.match(
    sweep.leadBytesCell({section: SWEEP_SECTION.growth, bytes: -2 * mb}),
    /^−2(\.0+)? MB$/,
  );
  assert.match(
    sweep.leadBytesCell({section: SWEEP_SECTION.growth, bytes: 2 * mb}),
    /^\+2(\.0+)? MB$/,
  );
  assert.match(
    sweep.leadBytesCell({section: SWEEP_SECTION.top, bytes: 2 * mb}),
    /^2(\.0+)? MB$/,
  );
});

test('class byte deltas: the top classes by Δ self size, growers only', () => {
  const {classDeltaRows} = sweep;
  const hist = entries =>
    new Map(
      Object.entries(entries).map(([k, [count, selfSize]]) => [
        k,
        {count, selfSize},
      ]),
    );
  const base = hist({
    'object::Item': [4, 400],
    'native::system / JSArrayBufferData': [2, 1_000],
    'object::Gone': [9, 900],
    'closure::onTick': [1, 50],
  });
  const target = hist({
    'object::Item': [10, 1_000],
    'native::system / JSArrayBufferData': [3, 80_000],
    'closure::onTick': [1, 50],
    'object::New': [1, 10],
  });
  assert.deepEqual(
    classDeltaRows(base, target, 10).map(r => [
      r.name,
      r.type,
      r.after - r.before,
      r.countDelta,
    ]),
    [
      ['system / JSArrayBufferData', 'native', 79_000, 1],
      ['Item', 'object', 600, 6],
      ['New', 'object', 10, 1],
    ],
  );
  assert.equal(classDeltaRows(base, target, 1).length, 1);
});

test('detached headline: the deduped figure, a partial one as a lower bound, a skipped scan with a pointer', () => {
  const {detachedHeadline} = sweep;
  const MB = 1024 * 1024;
  const totals = {
    detached: 4,
    pinned: 4,
    naiveSum: 15 * MB,
    dedupedPinned: 9 * MB,
    production: 9 * MB,
    productionCount: 4,
    exact: true,
  };
  const full = detachedHeadline(totals, 60_000);
  assert.match(
    full,
    /^\*\*Detached DOM:\*\* 9\.0 MB reclaimable, dominator-deduped/,
  );
  assert.doesNotMatch(full, /15\.0 MB/);
  const partial = detachedHeadline(
    {...totals, production: 5 * MB, partial: {done: 2, of: 4}},
    60_000,
  );
  assert.match(
    partial,
    /at least 5\.0 MB reclaimable \(PARTIAL, a lower bound/,
  );
  assert.match(partial, /after 2 of 4 nodes/);
  const skipped = detachedHeadline(null, 60_000);
  assert.match(skipped, /skipped \(the scan ran past its 60s section budget\)/);
  assert.match(skipped, /memlab_detached_dom/);
  assert.equal(
    detachedHeadline(
      {...totals, detached: 0, pinned: 0, productionCount: 0},
      1,
    ),
    '**Detached DOM:** none.',
  );
  assert.match(
    detachedHeadline({...totals, productionCount: 1}, 1),
    /3 dev-only or browser-context nodes left out/,
  );
});

test('the whole reply stays within the budget: header, notes, residual call and timings included', () => {
  const {assembleSweepText} = sweep;
  const header = '> Snapshots: before.heapsnapshot → after.heapsnapshot';
  const tail = '## 12. Next step\n```\nmemlab_residual({explained: []})\n```';
  const timings = Array.from({length: 16}, (_, i) => `s${i} 12.3s`).join(' · ');
  const text = assembleSweepText({
    snapshotText: 'S'.repeat(30_000),
    ladderText: '## Class byte deltas\n' + 'L'.repeat(10_000),
    notes: '> ⚠ **Skipped**: detached.',
    tail,
    timings,
    header,
    budget: 15_000,
  });
  assert.ok(
    header.length + 2 + text.length <= 15_000,
    `reply is ${header.length + 2 + text.length} chars`,
  );
  assert.ok(text.includes(tail), 'the residual call is never cut');
  assert.ok(text.endsWith(`**Timings:** ${timings}`));
  assert.ok(text.includes('## Class byte deltas'));
  assert.ok(text.includes('**Skipped**'));
});

test('a before/after sweep leads with the deduped detached figure and lists class byte deltas, within 15 KB', async () => {
  const os = await import('os');
  const {z} = await import('zod');
  const {storeFixtureRows, writeTinySnapshot} =
    await import('./fixtures/tiny-heap.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-delta-'));
  try {
    const before = writeTinySnapshot(
      path.join(dir, 'before.heapsnapshot'),
      storeFixtureRows({items: 4, buffer: true, detached: false}),
    );
    const after = writeTinySnapshot(
      path.join(dir, 'after.heapsnapshot'),
      storeFixtureRows({items: 10, buffer: false, detached: true}),
    );
    // The swept snapshot is resident, as after a load.
    const hs = await import(
      pathToFileURL(path.join(here, '..', 'dist', 'heap-state.js')).href
    );
    const heapAnalysis = (await import('@memlab/heap-analysis')).default;
    const snap = await heapAnalysis.getFullHeapFromFile(after);
    hs.setSnapshot(
      snap,
      after,
      {
        fileName: 'after.heapsnapshot',
        nodeCount: snap.nodes.length,
        edgeCount: snap.edges.length,
        totalSize: 0,
        env: 'browser',
      },
      {replace: false},
    );
    let shape;
    let handler;
    sweep.registerSweep({
      tool: (...a) => {
        shape = a[2];
        handler = a.at(-1);
      },
    });
    const res = await handler(
      z.object(shape).parse({paths: [before, after]}),
      {},
    );
    const text = res.content.map(c => c.text).join('\n');
    assert.ok(!res.isError, text);
    assert.match(
      text,
      /\*\*Detached DOM:\*\* 9\.0 MB reclaimable, dominator-deduped, across 4 pinned production nodes of 4 detached/,
      text,
    );
    assert.doesNotMatch(text, /15\.0 MB/, text);
    assert.match(
      text,
      /## Class byte deltas `before\.heapsnapshot` → `after\.heapsnapshot`/,
      text,
    );
    assert.match(
      text,
      /- \*\*Heap:\*\* 24\.0 MB → 19\.0 MB \(−5\.0 MB total self size\)/,
      text,
    );
    assert.match(
      text,
      /- `ItemFixture` \+6\.0 MB \(4\.0 MB → 10\.0 MB\), \+6 objects/,
      text,
    );
    assert.match(text, /`Detached <div> \(native\)` \+3\.0 MB/, text);
    assert.doesNotMatch(text, /`BufferFixture`/, text);
    assert.ok(text.length <= 15_000, `reply is ${text.length} chars`);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
