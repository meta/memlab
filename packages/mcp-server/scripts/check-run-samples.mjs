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
 * Unit tests for run-samples.ts: the leak report's "Between rungs" summary of
 * a hunt's samples.jsonl.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'run-samples.js');
if (!fs.existsSync(built)) {
  console.error(
    'check-run-samples: dist/run-samples.js is missing; build first.',
  );
  process.exit(1);
}
const {summarizeSamples, samplesSection, counterSeries, sampleCountersSection} =
  await import(pathToFileURL(built).href);
const {terseText} = await import(
  pathToFileURL(path.join(here, '..', 'dist', 'terse-output.js')).href
);

const series = (n, f) => Array.from({length: n}, (_, i) => f(i * 2));

test('a flat, quiet page raises no flag', () => {
  const s = summarizeSamples(series(100, t => ({t_s: t, heap_mb: 50, xhr: 3})));
  assert.deepEqual(s.flags, []);
  assert.equal(s.maxRiseMBPerS, 0);
  assert.equal(s.requests, 3);
});

test('heap rising with no requests is flagged', () => {
  const s = summarizeSamples(
    series(40, t => ({t_s: t, heap_mb: 50 + 2 * t, xhr: 5})),
  );
  assert.equal(s.flags.length, 1);
  assert.match(s.flags[0], /^HEAP RISING WITH NO REQUESTS: \+2\.0 MB\/s/);
});

test('a request storm in the last minute is flagged', () => {
  // 1 request a minute for 2 minutes, then 10 a second.
  const s = summarizeSamples(
    series(120, t => ({
      t_s: t,
      heap_mb: 50,
      xhr: t < 120 ? Math.floor(t / 60) : 2 + (t - 120) * 10,
    })),
  );
  assert.ok(
    s.flags.some(f => f.startsWith('REQUEST RATE: 600/min')),
    s.flags,
  );
});

test('counters that reset on a reload are summed per document', () => {
  const s = summarizeSamples([
    {t_s: 0, heap_mb: 10, xhr: 4},
    {t_s: 2, heap_mb: 10, xhr: 9},
    {t_s: 4, heap_mb: 8, xhr: 1, reloaded: true},
    {t_s: 6, heap_mb: 8, xhr: 3},
    {t_s: 8, error: 'socket closed'},
  ]);
  assert.equal(s.requests, 12);
  assert.equal(s.reloads, 1);
  assert.equal(s.failedSamples, 1);
});

test('a reload in the last minute does not hide a request storm', () => {
  // 1 request a minute, then 10 a second; the page reloads at 200s.
  const s = summarizeSamples(
    series(120, t => ({
      t_s: t,
      heap_mb: 50,
      reloaded: t === 200,
      xhr:
        t < 120
          ? Math.floor(t / 60)
          : t < 200
            ? 2 + (t - 120) * 10
            : (t - 200) * 10,
    })),
  );
  assert.ok(
    s.flags.some(f => f.startsWith('REQUEST RATE: 580/min')),
    s.flags,
  );
});

test('every window of 30s or more is checked, not only the first', () => {
  const s = summarizeSamples([
    {t_s: 0, heap_mb: 50},
    {t_s: 30, heap_mb: 50},
    {t_s: 45, heap_mb: 110},
  ]);
  assert.ok(Math.abs(s.maxRiseMBPerS - 60 / 45) < 1e-9, s.maxRiseMBPerS);
  assert.equal(s.flags.length, 1);
  assert.match(s.flags[0], /^HEAP RISING WITH NO REQUESTS: \+1\.3 MB\/s/);
});

test('a reload between equal endpoints is not a quiet rise', () => {
  const flagged = summarizeSamples([
    {t_s: 0, heap_mb: 50, xhr: 5},
    {t_s: 15, heap_mb: 80, xhr: 0, reloaded: true},
    {t_s: 30, heap_mb: 110, xhr: 5},
  ]);
  assert.deepEqual(flagged.flags, []);
  const reset = summarizeSamples([
    {t_s: 0, heap_mb: 50, fetch: 5},
    {t_s: 15, heap_mb: 80, fetch: 2},
    {t_s: 30, heap_mb: 110, fetch: 5},
  ]);
  assert.deepEqual(reset.flags, []);
});

test('top paths are merged across reloads', () => {
  const s = summarizeSamples([
    {t_s: 0, xhr: 50, top_paths: [['/storm', 50]]},
    {t_s: 2, xhr: 1, reloaded: true, top_paths: [['/home', 1]]},
    {
      t_s: 4,
      xhr: 3,
      top_paths: [
        ['/storm', 2],
        ['/home', 1],
      ],
    },
  ]);
  assert.deepEqual(s.topPaths, [
    ['/storm', 52],
    ['/home', 1],
  ]);
});

test('a self-reloading loop in the last minute is still a storm', () => {
  // A self-reloading loop: 10 requests a second, the counter resetting at
  // every reload (each 20s), a new time_origin per document.
  const s = summarizeSamples(
    series(120, t => ({
      t_s: t,
      heap_mb: 50,
      xhr: t < 120 ? Math.floor(t / 60) : ((t - 120) % 20) * 10,
      time_origin: t < 120 ? 1 : 2 + Math.floor((t - 120) / 20),
    })),
  );
  assert.ok(
    s.flags.some(f => /^REQUEST RATE: [5-6][0-9]{2}\/min/.test(f)),
    s.flags,
  );
  assert.equal(s.reloads, 6);
});

test('a reload whose first reading is not lower is still a new document', () => {
  const s = summarizeSamples([
    {t_s: 0, heap_mb: 10, xhr: 4, time_origin: 1},
    {t_s: 2, heap_mb: 10, xhr: 5, time_origin: 1},
    {t_s: 4, error: 'reloading'},
    {t_s: 6, heap_mb: 8, xhr: 7, time_origin: 2},
  ]);
  assert.equal(s.requests, 12);
  assert.equal(s.reloads, 1);
});

test('requests between two readings are not hidden by a reload between them', () => {
  // Equal counters at both ends, but the page reloaded and made 30 requests.
  const s = summarizeSamples([
    ...series(10, t => ({t_s: t, heap_mb: 50 + 2 * t, xhr: 3, time_origin: 1})),
    ...series(20, t => ({
      t_s: 20 + t,
      heap_mb: 50 + 2 * t,
      xhr: Math.min(30, t),
      time_origin: 2,
    })),
  ]);
  assert.deepEqual(s.flags, []);
});

test('the steepest rise is found in a window wider than the minimum', () => {
  // Flat for 30s, then +3 MB/s: only windows starting before the rise and
  // ending after it see the steepest 30s+ rise from the earliest start.
  const s = summarizeSamples(
    series(60, t => ({
      t_s: t,
      heap_mb: t < 30 ? 50 : 50 + 3 * (t - 30),
      xhr: 1,
    })),
  );
  assert.ok(s.maxRiseMBPerS >= 2.9, String(s.maxRiseMBPerS));
  assert.match(s.flags[0], /^HEAP RISING WITH NO REQUESTS: \+3\.0 MB\/s/);
});

test('top paths keep the documents before a reload', () => {
  const s = summarizeSamples([
    {
      t_s: 0,
      heap_mb: 10,
      xhr: 400,
      time_origin: 1,
      top_paths: [['/a.jpg', 400]],
    },
    {t_s: 2, heap_mb: 10, xhr: 2, time_origin: 2, top_paths: [['/b', 2]]},
  ]);
  assert.deepEqual(s.topPaths, [
    ['/a.jpg', 400],
    ['/b', 2],
  ]);
});

test('samplesSection reads samples.jsonl and leads with the runaway', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-samples-'));
  assert.equal(samplesSection(dir, null), null);
  fs.writeFileSync(
    path.join(dir, 'samples.jsonl'),
    '{"t_s": 0, "heap_mb": 10}\n{"t_s": 2, "heap_mb": 12}\n{"t_s": 4, "he',
  );
  const lines = samplesSection(dir, 'heap 300 MB passed baseline 10 + 200 MB');
  assert.equal(lines[0], '### Between rungs (samples.jsonl)');
  assert.match(lines[2], /^- 2 samples over 2s: heap 10\.0 MB → max 12\.0 MB/);
  assert.equal(
    lines[4],
    '- ⚠ **RUNAWAY: heap 300 MB passed baseline 10 + 200 MB**',
  );
  fs.rmSync(dir, {recursive: true});
});

test('the samples summary survives terse output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-samples-'));
  fs.writeFileSync(
    path.join(dir, 'samples.jsonl'),
    '{"t_s": 0, "heap_mb": 10}\n{"t_s": 2, "heap_mb": 12}\n',
  );
  const lines = samplesSection(dir, null);
  const out = terseText(
    ['## Leak report', '', ...lines, '| A |', '|---|', '| 1 |'].join('\n'),
  );
  assert.match(out, /2 samples over 2s: heap 10\.0 MB → max 12\.0 MB/);
  assert.match(out, /XHR\/fetch/);
  fs.rmSync(dir, {recursive: true});
});

// A driven round read every 10 cycles, then a settle idle.
const counterRound = (drive, settle) => [
  {t_s: 0, tag: 'setup', cycles: 0, promises: 900},
  ...drive.map((p, i) => ({
    t_s: 10 + i * 10,
    tag: 'combo',
    cycles: i * 10,
    promises: p,
    heap_gc_mb: 100,
    counters_ms: 30,
  })),
  ...settle.map((p, i) => ({
    t_s: 200 + i * 10,
    tag: 'settle',
    cycles: (drive.length - 1) * 10,
    promises: p,
  })),
];

test('sample counters: a linear rise held at settle', () => {
  const rows = counterRound([1000, 1400, 1800, 2200, 2600], [2600, 2590]);
  const [p, gc] = counterSeries(rows);
  assert.equal(p.key, 'promises');
  assert.equal(p.shape, 'LINEAR, HELD at settle');
  assert.equal(p.perCycle, 40);
  assert.equal(p.cycleSpan, 40);
  assert.equal(p.settle, 2590);
  assert.equal(gc.key, 'heap_gc_mb');
  assert.equal(gc.shape, 'FLAT');
});

test('sample counters: a step that drains at settle', () => {
  const rows = counterRound([1000, 1010, 4000, 4010, 4020], [1050]);
  assert.equal(counterSeries(rows)[0].shape, 'STEP, DRAINED at settle');
});

test('sample counters: reads spaced unevenly over a steady rise are LINEAR', () => {
  // 100 promises a cycle, read at cycles 0, 2, 4 and 30: the last gap holds
  // 87% of the rise but rises no faster per cycle than the others.
  const rows = [0, 2, 4, 30].map((c, i) => ({
    t_s: 10 + i * 10,
    tag: 'combo',
    cycles: c,
    promises: 1000 + 100 * c,
  }));
  assert.equal(counterSeries(rows)[0].shape, 'LINEAR');
  // The same reads with the rise in that last gap only: a STEP.
  const step = rows.map((r, i) => ({...r, promises: i < 3 ? 1000 : 4000}));
  assert.equal(counterSeries(step)[0].shape, 'STEP');
});

test('sample counters: a reload restarts the series', () => {
  const rows = [
    {t_s: 0, tag: 'combo', cycles: 0, promises: 9000, time_origin: 1},
    {t_s: 5, tag: 'combo', cycles: 5, promises: 9500, time_origin: 1},
    {t_s: 10, tag: 'combo', cycles: 10, promises: 100, time_origin: 2},
    {t_s: 15, tag: 'combo', cycles: 15, promises: 110, time_origin: 2},
    {t_s: 20, tag: 'combo', cycles: 20, promises: 105, time_origin: 2},
  ];
  const [p] = counterSeries(rows);
  assert.equal(p.reads, 3);
  assert.equal(p.first, 100);
  assert.equal(p.shape, 'FLAT');
});

test('sample counters show in the leak report and the round digest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-samples-'));
  const rows = counterRound([1000, 1400, 1800, 2200, 2600], [2600]).map(r => ({
    ...r,
    heap_mb: 50,
  }));
  rows[2].detached_nodes = 10;
  fs.writeFileSync(
    path.join(dir, 'samples.jsonl'),
    rows.map(r => JSON.stringify(r)).join('\n'),
  );
  const text = samplesSection(dir, null).join('\n');
  assert.match(
    text,
    /Sample counters \(7 read\(s\), ~30 ms a read; each read forced a full GC\)/,
  );
  assert.match(
    text,
    /promises: 900 → max 2,600 → 2,600, \+40\.00\/cycle over 40 cycles, settle 2,600 — \*\*LINEAR, HELD at settle\*\*/,
  );
  assert.match(
    text,
    /detached DOM nodes: 10 → max 10 → 10 — \*\*too few reads\*\*/,
  );
  const digest = sampleCountersSection(dir);
  assert.equal(digest[0], '## Between rungs');
  assert.ok(digest.some(l => /LINEAR, HELD at settle/.test(l)));
  fs.writeFileSync(
    path.join(dir, 'samples.jsonl'),
    '{"t_s": 0, "heap_mb": 1}\n',
  );
  assert.deepEqual(sampleCountersSection(dir), []);
  fs.rmSync(dir, {recursive: true});
});
