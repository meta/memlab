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
 * Unit tests for tool-sidecar.ts (the battery's per-tool `<stem>.json`) and
 * `memlab_round_digest({format: "json"})`, which merges them.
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
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tool-sidecar.js'))) {
  console.error(
    'check-tool-sidecar: dist/tool-sidecar.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {
  buildToolSidecar,
  clearToolSidecars,
  readToolSidecars,
  removeToolSidecar,
  writeToolSidecar,
  verdictOf,
  SIDECAR_MAX_BYTES,
  SIDECAR_MAX_ROWS,
} = await load('tool-sidecar.js');
const {registerRoundDigest} = await load('tools/round-digest.js');

function handlerOf(register) {
  let handler;
  let shape;
  register({
    tool: (name, _description, schema, cb) => {
      if (name !== 'memlab_round_digest') return;
      shape = schema;
      handler = cb;
    },
  });
  return args => handler(z.object(shape).parse(args));
}

const REPORT = [
  '## Leak report (5 snapshots)',
  '',
  '⚠ **3 class(es) grow every rung.**',
  '',
  '| Class | Δ count | Δ/cycle | Verdict hint |',
  '|---|---:|---:|---|',
  '| `Detached HTMLDivElement` | 1,200 | 4.00 | LEAK |',
  '| `Promise` | 300 | 1.00 | LEAK |',
  '| `Map` | 12 | 0.04 | SATURATING |',
  '',
  'Verdict: **LEAK**',
].join('\n');

test('a report becomes verdict, headline and its main table', () => {
  const s = buildToolSidecar(
    'memlab_leak_report',
    'memlab_leak_report',
    REPORT,
    {
      structuredContent: {trace_targets: [{class: 'Promise', id: 7}]},
    },
  );
  assert.equal(s.version, 1);
  assert.equal(s.status, 'ok');
  assert.equal(s.verdict, 'LEAK');
  assert.equal(s.headline, '⚠ 3 class(es) grow every rung.');
  assert.deepEqual(s.columns, ['Class', 'Δ count', 'Δ/cycle', 'Verdict hint']);
  assert.equal(s.rows_total, 3);
  assert.equal(s.rows[0].Class, 'Detached HTMLDivElement');
  assert.equal(s.rows[0]['Δ count'], 1200);
  assert.deepEqual(s.structured, {trace_targets: [{class: 'Promise', id: 7}]});
});

test('a bold legend label is not the headline', () => {
  const s = buildToolSidecar(
    't',
    't',
    [
      'Cache analysis: 6 large collection(s), 6.9 MB total held',
      '',
      '| ID | Kind |',
      '|---|---|',
      '| @1 | collection |',
      '',
      '**Kind:**',
      '- **cache-like** — named like a cache.',
    ].join('\n'),
  );
  assert.equal(
    s.headline,
    'Cache analysis: 6 large collection(s), 6.9 MB total held',
  );
});

test('a sidecar is bounded in rows, cells and bytes', () => {
  const wide = 'x'.repeat(5000);
  const rows = Array.from({length: 400}, (_, i) => `| r${i} | ${wide} |`);
  const text = ['| A | B |', '|---|---|', ...rows].join('\n');
  const s = buildToolSidecar('t', 't', text, {
    structuredContent: {big: 'y'.repeat(20_000)},
  });
  assert.equal(s.rows_total, 400);
  assert.ok(s.rows.length <= SIDECAR_MAX_ROWS);
  assert.ok(s.rows[0].B.length <= 200);
  assert.ok(JSON.stringify(s).length <= SIDECAR_MAX_BYTES);
  assert.deepEqual(s.structured.keys, ['big']);
});

test('typed rows over the cap keep the leading ones and a count of the rest', () => {
  const rows = Array.from({length: 500}, (_, i) => ({
    class: `Class${i}`,
    fingerprint: `Class${i}:object`,
  }));
  const s = buildToolSidecar('t', 't', '| A |\n|---|\n| a |', {
    structuredContent: {rows, other: 'z'.repeat(1000)},
  });
  const kept = s.structured.rows;
  assert.ok(kept.length > 10, String(kept.length));
  assert.deepEqual(kept[0], rows[0]);
  assert.equal(s.structured.rows_omitted, rows.length - kept.length);
  assert.ok(JSON.stringify(kept).length <= 8 * 1024);
  assert.ok(JSON.stringify(s).length <= SIDECAR_MAX_BYTES);
});

test('an error output and a table-less one still get a headline', () => {
  const e = buildToolSidecar('t', 't', 'ERROR: no rungs');
  assert.equal(e.status, 'error');
  assert.equal(e.headline, 'ERROR: no rungs');
  assert.deepEqual(e.rows, []);
  const p = buildToolSidecar('t', 't', '# Title\n\nAll clear, nothing grew.');
  assert.equal(p.headline, 'All clear, nothing grew.');
  assert.equal(p.verdict, undefined);
  assert.equal(verdictOf('**Audit verdict: NOT TRUSTED**'), 'NOT TRUSTED');
  assert.equal(verdictOf('the verdict: maybe'), undefined);
  assert.equal(verdictOf('Audit verdict: TRUSTED With 2 caveats'), 'TRUSTED');
  assert.equal(verdictOf('Verdict: LEAK CANDIDATE (held)'), 'LEAK CANDIDATE');
  assert.equal(verdictOf('Verdict: Trusted'), undefined);
});

test('a sidecar write failure is returned, not thrown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-sidecar-'));
  assert.equal(writeToolSidecar(dir, 't', 't', '| A |\n|---|\n| 1 |'), null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 't.json'))).tool, 't');
  const missing = path.join(dir, 'gone');
  assert.match(writeToolSidecar(missing, 't', 't', 'x') ?? '', /ENOENT/);
  // A result that cannot be serialized fails the build, not the caller.
  const cyclic = {structuredContent: {}};
  cyclic.structuredContent.self = cyclic.structuredContent;
  // A failed write leaves no older sidecar of that stem behind.
  assert.equal(writeToolSidecar(dir, 't', 'c', 'x'), null);
  assert.ok(writeToolSidecar(dir, 't', 'c', 'x', cyclic) != null);
  assert.equal(fs.existsSync(path.join(dir, 'c.json')), false);
  removeToolSidecar(dir, 't');
  removeToolSidecar(dir, 't');
  assert.equal(fs.existsSync(path.join(dir, 't.json')), false);
});

test("clearing a directory's sidecars leaves its other JSON files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-sidecar-'));
  assert.equal(writeToolSidecar(dir, 'old', 'old', 'x'), null);
  assert.equal(writeToolSidecar(dir, 'kept', 'kept.a', 'x'), null);
  fs.writeFileSync(path.join(dir, 'battery.done.json'), '{"done": true}');
  clearToolSidecars(dir);
  assert.deepEqual(fs.readdirSync(dir), ['battery.done.json']);
  clearToolSidecars(path.join(dir, 'gone'));
  fs.rmSync(dir, {recursive: true});
});

test("the digest merges a round's sidecars as JSON", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-sidecar-'));
  const analysis = path.join(dir, 'analysis');
  fs.mkdirSync(analysis);
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      manifest_version: 1,
      run_id: 'r1',
      totals: {cycles: 40, ok: 40, fail: 0},
      rungs: [
        {cycles: 0, post_gc_heap_mb: 100},
        {cycles: 40, post_gc_heap_mb: 120},
      ],
      caveats: [],
    }),
  );
  const s = buildToolSidecar(
    'memlab_leak_report',
    'memlab_leak_report',
    REPORT,
  );
  fs.writeFileSync(
    path.join(analysis, 'memlab_leak_report.json'),
    JSON.stringify(s),
  );
  fs.writeFileSync(path.join(analysis, 'battery.done.json'), '{"done": true}');
  fs.writeFileSync(path.join(analysis, 'broken.json'), '{');
  assert.deepEqual(
    readToolSidecars([analysis]).sidecars.map(x => x.stem),
    ['memlab_leak_report'],
  );
  const run = handlerOf(registerRoundDigest);
  const r = await run({run_dir: dir, format: 'json'});
  const data = JSON.parse(r.content[0].text);
  assert.deepEqual(r.structuredContent, data);
  assert.equal(data.run_id, 'r1');
  assert.equal(typeof data.audit.verdict, 'string');
  assert.deepEqual(data.post_gc_mb, {first: 100, last: 120});
  assert.equal(data.tools.length, 1);
  assert.equal(data.tools[0].verdict, 'LEAK');
  assert.equal(data.note, undefined);
  assert.equal(data.sidecar_dir, analysis);
  assert.equal(data.older_sidecar_dirs, undefined);
  fs.rmSync(analysis, {recursive: true});
  const none = JSON.parse(
    (await run({run_dir: dir, format: 'json'})).content[0].text,
  );
  assert.deepEqual(none.tools, []);
  assert.match(none.note, /run memlab_analysis_battery/);
  fs.rmSync(dir, {recursive: true});
});

test("an earlier battery's sidecars in another directory are not merged", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-sidecar-'));
  const analysis = path.join(dir, 'analysis');
  fs.mkdirSync(analysis);
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({manifest_version: 1, run_id: 'r2', rungs: [], caveats: []}),
  );
  // The earlier battery wrote to analysis/, with a tool the later one omits.
  const old = Date.now() / 1000 - 3600;
  for (const stem of ['memlab_leak_report', 'memlab_census']) {
    assert.equal(
      writeToolSidecar(analysis, stem, stem, 'Verdict: **LEAK**'),
      null,
    );
    fs.utimesSync(path.join(analysis, `${stem}.json`), old, old);
  }
  // The later battery wrote beside the manifest.
  assert.equal(
    writeToolSidecar(
      dir,
      'memlab_leak_report',
      'memlab_leak_report',
      'Verdict: **NO LEAK**',
    ),
    null,
  );
  const set = readToolSidecars([analysis, dir]);
  assert.equal(set.dir, dir);
  assert.deepEqual(set.older, [analysis]);
  assert.deepEqual(
    set.sidecars.map(x => [x.stem, x.verdict]),
    [['memlab_leak_report', 'NO LEAK']],
  );
  const run = handlerOf(registerRoundDigest);
  const data = JSON.parse(
    (await run({run_dir: dir, format: 'json'})).content[0].text,
  );
  assert.deepEqual(
    data.tools.map(x => [x.stem, x.verdict]),
    [['memlab_leak_report', 'NO LEAK']],
  );
  assert.equal(data.sidecar_dir, dir);
  assert.deepEqual(data.older_sidecar_dirs, [analysis]);
  assert.deepEqual(readToolSidecars([path.join(dir, 'gone')]), {
    dir: null,
    sidecars: [],
    older: [],
  });
  fs.rmSync(dir, {recursive: true});
});
