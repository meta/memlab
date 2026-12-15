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
 * A slow parse is visibly alive: a heartbeat line names the file, its size
 * and the time so far while the read runs, the parallel sidecar prewarm says
 * how many rungs it has parsed, and `memlab_leak_report` prewarms its settle
 * rung with the rungs and reads its counts from that sidecar.
 *
 *   npm run build-pkg && node scripts/check-parse-progress.mjs
 *
 * Runs against the BUILT dist/.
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
if (!fs.existsSync(path.join(dist, 'progress.js'))) {
  console.error(
    'check-parse-progress: dist/progress.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {runWithProgress, withHeartbeat} = await load('progress.js');
const {timedLoad} = await load('perf-stats.js');
const {sidecarPathFor} = await load('snapshot-index.js');
const {registerLeakReport} = await load('tools/leak-report.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parse-progress-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Run `fn` with a reporter that keeps its notes. */
async function withNotes(fn) {
  const notes = [];
  const result = await runWithProgress(
    {phase: () => {}, note: m => notes.push(m)},
    fn,
  );
  return {notes, result};
}

function withEnv(vars, fn) {
  const saved = Object.fromEntries(
    Object.keys(vars).map(k => [k, process.env[k]]),
  );
  for (const [k, v] of Object.entries(vars)) {
    if (v == null) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v == null) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

test('a heartbeat notes elapsed time while the work runs, and stops with it', async () => {
  await withEnv({MEMLAB_PROGRESS_HEARTBEAT_MS: '40'}, async () => {
    const {notes} = await withNotes(() =>
      withHeartbeat(
        s => `working, ${s}s`,
        () => sleep(300),
      ),
    );
    assert.ok(notes.length >= 3, notes.join('\n'));
    assert.ok(notes.every(n => /^working, \d+s$/.test(n)));
    const count = notes.length;
    await sleep(120);
    assert.equal(notes.length, count);
  });
  await withEnv({MEMLAB_PROGRESS_HEARTBEAT_MS: '0'}, async () => {
    const {notes} = await withNotes(() =>
      withHeartbeat(
        () => 'x',
        () => sleep(100),
      ),
    );
    assert.deepEqual(notes, []);
  });
});

test('a slow load says which file it is parsing, its size and the time so far', async () => {
  const file = path.join(dir, 'big.heapsnapshot');
  fs.writeFileSync(file, Buffer.alloc(3 * 1048576));
  await withEnv({MEMLAB_PROGRESS_HEARTBEAT_MS: '40'}, async () => {
    const {notes, result} = await withNotes(() =>
      timedLoad(file, 'load', async () => {
        await sleep(200);
        return {nodes: {length: 1}};
      }),
    );
    assert.equal(result.nodes.length, 1);
    assert.ok(notes.length >= 2, notes.join('\n'));
    assert.match(
      notes[0],
      /^still parsing big\.heapsnapshot \(3 MB\): \d+s so far$/,
    );
  });
});

class ProgressEntryFixture {}

function writeRound(round) {
  fs.mkdirSync(round, {recursive: true});
  const held = [];
  const paths = [0, 40, 80, 120, 120].map((count, i) => {
    while (held.length < count) held.push(new ProgressEntryFixture());
    globalThis.__progressFixture = held;
    return v8.writeHeapSnapshot(path.join(round, `rung_0${i}.heapsnapshot`));
  });
  delete globalThis.__progressFixture;
  fs.writeFileSync(
    path.join(round, 'run.json'),
    JSON.stringify({
      rungs: paths
        .slice(0, 4)
        .map((p, i) => ({index: i, path: p, cycles: i * 10})),
      settle_rung: {path: paths[4], after_rung_index: 3},
    }),
  );
  return paths;
}

async function leakReport(runDir) {
  let schema;
  let handler;
  registerLeakReport({
    tool: (_name, _description, shape, cb) => {
      schema = z.object(shape);
      handler = cb;
    },
  });
  const {notes, result} = await withNotes(() =>
    handler(
      schema.parse({
        run_dir: runDir,
        auto_baseline: false,
        compact: false,
        limit: 100,
      }),
      {},
    ),
  );
  return {notes, text: result.content.map(c => c.text ?? '').join('\n')};
}

test('leak_report prewarms the settle rung with the rungs, reports each parsed rung, and reads the settle counts from its sidecar', async () => {
  const inline = path.join(dir, 'inline');
  writeRound(inline);
  const serial = await withEnv({MEMLAB_NO_INDEX_CACHE: '1'}, () =>
    leakReport(inline),
  );

  const round = path.join(dir, 'prewarmed');
  const paths = writeRound(round);
  const prewarmed = await withEnv({MEMLAB_PREWARM_CONCURRENCY: '2'}, () =>
    leakReport(round),
  );
  const prewarmNotes = prewarmed.notes.filter(n => n.startsWith('prewarm:'));
  assert.ok(
    prewarmNotes.includes('prewarm: parsing 5 rungs in 2 parallel workers'),
    prewarmNotes.join('\n'),
  );
  assert.equal(
    prewarmNotes.filter(n => /^prewarm: parsed [1-5]\/5 rung_0\d/.test(n))
      .length,
    5,
    prewarmNotes.join('\n'),
  );
  assert.ok(fs.existsSync(sidecarPathFor(paths[4])));
  assert.ok(serial.notes.some(n => n.startsWith('loading rung_04')));
  assert.ok(
    !prewarmed.notes.some(n => n.startsWith('loading rung_04')),
    'the settle rung was parsed again instead of read from its sidecar',
  );

  const row = text =>
    text.split('\n').find(l => l.startsWith('| ProgressEntryFixture')) ?? '';
  assert.match(row(serial.text), /ProgressEntryFixture/, serial.text);
  assert.equal(row(prewarmed.text), row(serial.text));
});
