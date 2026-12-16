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
 * The "Dev-only share of growth" headline: `devShareLine`
 * (dev-modules.ts), under the header of `memlab_leak_report`, and lifted
 * from the round's battery leak report into `memlab_hunt_report` and
 * `memlab_round_digest`.
 *
 *   npm run build-pkg && node scripts/check-dev-share-line.mjs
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
if (!fs.existsSync(path.join(dist, 'dev-modules.js'))) {
  console.error('check-dev-share-line: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {devShareLine, devShareLineOfRound, devShareOf, DEV_SHARE_LINE_RE} =
  await load('dev-modules.js');
const {terseText} = await load('terse-output.js');
const {registerLeakReport} = await load('tools/leak-report.js');
const {registerHuntReport} = await load('tools/hunt-report.js');
const {registerRoundDigest} = await load('tools/round-digest.js');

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-share-line-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

const MB = 1024 * 1024;

test('the share is each row’s net bytes times its dev-only instance share', () => {
  const rows = [
    {netBytes: 3 * MB, devShare: 1},
    {netBytes: 1 * MB, devShare: 0},
    {netBytes: -5 * MB, devShare: 1},
  ];
  const line = devShareLine(rows, true);
  assert.match(
    line,
    /^\*\*Dev-only share of growth: 3\.0 MB \(75%\)\*\* of \+4\.0 MB across 2 growing class\(es\)/,
  );
  assert.match(line, /development-build artifact/);
  assert.match(line, DEV_SHARE_LINE_RE);
  const small = devShareLine([{netBytes: 4 * MB, devShare: 0.25}], true);
  assert.match(small, /: 1\.0 MB \(25%\)\*\*/);
  assert.doesNotMatch(small, /development-build artifact/);
  assert.match(
    devShareLine(rows, false),
    /: 0 B \(0%\)\*\* of \+4\.0 MB .*no dev or automation root/,
  );
  assert.match(devShareLine([], true), /: 0 B\*\* — no listed class grew/);
});

test('rows tagged dev-only or flag-gated MODULE count whole in the bold headline', () => {
  const rows = [
    {netBytes: 1 * MB, devShare: 0.5},
    {netBytes: 6 * MB, devShare: 0, nonProdModule: true},
    {netBytes: 1 * MB, devShare: 0},
  ];
  const line = devShareLine(rows, true);
  assert.match(
    line,
    /^\*\*Dev-only share of growth: 512\.0 KB \(6%\); 6\.5 MB \(81%\) counting 1 dev-only or flag-gated MODULE row\(s\)\*\* of \+8\.0 MB/,
  );
  assert.match(line, /not what a production user runs/);
  assert.match(line, DEV_SHARE_LINE_RE);
  // The terse filter keeps the bold head, so the number survives it.
  assert.match(terseText(`# R\n\n${line}\n`), /6\.5 MB \(81%\) counting 1/);
  const of = devShareOf(rows);
  assert.equal(of.moduleRows, 1);
  assert.equal(of.nonProdBytes, Math.round(6.5 * MB));
  // No dev root: the module rows still count.
  const unmeasured = rows.map(r => ({...r, devShare: null}));
  assert.match(
    devShareLine(unmeasured, false),
    /0 B \(0%\); 6\.0 MB \(75%\) counting 1/,
  );
  // No tagged row: the headline is unchanged.
  assert.doesNotMatch(devShareLine(rows.slice(0, 1), true), /MODULE/);
});

class GrowingFixture {
  constructor() {
    this.payload = new Array(32).fill(1);
  }
}
const held = [];
const files = [0, 1, 2, 3].map(i => {
  while (held.length < i * 200) held.push(new GrowingFixture());
  globalThis.__devShareFixture = held;
  return v8.writeHeapSnapshot(path.join(dir, `rung_0${i}.heapsnapshot`));
});
delete globalThis.__devShareFixture;
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    run_id: 'dev-share',
    rungs: files.map((p, i) => ({index: i, path: p, cycles: i * 10})),
  }),
);

test('the leak report puts the headline under its heap line', async () => {
  const res = await handlerOf(registerLeakReport)({
    run_dir: dir,
    auto_baseline: false,
    compact: false,
  });
  const lines = textOf(res).split('\n');
  const heap = lines.findIndex(l => l.startsWith('Heap self-size'));
  const share = lines.findIndex(l => DEV_SHARE_LINE_RE.test(l));
  assert.ok(heap >= 0 && share > heap, lines.join('\n'));
  assert.ok(share - heap <= 2, 'directly under the heap line');
  const growth = res.structuredContent?.dev_growth;
  assert.ok(growth != null && growth.growthBytes > 0, JSON.stringify(growth));
  assert.equal(typeof growth.measured, 'boolean');
  // Battery output, as the round tools read it.
  fs.mkdirSync(path.join(dir, 'analysis'), {recursive: true});
  fs.writeFileSync(
    path.join(dir, 'analysis', 'memlab_leak_report.txt'),
    lines.join('\n'),
  );
  assert.equal(devShareLineOfRound(dir), lines[share]);
});

test('a report with no growing class still returns dev_growth', async () => {
  const res = await handlerOf(registerLeakReport)({
    paths: files,
    auto_baseline: false,
    compact: false,
    min_growth_count: 1e9,
  });
  const growth = res.structuredContent?.dev_growth;
  assert.ok(growth != null, JSON.stringify(res.structuredContent));
  assert.equal(growth.measured, false);
  assert.equal(growth.growthBytes, 0);
});

test('hunt_report and round_digest repeat the round’s headline', async () => {
  const expected = devShareLineOfRound(dir);
  assert.ok(expected != null);
  const hunt = textOf(await handlerOf(registerHuntReport)({run_json: dir}));
  assert.ok(hunt.includes(expected), hunt);
  const digest = textOf(await handlerOf(registerRoundDigest)({run_dir: dir}));
  assert.ok(digest.includes(expected), digest);
});

test('without a battery leak report they say it was not measured', async () => {
  fs.rmSync(path.join(dir, 'analysis'), {recursive: true, force: true});
  assert.equal(devShareLineOfRound(dir), null);
  const hunt = textOf(await handlerOf(registerHuntReport)({run_json: dir}));
  assert.match(hunt, /Dev-only share of growth: not measured/);
  const digest = textOf(await handlerOf(registerRoundDigest)({run_dir: dir}));
  assert.match(digest, /Dev-only share of growth: not measured/);
});
