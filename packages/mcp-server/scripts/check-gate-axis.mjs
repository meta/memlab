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
 * The leak gate's `axis`: an adaptive poller that slows down once idle adds
 * one record per poll request, so its records per cycle fall while its
 * records per request stay one rate. Per request it reads `linear`.
 *
 *   npm run build-pkg && node scripts/check-gate-axis.mjs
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
if (!fs.existsSync(path.join(dist, 'tools/validate-finding.js'))) {
  console.error('check-gate-axis: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerValidateFinding} = await load('tools/validate-finding.js');
const {alternateAxis} = await load('tools/verdict-table.js');

function handlerOf(register) {
  let handler;
  let shape;
  register({
    tool: (_name, _description, schema, cb) => {
      shape = schema;
      handler = cb;
    },
  });
  return args => handler(z.object(shape).parse(args));
}
const textOf = r => r.content.map(c => c.text ?? '').join('\n');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-axis-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class PollRecordFixture {}

// One record per poll; the poll slows from every cycle to every few cycles.
const records = [130, 280, 320, 350, 370, 380];
const windows = [130, 150, 40, 30, 20, 10];
const files = records.map((count, i) => {
  globalThis.__pollFixture = Array.from(
    {length: count},
    () => new PollRecordFixture(),
  );
  const name = i < 5 ? `rung_0${i}_c${i * 10}` : 'rung_99_settle';
  return v8.writeHeapSnapshot(path.join(dir, `${name}.heapsnapshot`));
});
delete globalThis.__pollFixture;
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    rungs: files.slice(0, 5).map((p, i) => ({
      index: i,
      path: p,
      cycles: i * 10,
      elapsed_s: i * 60,
      requests: {
        total: windows[i] + 7,
        window_s: 60,
        top: [
          {path: '/api/poll', count: windows[i], status: {200: windows[i]}},
          {path: '/static/app.js', count: 7, status: {200: 7}},
        ],
      },
    })),
    settle_rung: {path: files[5], after_rung_index: 4},
  }),
);

test('the requests axis is cumulative and can keep one path', () => {
  const driven = files.slice(0, 5);
  assert.deepEqual(
    alternateAxis(dir, driven, 'requests', '/api/poll').axis,
    [130, 280, 320, 350, 370],
  );
  assert.deepEqual(
    alternateAxis(dir, driven, 'requests').axis,
    [137, 294, 341, 378, 405],
  );
  assert.deepEqual(
    alternateAxis(dir, driven, 'time').axis,
    [0, 60, 120, 180, 240],
  );
});

test('an axis_path that matches no request is refused, not a flat axis', () => {
  assert.throws(
    () => alternateAxis(dir, files.slice(0, 5), 'requests', '/api/pol1'),
    /`axis_path: "\/api\/pol1"` matches no request path/,
  );
  // A moved round whose run.json and rung list both name the archives.
  const moved = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-axis-moved-'));
  try {
    const rungs = JSON.parse(
      fs.readFileSync(path.join(dir, 'run.json'), 'utf8'),
    ).rungs.map(r => ({...r, path: `/orig/${path.basename(r.path)}.gz`}));
    fs.writeFileSync(path.join(moved, 'run.json'), JSON.stringify({rungs}));
    assert.deepEqual(
      alternateAxis(
        moved,
        files.slice(0, 5).map(f => path.join(moved, `${path.basename(f)}.gz`)),
        'time',
      ).axis,
      [0, 60, 120, 180, 240],
    );
  } finally {
    fs.rmSync(moved, {recursive: true, force: true});
  }
});

test('an adaptive poller is linear per request, not per cycle', async () => {
  const run = handlerOf(registerValidateFinding);
  const shapeRow = text =>
    text.split('\n').find(l => l.startsWith('| Shape `linear`')) ?? '';
  const perCycle = textOf(await run({key: 'PollRecordFixture', run_dir: dir}));
  assert.match(shapeRow(perCycle), /❌/, perCycle);
  const perRequest = textOf(
    await run({
      key: 'PollRecordFixture',
      run_dir: dir,
      axis: 'requests',
      axis_path: '/api/poll',
    }),
  );
  assert.match(
    perRequest,
    /Rate axis: requests whose path contains `\/api\/poll`/,
  );
  assert.match(shapeRow(perRequest), /✅/, perRequest);
  const refused = await run({
    key: 'PollRecordFixture',
    paths: files,
    axis: 'time',
  });
  assert.match(textOf(refused), /reads run\.json: pass `run_dir`/);
});
