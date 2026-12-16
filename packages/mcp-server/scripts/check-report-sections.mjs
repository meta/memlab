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
 * `sections` on `memlab_leak_report` and `memlab_hunt_report`
 * (report-sections.ts): the whole report by default, a one-screen digest, or
 * named sections; and `next_page` in structured paging.
 *
 *   npm run build-pkg && node scripts/check-report-sections.mjs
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
if (!fs.existsSync(path.join(dist, 'report-sections.js'))) {
  console.error('check-report-sections: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {splitSections, reportDigest, selectSections} =
  await load('report-sections.js');
const {pageInfo} = await load('structured.js');
const {terseText} = await load('terse-output.js');
const {paginate, decodePageToken} = await load('pagination.js');
const {registerLeakReport} = await load('tools/leak-report.js');
const {registerHuntReport} = await load('tools/hunt-report.js');

function handlerOf(register) {
  let handler;
  let shape;
  register({
    tool: (_name, _description, schema, cb) => {
      shape = schema;
      handler = cb;
    },
  });
  return args => handler(z.object(shape).parse(args), {});
}
const textOf = r => r.content.map(c => c.text ?? '').join('\n');

const REPORT = [
  '## Report',
  '',
  'Intro prose that a digest leaves out.',
  '',
  '**Verdict: LEAK**',
  '',
  '| A | B |',
  '|---|--:|',
  ...Array.from({length: 8}, (_, i) => `| r${i} | ${i} |`),
  '',
  '### 1. Details here',
  '',
  'More prose.',
  '> ⚠️ **a warning**',
  '',
  '### Count growth (all sizes)',
  '',
  '| C | D |',
  '|---|---|',
  '| x | 1 |',
].join('\n');

test('sections are named by slug; the part before the first sub-heading is summary', () => {
  assert.deepEqual(
    splitSections(REPORT).map(s => s.name),
    ['summary', 'details-here', 'count-growth-all-sizes'],
  );
});

test('the digest keeps the title, headlines, 5 table rows and the section list', () => {
  const d = reportDigest(REPORT);
  assert.match(d, /^## Report/);
  assert.match(d, /\*\*Verdict: LEAK\*\*/);
  assert.match(d, /> ⚠️ \*\*a warning\*\*/);
  assert.doesNotMatch(d, /Intro prose|More prose/);
  assert.equal(d.split('\n').filter(l => /^\| r\d/.test(l)).length, 5);
  assert.match(d, /… 3 more row\(s\)/);
  assert.match(
    d,
    /Sections: `summary`, `details-here`, `count-growth-all-sizes`/,
  );
  // The main table can be a named section's.
  const t = reportDigest(REPORT, {tableSection: 'count-growth-all-sizes'});
  assert.match(t, /^\| x \| 1 \|$/m);
  assert.doesNotMatch(t, /^\| r0/m);
});

test('selectSections: all by default, named ones in full, unknown ones said', () => {
  assert.equal(selectSections(REPORT, undefined), REPORT);
  assert.equal(selectSections(REPORT, ['all']), REPORT);
  const one = selectSections(REPORT, ['count-growth-all-sizes', 'nope']);
  assert.match(one, /^## Report\n/);
  assert.match(one, /\| x \| 1 \|/);
  assert.doesNotMatch(one, /Verdict: LEAK|More prose/);
  assert.match(one, /No section named `nope`/);
});

test('selectSections: the all and digest keywords ignore case', () => {
  assert.equal(selectSections(REPORT, ['All']), REPORT);
  assert.equal(selectSections(REPORT, [' DIGEST ']), reportDigest(REPORT));
});

test('a malformed page token is an error result from every paged tool', async () => {
  const tools = await Promise.all(
    [
      ['tools/largest-objects.js', 'registerLargestObjects'],
      ['tools/class-histogram.js', 'registerClassHistogram'],
      ['tools/find-nodes-by-class.js', 'registerFindNodesByClass'],
      ['tools/duplicated-strings.js', 'registerDuplicatedStrings'],
      ['tools/shape-histogram.js', 'registerShapeHistogram'],
      ['tools/allocation-sites.js', 'registerAllocationSites'],
    ].map(async ([file, name]) => [name, (await load(file))[name]]),
  );
  for (const [name, register] of tools) {
    assert.equal(typeof register, 'function', name);
    const res = await handlerOf(register)({page: '20', class_name: 'X'});
    assert.equal(res.isError, true, name);
    assert.match(textOf(res), /is not a page token/, name);
  }
});

test('structured paging carries an opaque next_page token', () => {
  const info = pageInfo(
    paginate(
      Array.from({length: 30}, (_, i) => i),
      0,
      10,
    ),
  );
  assert.equal(info.next_offset, 10);
  assert.equal(decodePageToken(info.next_page), 10);
  const last = pageInfo(paginate([1, 2], 0, 10));
  assert.equal(last.next_page, null);
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-sections-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));
class SectionsFixture {}
const held = [];
const files = [0, 1, 2, 3].map(i => {
  while (held.length < i * 100) held.push(new SectionsFixture());
  globalThis.__sectionsFixture = held;
  return v8.writeHeapSnapshot(path.join(dir, `rung_0${i}.heapsnapshot`));
});
delete globalThis.__sectionsFixture;
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    run_id: 'sections',
    rungs: files.map((p, i) => ({
      index: i,
      path: p,
      cycles: i * 10,
      post_gc_heap_mb: 10 + i,
    })),
    totals: {cycles: 30, ok: 30, fail: 0},
  }),
);

test('leak_report: the default is the whole report; a digest is shorter', async () => {
  const run = handlerOf(registerLeakReport);
  const full = textOf(
    await run({run_dir: dir, auto_baseline: false, compact: false}),
  );
  const digest = textOf(
    await run({run_dir: dir, auto_baseline: false, sections: ['digest']}),
  );
  assert.match(full, /\| SectionsFixture/);
  assert.doesNotMatch(full, /^- Sections: /m);
  assert.ok(digest.length < full.length, `${digest.length} vs ${full.length}`);
  assert.match(digest, /## Leak report \(4 snapshots\)/);
  assert.match(digest, /\*\*Dev-only share of growth/);
  assert.match(digest, /^- Sections: `summary`/m);
  // The terse output memlab-cli applies keeps the list of sections.
  assert.match(terseText(digest), /^- Sections: `summary`/m);
  // Headline counts say which rows they were counted over.
  assert.match(digest, /growing class\(es\) listed \(`limit: 10`\)/);
});

test('hunt_report: the digest takes its table from the rung ladder', async () => {
  const run = handlerOf(registerHuntReport);
  const full = textOf(await run({run_json: dir}));
  assert.match(full, /## 1\. Configuration/);
  const digest = textOf(await run({run_json: dir, sections: ['digest']}));
  assert.match(digest, /^# Leak hunt report — sections/m);
  assert.match(digest, /\| Cycles/);
  assert.doesNotMatch(digest, /## 1\. Configuration/);
  assert.match(digest, /`rung-ladder`/);
  const caveats = textOf(await run({run_json: dir, sections: ['caveats']}));
  assert.match(caveats, /## 5\. Caveats/);
  assert.doesNotMatch(caveats, /## 3\. Rung ladder/);
});
