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
 * The unit-check runner (`npm run test-units`) runs every check-*.mjs that it
 * does not explicitly exclude, filters with --only/--fast/--slow, and reports
 * every failure rather than stopping at the first.
 *
 *   node scripts/check-run-checks.mjs
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath} from 'url';
import {
  EXCLUDED,
  SLOW,
  discoverChecks,
  parseArgs,
  runAll,
  selectChecks,
} from './run-checks.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

test('every check-*.mjs runs unless it is excluded with a reason', () => {
  const all = fs.readdirSync(here).filter(f => /^check-.*\.mjs$/.test(f));
  const found = discoverChecks();
  assert.ok(found.includes('check-run-checks.mjs'));
  for (const f of all) assert.equal(found.includes(f), !(f in EXCLUDED), f);
  for (const [f, why] of Object.entries({...EXCLUDED, ...SLOW})) {
    assert.ok(all.includes(f), `${f} is listed but does not exist`);
    assert.ok(why.length > 0, `${f} has no reason`);
  }
  for (const f of Object.keys(SLOW)) assert.ok(!(f in EXCLUDED), f);
});

test('the opt-in and test-pkg checks stay out of test-units', () => {
  const found = discoverChecks();
  for (const f of [
    'check-huge-heap.mjs',
    'check-fixtures.mjs',
    'check-tool-docs.mjs',
    'check-tool-index.mjs',
    'check-version-sync.mjs',
  ])
    assert.ok(!found.includes(f), f);
});

test('the checks that take minutes are marked slow', () => {
  for (const f of ['check-settle-ladders.mjs', 'check-verdict-table.mjs'])
    assert.ok(f in SLOW, f);
});

test('--only, --fast and --slow select, and slow checks start first', () => {
  const slow = Object.keys(SLOW)[0];
  const checks = ['check-a.mjs', slow, 'check-b.mjs'];
  const names = argv =>
    selectChecks(parseArgs(argv), checks, [
      '/x/dist/t/__tests__/u.test.js',
    ]).map(j => j.name);
  const everything = names([]);
  assert.equal(everything[0], slow);
  assert.equal(everything.length, 4);
  assert.deepEqual(names(['--only', 'check-b']), ['check-b.mjs']);
  assert.ok(!names(['--fast']).includes(slow));
  assert.deepEqual(names(['--slow']), [slow]);
});

test('bad arguments are refused', () => {
  assert.throws(() => parseArgs(['--fast', '--slow']), /exclude each other/);
  assert.throws(() => parseArgs(['--jobs', '0']), /positive integer/);
  assert.throws(() => parseArgs(['--only']), /needs a value/);
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
  assert.equal(parseArgs(['--jobs', '3']).jobs, 3);
});

test('every failure is reported, and a hung check times out', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-run-checks-'));
  const scripts = {
    'fail-1.mjs': 'process.exit(3);',
    'pass.mjs': '',
    'fail-2.mjs': 'throw new Error("boom");',
    'hang.mjs': 'setInterval(() => {}, 1000);',
  };
  for (const [f, body] of Object.entries(scripts))
    fs.writeFileSync(path.join(dir, f), body);
  const lines = [];
  const results = await runAll(
    Object.keys(scripts).map(f => ({name: f, args: [f]})),
    {jobs: 4, timeout: 2, cwd: dir, log: l => lines.push(l)},
  );
  const status = Object.fromEntries(results.map(r => [r.name, r]));
  assert.equal(status['pass.mjs'].ok, true);
  assert.equal(status['fail-1.mjs'].code, 3);
  assert.match(status['fail-2.mjs'].output, /boom/);
  assert.equal(status['hang.mjs'].timedOut, true);
  assert.equal(results.filter(r => !r.ok).length, 3);
  assert.equal(lines.length, 4);
  fs.rmSync(dir, {recursive: true, force: true});
});
