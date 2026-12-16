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
 * `memlab_round_digest` on a round with no battery leak report says whether
 * the battery has not run, is still running, or finished without one, and
 * does not steer to a parallel `memlab_leak_report` while it runs.
 *
 *   npm run build-pkg && node scripts/check-digest-battery-state.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import {after, test} from 'node:test';
import os from 'os';
import path from 'path';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {z} = await import('zod');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-battery-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

const mod = await load('tools/round-digest.js');
let shape = null;
let handler = null;
mod.registerRoundDigest({
  tool: (...a) => {
    if (a[0] === 'memlab_round_digest') {
      shape = a.find((x, i) => i > 0 && x != null && typeof x === 'object');
      handler = a.at(-1);
    }
  },
});
const digest = async args => {
  const res = await handler(z.object(shape).parse(args), {});
  return res.content.map(c => c.text).join('\n');
};

function makeRound(name, markers) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, 'analysis'), {recursive: true});
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      run_id: name,
      rungs: [0, 50].map((c, i) => ({
        index: i,
        path: path.join(dir, `rung_0${i}_c${c}.heapsnapshot`),
        cycles: c,
      })),
      totals: {cycles: 50, ok: 50, fail: 0},
    }),
  );
  for (const m of markers) {
    fs.writeFileSync(path.join(dir, 'analysis', m), '{}');
  }
  return dir;
}

const steer = t => t.trimEnd().split('\n').at(-1);

test('no battery: says it has not run and names leak_report', async () => {
  const dir = makeRound('none', []);
  assert.equal(mod.batteryStateOf(dir), 'not-run');
  const text = await digest({run_dir: dir, compact: false});
  assert.match(text, /not measured — the analysis battery has not run/);
  assert.match(steer(text), /memlab_leak_report\(/);
});

test('battery started: says not yet and does not steer to leak_report', async () => {
  const dir = makeRound('running', ['battery.partial.json']);
  assert.equal(mod.batteryStateOf(dir), 'started');
  const text = await digest({run_dir: dir, compact: false});
  assert.match(
    text,
    /not measured yet — the analysis battery has started .*`battery\.done\.json`/,
  );
  assert.doesNotMatch(text, /has not run/);
  assert.doesNotMatch(steer(text), /memlab_leak_report\(/);
});

test('battery done without a leak report: says so', async () => {
  const dir = makeRound('done', ['battery.partial.json', 'battery.done.json']);
  assert.equal(mod.batteryStateOf(dir), 'done');
  const text = await digest({run_dir: dir, compact: false});
  assert.match(text, /finished without a leak report/);
  assert.match(steer(text), /memlab_leak_report\(/);
});

test('battery started long ago and never finished: stale, steers to leak_report', async () => {
  const dir = makeRound('stale', ['battery.partial.json']);
  const partial = path.join(dir, 'analysis', 'battery.partial.json');
  const old = new Date(Date.now() - mod.BATTERY_STALE_MS - 60_000);
  fs.utimesSync(partial, old, old);
  assert.equal(mod.batteryStateOf(dir), 'stale');
  const text = await digest({run_dir: dir, compact: false});
  assert.match(
    text,
    /has not updated `battery\.partial\.json` .* most likely died/,
  );
  assert.doesNotMatch(text, /call again once/);
  assert.match(steer(text), /memlab_leak_report\(/);
});
