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
 * React update-queue populations in the verdict table and the leak gate:
 * `update:<label>` counts the pending update records memlab_react_update_queues
 * names for that component or setter, per rung.
 *
 *   npm run build-pkg && node scripts/check-gate-update-queues.mjs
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
  console.error('check-gate-update-queues: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerValidateFinding, parsePopulation} = await load(
  'tools/validate-finding.js',
);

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-update-queues-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

/** A hook queue whose pending list holds `n` update records. */
function queueOf(n) {
  let head = null;
  for (let i = 0; i < n; i++) {
    // Not a number: a numeric field has no named edge in a Node snapshot.
    head = {
      action: false,
      lane: 'DefaultLane',
      hasEagerState: true,
      eagerState: false,
      next: head,
    };
  }
  return {pending: head, lanes: 0};
}

const files = [10, 20, 30, 40, 40].map((n, i) => {
  globalThis.__updateQueueFixture = queueOf(n);
  const name = i < 4 ? `rung_0${i}_c${i * 10}` : 'rung_99_settle';
  return v8.writeHeapSnapshot(path.join(dir, `${name}.heapsnapshot`));
});
delete globalThis.__updateQueueFixture;
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    rungs: files
      .slice(0, 4)
      .map((p, i) => ({index: i, path: p, cycles: i * 10})),
    settle_rung: {path: files[4], after_rung_index: 3},
  }),
);

test('`update:` is a population kind', () => {
  assert.deepEqual(parsePopulation('update:setFailed @ LivePoll'), {
    kind: 'update',
    key: 'setFailed @ LivePoll',
  });
});

test('the gate reads an update-queue population per rung', async () => {
  const run = handlerOf(registerValidateFinding);
  const text = textOf(
    await run({population: 'update:(unattributed)', run_dir: dir}),
  );
  assert.match(text, /### `\(unattributed\)` \(update\)/, text);
  // Ten more pending records per rung, all kept at settle.
  assert.match(
    text,
    /Per rung \(→ settle\): (\d+) → \d+ → \d+ → \d+ → \d+ · Shape linear · last-interval Δ \+10/,
    text,
  );
  assert.match(
    text,
    /survives settle\s*\| ✅ \| 100% of the growth kept/,
    text,
  );
});

test('each rung census is kept beside the rung for the next gate', async () => {
  const {readCensusFile} = await load('tools/verdict-table.js');
  const {censusFileFor} = await load('snapshot-index.js');
  // The gate above read every rung.
  for (const f of files) assert.ok(fs.existsSync(censusFileFor(f)), f);
  const saved = readCensusFile(files[3]);
  assert.ok(saved != null);
  assert.equal(saved.updates.counts.get('(unattributed)') > 0, true);
  assert.ok(saved.classes.size > 0);
  // A rung rewritten in place no longer matches its census.
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(files[3], later, later);
  assert.equal(readCensusFile(files[3]), null);
});

test('a census is not stamped with a rung that changed during its scan', async () => {
  const {readCensusFile, writeCensusFile} = await load(
    'tools/verdict-table.js',
  );
  const {censusFileFor} = await load('snapshot-index.js');
  const census = readCensusFile(files[0]);
  assert.ok(census != null);
  const st = fs.statSync(files[2]);
  fs.rmSync(censusFileFor(files[2]), {force: true});
  writeCensusFile(files[2], census, {
    size: st.size,
    mtimeMs: st.mtimeMs - 5000,
  });
  assert.equal(fs.existsSync(censusFileFor(files[2])), false);
  writeCensusFile(files[2], census, st);
  assert.ok(fs.existsSync(censusFileFor(files[2])));
  // A write that fails leaves no temp file behind.
  const target = censusFileFor(files[1]);
  fs.rmSync(target, {force: true});
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep'), '');
  writeCensusFile(files[1], census, fs.statSync(files[1]));
  assert.deepEqual(
    fs.readdirSync(dir).filter(f => f.endsWith('.tmp')),
    [],
  );
  fs.rmSync(target, {recursive: true, force: true});
});

test('a census read from its file counts as a cached rung, not a parse', async () => {
  const {computeVerdictTable} = await load('tools/verdict-table.js');
  const {runWithRungStats} = await load('snapshot-borrow.js');
  const run = () =>
    runWithRungStats(() =>
      computeVerdictTable({run_dir: dir, top: 10, include_settle: true}),
    );
  // The first call rescans the rung a test above rewrote; the second reads
  // every census and parses none.
  const first = (await run()).stats;
  assert.equal(first.parsed + first.cached, files.length);
  const {stats} = await run();
  assert.equal(stats.parsed, 0);
  assert.equal(stats.cached, files.length);
});
