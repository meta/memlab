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
 * Unit tests for memlab_intern_opportunities (tools/intern-opportunities.ts):
 * the indexes of a list held by a property are one group, while the columns
 * of rows held as arrays stay one group each; a ~2× cross-load group is
 * called a double buffer only when its copies sit in two datasets, not in
 * sibling records of one collection, read from the group's own copies of a
 * value it holds twice, and the verdict names where a ~2× group sits and
 * yields to a larger bucket; a
 * group held only by pending async work is in flight, out of the headline,
 * read from its own copies when another group holds the same value;
 * over-cap duplication is split by copies per value, with a fix per group;
 * `daily_sweep` screens several files, one row each, and a row's verdict
 * is its first sentence, shortened at a word boundary. Copies under two
 * fields of one record (a raw and a parsed form) are told apart from sibling
 * records and get a keep-one-copy fix.
 *
 *   npm run build-pkg && node scripts/check-intern-opportunities.mjs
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

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'intern-opportunities.js'))) {
  console.error('check-intern-opportunities: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerInternOpportunities, structuralVerdictParts, sweepVerdict} =
  await load('tools/intern-opportunities.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

let handler;
registerInternOpportunities({
  tool: (_name, _description, _schema, cb) => {
    handler = cb;
  },
});
const textOf = r => r.content.map(c => c.text ?? '').join('\n');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intern-opps-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

// A distinct string object per call: computed strings are not interned.
const mk = (prefix, i) =>
  [prefix, String(i).padStart(6, '0'), 'x'.repeat(20)].join('-');

/** A snapshot of this process with `setup()`'s objects reachable. */
function snapshotWith(name, setup) {
  const key = `__internFixture_${name}`;
  globalThis[key] = setup();
  const file = v8.writeHeapSnapshot(path.join(dir, `${name}.heapsnapshot`));
  delete globalThis[key];
  return file;
}

// 300 run records in one Map, each with 9 job ids; every id is in the
// `job_ids` of 2 records, at the same index.
const siblings = snapshotWith('siblings', () => {
  const runs = new Map();
  for (let r = 0; r < 300; r++) {
    const ids = [];
    for (let k = 0; k < 9; k++) ids.push(mk('job', Math.floor(r / 2) * 9 + k));
    runs.set(`run-${r}`, {run: r, job_ids: ids});
  }
  return runs;
});

// Two generations of one dataset held at once: every title is in `stale`
// and in `fresh`.
const doubleBuffer = snapshotWith('buffer', () => {
  const gen = () =>
    Array.from({length: 1500}, (_, i) => ({title: mk('title', i), n: i}));
  return {stale: gen(), fresh: gen()};
});

// A double buffer whose largest values repeat within each generation: the
// first two copies of the top value both sit in `stale`.
const repeatedTopValue = snapshotWith('repeated', () => {
  const title = i =>
    i < 20 ? ['hot', i % 10, 'y'.repeat(60)].join('-') : mk('title', i);
  const gen = () =>
    Array.from({length: 1500}, (_, i) => ({title: title(i), n: i}));
  return {stale: gen(), fresh: gen()};
});

// The double buffer above, and the first half of its titles also copied
// into two log records each, allocated first: one value, two groups.
const sharedValues = snapshotWith('shared', () => {
  const logs = [];
  for (let i = 0; i < 750; i++) {
    logs.push({msg: mk('title', i)}, {msg: mk('title', i)});
  }
  const gen = () =>
    Array.from({length: 1500}, (_, i) => ({title: mk('title', i), n: i}));
  return {logs, stale: gen(), fresh: gen()};
});

// The sibling records above under a larger framework-owned cookie group.
const frameworkOverStructural = snapshotWith('framework', () => {
  const runs = new Map();
  for (let r = 0; r < 300; r++) {
    const ids = [];
    for (let k = 0; k < 9; k++) ids.push(mk('job', Math.floor(r / 2) * 9 + k));
    runs.set(`run-${r}`, {run: r, job_ids: ids});
  }
  const reqs = Array.from({length: 6000}, (_, i) => ({
    cookie: mk('ck', i % 300),
    n: i,
  }));
  return {runs, reqs};
});

// A larger 3.5x records group ahead of the 2x sibling records.
const mixedFactors = snapshotWith('mixed', () => {
  const runs = new Map();
  for (let r = 0; r < 300; r++) {
    const ids = [];
    for (let k = 0; k < 9; k++) ids.push(mk('job', Math.floor(r / 2) * 9 + k));
    runs.set(`run-${r}`, {run: r, job_ids: ids});
  }
  const tags = Array.from({length: 2800}, (_, i) => ({
    tag: mk('tag', i % 800),
    n: i,
  }));
  return {tags, runs};
});

// An extraction working set held only by a suspended async function: the
// promise it awaits is settled through a resolver nobody calls yet.
const inFlight = snapshotWith('inflight', () => {
  let release = null;
  (async () => {
    const working = Array.from({length: 3000}, (_, i) => ({
      content: mk('content', i % 300),
      state: i,
    }));
    await new Promise(resolve => {
      release = resolve;
    });
    return working.length;
  })();
  return {release};
});

// Two over-cap fields: a ~300-char trace repeated 26 times per value, and a
// ~2,000-char manifest repeated 4 times per value.
const overCap = snapshotWith('overcap', () => {
  const long = (prefix, i, n) => [mk(prefix, i), 'y'.repeat(n)].join('');
  const traces = [];
  for (let c = 0; c < 26; c++) {
    for (let i = 0; i < 20; i++) traces.push({trace: long('trace', i, 280)});
  }
  const manifests = [];
  for (let c = 0; c < 4; c++) {
    for (let i = 0; i < 5; i++) {
      manifests.push({manifest: long('manifest', i, 2000)});
    }
  }
  return {traces, manifests};
});

// One short value copied 300 times beside five 5,000-char values copied
// twice each, in one field.
const overCapMixed = snapshotWith('overcap-mixed', () => {
  const notes = [];
  for (let i = 0; i < 300; i++) notes.push({note: mk('ok', 0)});
  for (let c = 0; c < 2; c++) {
    for (let i = 0; i < 5; i++) {
      notes.push({note: [mk('blob', i), 'z'.repeat(5000)].join('')});
    }
  }
  return notes;
});

// Four framework-owned cross-load groups ranked between a large 4x group
// and the 2x sibling records: the raw cross-load flag alone fills the
// layout slots before the sibling records.
const slotStarved = snapshotWith('slots', () => {
  const runs = new Map();
  for (let r = 0; r < 300; r++) {
    const ids = [];
    for (let k = 0; k < 9; k++) ids.push(mk('job', Math.floor(r / 2) * 9 + k));
    runs.set(`run-${r}`, {run: r, job_ids: ids});
  }
  const tags = Array.from({length: 10000}, (_, i) => ({
    tag: mk('tag', i % 2500),
    n: i,
  }));
  const headers = ['x-a', 'x-b', 'x-c', 'x-d'].map(h =>
    Array.from({length: 1800}, (_, i) => ({[h]: mk(h, i % 300)})),
  );
  return {tags, headers, runs};
});

// The same values in kept records, allocated first, and in a working set
// held only by a suspended async function: two groups, one top value.
const inFlightSharedValue = snapshotWith('inflight-shared', () => {
  const kept = Array.from({length: 3000}, (_, i) => ({
    content: mk('content', i % 500),
    kept: 'kept',
  }));
  let release = null;
  (async () => {
    const working = Array.from({length: 3000}, (_, i) => ({
      content: mk('content', i % 500),
      state: 'working',
    }));
    await new Promise(resolve => {
      release = resolve;
    });
    return working.length;
  })();
  return {kept, release};
});

// Each record keeps every value twice, under its own `raw` and `parsed`
// fields.
const rawAndParsed = snapshotWith('fields', () =>
  Array.from({length: 1500}, (_, i) => ({
    id: i,
    raw: {msg: mk('msg', i), n: i},
    parsed: {msg: mk('msg', i), n: i},
  })),
);

// Rows as arrays (a query result in rowsAsArray form): each index is a column.
const columnar = snapshotWith('columnar', () =>
  Array.from({length: 600}, (_, i) => [
    mk('colA', i % 300),
    mk('colB', i % 300),
  ]),
);

const run = (file, args = {}) =>
  withSnapshotAt(file, async () =>
    textOf(
      await handler({
        limit: 15,
        min_copies: 100,
        min_savings: 5000,
        summary_only: true,
        ...args,
      }),
    ),
  );

test('the indexes of a list held by a property are one group', async () => {
  const text = await run(siblings);
  assert.match(
    text,
    /\| \[0\.\.8\] ▦ ⤫ +\| Object\.job_ids\[\] +\| +1,350 \| +2,700 \| +2\.0× \|/,
    text,
  );
  assert.doesNotMatch(text, /\| \[\d\] ▦[^|]*\| Object\.job_ids\[\]/, text);
});

test('the columns of rows held as arrays stay one group each', async () => {
  const text = await run(columnar);
  assert.match(text, /\| \[0\] ▦[^|]*\| \(object elements\)\[\] /, text);
  assert.match(text, /\| \[1\] ▦[^|]*\| \(object elements\)\[\] /, text);
  assert.doesNotMatch(text, /\| \[0\.\.1\] ▦/, text);
});

test('copies in sibling records of one collection are not a double buffer', async () => {
  const text = await run(siblings);
  assert.match(
    text,
    /- `\[0\.\.8\]` on `Object\.job_ids\[\]` \(2\.0×\): the copies of a sample value sit in sibling records \(`\["run-\d+"\]` and `\["run-\d+"\]`\) of one collection, global:__internFixture_siblings /,
    text,
  );
  assert.doesNotMatch(text, /retention\/concurrency bug/, text);
});

test('copies in two datasets are a double buffer, and the verdict says where', async () => {
  const text = await run(doubleBuffer, {min_savings: 10000});
  assert.match(
    text,
    /^Verdict: ⚠ likely \*\*retention\/concurrency bug\*\* .*: the copies of a sample value sit in two datasets \(`\.(stale|fresh)` and `\.(stale|fresh)`\) under global:__internFixture_buffer /m,
    text,
  );
});

test('a group held only by a suspended async function is in flight', async () => {
  const text = await run(inFlight);
  assert.match(
    text,
    /\| \.content[^|]*⏳[^|]*\| \{[^}|]*content[^}|]*\} /,
    text,
  );
  assert.match(
    text,
    /^- \*\*⏳ In-flight \(held only by pending async work — [^)]*@\d+[^)]*\): [\d.]+ KB/m,
    text,
  );
  assert.doesNotMatch(text, /retention\/concurrency bug/, text);
});

test('over-cap duplication is split by copies per value, with a fix per group', async () => {
  const text = await run(overCap, {min_copies: 10});
  assert.match(
    text,
    /^ {4}- ≥8× copies per value \(an uncapped pool for the field collapses it\): [\d.]+ KB in 1 group\(s\)$/m,
    text,
  );
  assert.match(
    text,
    /^ {4}- <8× copies per value \(large values copied a few times: .*\): [\d.]+ KB in 1 group\(s\)$/m,
    text,
  );
  assert.match(
    text,
    /^- `\.trace` on `\{[^`]*trace[^`]*\}`: 20 over-cap value\(s\) × ~26 copies each, ~[\d.]+ B per copy, [\d.]+ KB over the cap — an uncapped intern pool for this one field/m,
    text,
  );
  assert.match(
    text,
    /^- `\.manifest` on `\{[^`]*manifest[^`]*\}`: 5 over-cap value\(s\) × ~4\.0 copies each, ~[\d.]+ KB per copy, [\d.]+ KB over the cap — not an intern-pool target: keep one copy and store a reference or a hash/m,
    text,
  );
});

test('daily_sweep screens several snapshots, one row each', async () => {
  const text = textOf(
    await handler({
      limit: 15,
      min_copies: 100,
      min_savings: 5000,
      summary_only: false,
      daily_sweep: [
        siblings,
        doubleBuffer,
        path.join(dir, 'gone.heapsnapshot'),
      ],
    }),
  );
  assert.match(
    text,
    /^# String interning daily sweep \(3 snapshot\(s\)\)$/m,
    text,
  );
  const row = name => text.split('\n').find(l => l.includes(name)) ?? '';
  assert.match(row('buffer.heapsnapshot'), /retention\/concurrency bug/, text);
  assert.match(
    row('buffer.heapsnapshot'),
    /\| \.title ⤫ on \{[^}]*title[^}]*\} \([\d.]+ KB\) +\|/,
    text,
  );
  assert.match(row('siblings.heapsnapshot'), /\[0\.\.8\]/, text);
  assert.match(row('siblings.heapsnapshot'), /\| @\d+ \S+ [\d.]+ [KM]B/, text);
  assert.match(row('gone.heapsnapshot'), /\| MISSING +\|/, text);
});

test('a daily_sweep verdict keeps its first sentence and never cuts a number', () => {
  const report =
    'Verdict: **3.0 MB cappable** by the canonical ≤128-char per-load/per-request intern pool at the parse boundary. Includes 3.0 MB of columnar / array-element (rowsAsArray) duplication — intern at the array-construction/parse site.';
  assert.equal(
    sweepVerdict(report),
    '3.0 MB cappable by the canonical ≤128-char per-load/per-request intern pool at the parse boundary.',
  );
  const long = `Verdict: ${'word '.repeat(40)}end.`;
  const cell = sweepVerdict(long);
  assert.ok(cell.length <= 111, cell);
  assert.match(cell, /word…$/);
  assert.equal(sweepVerdict('no verdict here'), '—');
  assert.equal(
    sweepVerdict(
      'Verdict: 3.0 MB cappable via intern pool (e.g. React props) at parse. Next sentence.',
    ),
    '3.0 MB cappable via intern pool (e.g. React props) at parse.',
  );
  assert.equal(
    sweepVerdict('Verdict: Pool vs. Map: pool wins. Then more.'),
    'Pool vs. Map: pool wins.',
  );
});

test("each group reads the copies it holds, not another group's", async () => {
  const text = await run(sharedValues, {min_savings: 10000});
  assert.match(
    text,
    /^- `\.title` on `[^`]*` \(2\.0×\): the copies of a sample value sit in two datasets /m,
    text,
  );
  assert.match(
    text,
    /^- `\.msg` on `[^`]*` \(2\.0×\): the copies of a sample value sit in sibling records /m,
    text,
  );
  assert.match(
    text,
    /^Verdict: ⚠ likely \*\*retention\/concurrency bug\*\*/m,
    text,
  );
});

test('a larger framework bucket outranks the structural cross-load verdict', async () => {
  const text = await run(frameworkOverStructural);
  assert.doesNotMatch(text, /^Verdict: mostly \*\*cross-load\*\*/m, text);
  assert.match(text, /^Verdict: .*framework\/infra-owned/m, text);
});

test('the structural verdict cites a ~2x group, not the top group', async () => {
  const text = await run(mixedFactors);
  assert.match(
    text,
    /^Verdict: mostly \*\*cross-load\*\* .* NOT a double buffer — the copies of a sample value sit in sibling records \(`\["run-\d+"\]` and `\["run-\d+"\]`\)/m,
    text,
  );
});

test("in flight is read from the group's own copies of a shared value", async () => {
  const text = await run(inFlightSharedValue);
  assert.match(text, /\| \.content[^|]*⏳[^|]*\| \{[^}|]*state[^}|]*\} /, text);
  assert.match(
    text,
    /\| \.content(?:(?!⏳)[^|])*\| \{[^}|]*kept[^}|]*\} /,
    text,
  );
});

test('a top value repeated within each generation still reads as two datasets', async () => {
  const text = await run(repeatedTopValue, {min_savings: 10000});
  assert.match(
    text,
    /^- `\.title` on `[^`]*` \(2\.0×\): the copies of a sample value sit in two datasets /m,
    text,
  );
  assert.match(
    text,
    /^Verdict: ⚠ likely \*\*retention\/concurrency bug\*\*/m,
    text,
  );
});

test("an over-cap group's fix reads its long values' own copies per value", async () => {
  const text = await run(overCapMixed, {min_copies: 10});
  assert.match(
    text,
    /^- `\.note` on `\{[^`]*note[^`]*\}`: 5 over-cap value\(s\) × ~2\.0 copies each, ~[\d.]+ KB per copy, [\d.]+ KB over the cap — not an intern-pool target/m,
    text,
  );
});

test('daily_sweep refuses a file over the per-file limit before parsing it', async () => {
  const fresh = v8.writeHeapSnapshot(
    path.join(dir, 'sweep-limit.heapsnapshot'),
  );
  process.env.MEMLAB_MAX_FILE_SIZE_MB = '1';
  try {
    const text = textOf(
      await handler({
        limit: 15,
        min_copies: 100,
        min_savings: 5000,
        summary_only: false,
        daily_sweep: [fresh],
      }),
    );
    const row = text.split('\n').find(l => l.includes('sweep-limit')) ?? '';
    assert.match(
      row,
      /\| refused: .* over MEMLAB_MAX_FILE_SIZE_MB \(1 MB\)/,
      text,
    );
  } finally {
    delete process.env.MEMLAB_MAX_FILE_SIZE_MB;
  }
});

test('cross-load groups in other buckets do not take every layout slot', async () => {
  const text = await run(slotStarved);
  assert.match(
    text,
    /^Verdict: mostly \*\*cross-load\*\* .* NOT a double buffer — the copies of a sample value sit in sibling records \(`\["run-\d+"\]` and `\["run-\d+"\]`\)/m,
    text,
  );
});

test('copies under two fields of one record: keep one copy, not a pool', async () => {
  const text = await run(rawAndParsed, {min_savings: 10000});
  assert.match(
    text,
    /^- `\.msg` on `[^`]*` \(2\.0×\): the copies of a sample value sit in two fields \(`\.(raw|parsed)` and `\.(raw|parsed)`\) of one record, global:__internFixture_fields[^:]*: the record keeps the value twice, typically as a raw and a parsed form\. Keep one copy/m,
    text,
  );
  assert.doesNotMatch(text, /retention\/concurrency bug/, text);
  assert.doesNotMatch(text, /sibling records/, text);
});

test('a structural verdict led by a fields group still gives the records fix', () => {
  const layout = kind => ({kind, root: `root-${kind}`, sides: [null, null]});
  const mixed = structuralVerdictParts([
    {layout: layout('fields'), savings: 1000},
    {layout: layout('records'), savings: 50000},
  ]);
  assert.equal(mixed.lead.kind, 'records');
  assert.match(mixed.tail, /^ Fix it where the records are built/);
  assert.match(mixed.tail, /Another 1000 B sits in two fields/);
  const fieldsLead = structuralVerdictParts([
    {layout: layout('fields'), savings: 50000},
    {layout: layout('records'), savings: 1000},
  ]);
  assert.equal(fieldsLead.lead.kind, 'fields');
  assert.match(
    fieldsLead.tail,
    /^ Another 1000 B sits in sibling records of one collection\. Fix it where the records are built/,
  );
  const onlyFields = structuralVerdictParts([
    {layout: layout('fields'), savings: 50000},
  ]);
  assert.equal(onlyFields.tail, '');
  assert.equal(structuralVerdictParts([]), null);
});
