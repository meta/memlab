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
 * Unit tests for `memlab_hypothesis_sweep` (tools/hypothesis-sweep.ts): the
 * probe library on a settle rung, and the diff against the previous round of
 * the same combo, found through the per-combo ledger.
 *
 *   npm run build-pkg && node scripts/check-hypothesis-sweep.mjs
 *
 * Runs against the BUILT dist/. Each round's settle rung is a real heap
 * snapshot of this process, taken with a different number of pending
 * promises and deleted Map entries alive.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'hypothesis-sweep.js'))) {
  console.error('check-hypothesis-sweep: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {
  registerHypothesisSweep,
  previousEntry,
  previousBaseline,
  roundLabel,
  setupDifferences,
  comboKey,
  SWEEP_PROBES,
} = await load('tools/hypothesis-sweep.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

let handler;
registerHypothesisSweep({
  tool: (_n, _d, _s, cb) => {
    handler = cb;
  },
});
const textOf = r => r.content.map(c => c.text ?? '').join('\n');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hypothesis-sweep-'));
process.env.MEMLAB_STATE_DIR = path.join(root, 'state');

/** One round dir whose settle rung holds `pending` never-settling promises. */
function makeRound(name, {combo, started, pending, deleted, environment}) {
  const dir = path.join(root, 'sweep', name);
  fs.mkdirSync(path.join(dir, 'snapshots'), {recursive: true});
  const held = [];
  for (let i = 0; i < pending; i++) {
    const p = new Promise(() => {});
    p.then(() => i);
    held.push(p);
  }
  const m = new Map();
  for (let i = 0; i < 64; i++) m.set(i, {i});
  for (let i = 0; i < deleted; i++) m.delete(i);
  globalThis.sweepFixture = {held, m};
  const snap = v8.writeHeapSnapshot(
    path.join(dir, 'snapshots', 'rung_99_settle.heapsnapshot'),
  );
  delete globalThis.sweepFixture;
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      app: 'fixture-app',
      started_epoch: started,
      config: {combos: [combo]},
      settle_rung: {path: snap},
      ...(environment != null ? {environment} : {}),
    }),
  );
  return dir;
}

const r1 = makeRound('r1', {
  combo: 'open-x',
  started: 100,
  pending: 5,
  deleted: 0,
});
const other = makeRound('r2', {
  combo: 'open-y',
  started: 150,
  pending: 40,
  deleted: 0,
});
const r3 = makeRound('r3', {
  combo: 'open-x',
  started: 200,
  pending: 60,
  deleted: 40,
});

test('previousEntry: latest earlier round, never itself', () => {
  const e = (run_dir, started_epoch) => ({
    run_dir,
    started_epoch,
    round: run_dir,
    values: {},
  });
  const entries = [e('/a', 10), e('/b', 30), e('/c', 50)];
  assert.equal(
    previousEntry(entries, {runDir: '/c', startedEpoch: 50}).run_dir,
    '/b',
  );
  assert.equal(
    previousEntry(entries, {runDir: '/x', startedEpoch: 20}).run_dir,
    '/a',
  );
  assert.equal(previousEntry(entries, {runDir: '/a', startedEpoch: 10}), null);
  assert.equal(comboKey('app', ['b', 'a']), comboKey('app', ['a', 'b']));
});

test('first round of a combo is a baseline; the next one diffs against it, not another combo', async () => {
  const out1 = path.join(root, 'out1');
  const t1 = textOf(await handler({run_dir: r1, out_dir: out1, record: true}));
  assert.match(t1, /No earlier round of `open-x` is recorded/, t1);
  const j1 = JSON.parse(
    fs.readFileSync(path.join(out1, 'hypothesis_sweep.json'), 'utf8'),
  );
  assert.ok(j1.values.pending_promises >= 5, JSON.stringify(j1.values));
  assert.equal(Object.keys(j1.values).length, SWEEP_PROBES.length);

  await handler({
    run_dir: other,
    out_dir: path.join(root, 'out2'),
    record: true,
  });

  const out3 = path.join(root, 'out3');
  const t3 = textOf(await handler({run_dir: r3, out_dir: out3, record: false}));
  assert.match(
    t3,
    /Compared with \*\*r1\*\*, the previous round of `open-x`/,
    t3,
  );
  assert.match(
    t3,
    /\| `pending_promises` +\| \d+ +\| \d+ +\| \+\d+ +\| ↑ \|/,
    t3,
  );
  assert.match(t3, /`map_set_deleted_slots`[^\n]*↑/, t3);
  assert.match(
    t3,
    /probe\(s\) rose since r1:\*\* [^\n]*`pending_promises`/,
    t3,
  );
  const j3 = JSON.parse(
    fs.readFileSync(path.join(out3, 'hypothesis_sweep.json'), 'utf8'),
  );
  assert.equal(j3.previous.round, 'r1');
  assert.ok(j3.values.pending_promises - j1.values.pending_promises >= 50);
  assert.ok(j3.values.map_set_deleted_slots >= 30, JSON.stringify(j3.values));

  // record: false left r1 as the combo's latest.
  const again = textOf(await handler({run_dir: r3, out_dir: out3}));
  assert.match(again, /Compared with \*\*r1\*\*/);
});

test('previousBaseline: a probe that failed last round compares with the one before', () => {
  const probe = SWEEP_PROBES[0].name;
  const e = (round, started_epoch, v) => ({
    run_dir: `/${round}`,
    started_epoch,
    round,
    values: {[probe]: v},
  });
  const entries = [e('a', 10, 10), e('b', 20, null)];
  const base = previousBaseline(entries, {runDir: '/c', startedEpoch: 30});
  assert.equal(base.entry.round, 'b');
  assert.equal(base.entry.values[probe], 10);
  assert.deepEqual(base.from, {[probe]: 'a'});
  assert.deepEqual(
    base.rounds.map(r => r.round),
    ['b', 'a'],
  );
  assert.equal(
    previousBaseline(entries, {runDir: '/a', startedEpoch: 10}),
    null,
  );
});

test('previousBaseline: a source round is the entry it came from, not every round of that name', () => {
  const probe = SWEEP_PROBES[0].name;
  const e = (run_dir, started_epoch, v, browser_version) => ({
    run_dir,
    round: path.basename(run_dir),
    started_epoch,
    values: {[probe]: v},
    setup: {dev_build: true, browser_version, served_revision: null},
  });
  const entries = [
    e('/sweepA/round_01', 10, 10, 'Chrome/140'),
    e('/sweepA/round_02', 20, null, 'Chrome/140'),
    e('/sweepB/round_01', 40, 99, 'Chrome/141'),
  ];
  const base = previousBaseline(entries, {
    runDir: '/sweepA/round_03',
    startedEpoch: 30,
  });
  assert.equal(base.entry.round, 'round_02');
  assert.deepEqual(base.from, {[probe]: 'sweepA/round_01'});
  assert.deepEqual(
    base.rounds.map(r => r.run_dir),
    ['/sweepA/round_02', '/sweepA/round_01'],
  );
  const me = {dev_build: true, browser_version: 'Chrome/140'};
  assert.deepEqual(
    base.rounds.flatMap(r => setupDifferences(r, me)),
    [],
  );
  assert.equal(roundLabel(entries[1], entries), 'round_02');
});

test('an unreadable ledger is reported and left as it is', async () => {
  const file = path.join(process.env.MEMLAB_STATE_DIR, 'hypothesis-sweep.json');
  const before = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, `${before}x`);
  const t = textOf(
    await handler({
      run_dir: r3,
      out_dir: path.join(root, 'out4'),
      record: true,
    }),
  );
  assert.match(t, /is unreadable[^\n]*NOT recorded/, t);
  assert.equal(fs.readFileSync(file, 'utf8'), `${before}x`);
  fs.writeFileSync(file, before);
});

test('a mis-shaped ledger is reported as unreadable, not a crash', async () => {
  const file = path.join(process.env.MEMLAB_STATE_DIR, 'hypothesis-sweep.json');
  const before = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(
    file,
    JSON.stringify({[comboKey('fixture-app', ['open-x'])]: {}}),
  );
  const out = path.join(root, 'out5');
  const t = textOf(await handler({run_dir: r3, out_dir: out, record: true}));
  assert.match(t, /is unreadable \("[^"]+" is not a list of rounds\)/, t);
  assert.ok(fs.existsSync(path.join(out, 'hypothesis_sweep.json')));
  fs.writeFileSync(file, before);
});

test('an undated round is kept when the combo is full', async () => {
  const file = path.join(process.env.MEMLAB_STATE_DIR, 'hypothesis-sweep.json');
  const before = fs.readFileSync(file, 'utf8');
  const key = comboKey('fixture-app', ['open-z']);
  const dated = Array.from({length: 20}, (_, i) => ({
    round: `d${i}`,
    run_dir: `/dated/${i}`,
    started_epoch: 10 + i,
    settle_rung: '/x',
    values: {},
  }));
  fs.writeFileSync(file, JSON.stringify({...JSON.parse(before), [key]: dated}));
  const undated = makeRound('undated', {
    combo: 'open-z',
    started: undefined,
    pending: 1,
    deleted: 0,
  });
  await handler({
    run_dir: undated,
    out_dir: path.join(root, 'out6'),
    record: true,
  });
  const list = JSON.parse(fs.readFileSync(file, 'utf8'))[key];
  assert.equal(list.length, 20);
  assert.equal(list.at(-1).round, 'undated');
  fs.writeFileSync(file, before);
});

test('a round with no start time ranks by when it was recorded', () => {
  const e = (round, started_epoch, recorded_epoch) => ({
    run_dir: `/${round}`,
    started_epoch,
    recorded_epoch,
    round,
    values: {},
  });
  // Undated rounds recorded long ago rank below a dated round started since.
  const entries = [e('u1', null, 100), e('u2', null, 200), e('d', 300, 301)];
  assert.equal(
    previousEntry(entries, {runDir: '/x', startedEpoch: null}).round,
    'd',
  );
  assert.equal(
    previousEntry([e('u', null, 500), e('d', 300, 301)], {
      runDir: '/x',
      startedEpoch: null,
    }).round,
    'u',
  );
});

test('a full combo of undated rounds keeps a newly recorded dated round', async () => {
  const file = path.join(process.env.MEMLAB_STATE_DIR, 'hypothesis-sweep.json');
  const before = fs.readFileSync(file, 'utf8');
  const key = comboKey('fixture-app', ['open-w']);
  const undated = Array.from({length: 20}, (_, i) => ({
    round: `u${i}`,
    run_dir: `/undated/${i}`,
    started_epoch: null,
    recorded_epoch: 1000 + i,
    settle_rung: '/x',
    values: {},
  }));
  fs.writeFileSync(
    file,
    JSON.stringify({...JSON.parse(before), [key]: undated}),
  );
  const dated = makeRound('dated', {
    combo: 'open-w',
    started: Math.round(Date.now() / 1000),
    pending: 1,
    deleted: 0,
  });
  await handler({
    run_dir: dated,
    out_dir: path.join(root, 'out8'),
    record: true,
  });
  const list = JSON.parse(fs.readFileSync(file, 'utf8'))[key];
  assert.equal(list.length, 20);
  assert.equal(list.at(-1).round, 'dated');
  fs.writeFileSync(file, before);
});

test('a round on another build or browser is shown but flags nothing', async () => {
  const file = path.join(process.env.MEMLAB_STATE_DIR, 'hypothesis-sweep.json');
  const before = fs.readFileSync(file, 'utf8');
  const env = (dev_build, browser_version) => ({dev_build, browser_version});
  const a = makeRound('va', {
    combo: 'open-v',
    started: 100,
    pending: 2,
    deleted: 0,
    environment: env(true, 'Chrome/140'),
  });
  const b = makeRound('vb', {
    combo: 'open-v',
    started: 200,
    pending: 80,
    deleted: 0,
    environment: env(false, 'Chrome/141'),
  });
  await handler({run_dir: a, out_dir: path.join(root, 'out9'), record: true});
  const out = path.join(root, 'out10');
  const t = textOf(await handler({run_dir: b, out_dir: out, record: true}));
  assert.match(
    t,
    /Not comparable: va measured a dev build and this round a production-like build; va ran in Chrome\/140/,
    t,
  );
  assert.doesNotMatch(t, /↑|probe\(s\) rose/, t);
  const j = JSON.parse(
    fs.readFileSync(path.join(out, 'hypothesis_sweep.json'), 'utf8'),
  );
  assert.equal(j.incomparable.length, 2);
  assert.deepEqual(
    setupDifferences(
      {
        round: 'p',
        setup: {dev_build: null, browser_version: null, served_revision: 'abc'},
      },
      {dev_build: true, browser_version: 'x', served_revision: 'def'},
    ),
    ['p was served abc and this round def'],
  );
  assert.deepEqual(setupDifferences({round: 'old', values: {}}, j.setup), []);
  fs.writeFileSync(file, before);
});

test('a ledger that cannot be written still answers and says so', async t => {
  const state = path.join(root, 'readonly-state');
  fs.mkdirSync(state);
  fs.chmodSync(state, 0o500);
  try {
    fs.writeFileSync(path.join(state, 'probe'), '');
    t.skip('the directory is writable here (running as root)');
    return;
  } catch {
    // Expected: not writable.
  }
  const saved = process.env.MEMLAB_STATE_DIR;
  process.env.MEMLAB_STATE_DIR = state;
  try {
    const out = path.join(root, 'out7');
    const text = textOf(
      await handler({run_dir: r1, out_dir: out, record: true}),
    );
    assert.match(text, /could not be written[^\n]*NOT recorded/, text);
    assert.match(text, /\| `pending_promises` /, text);
    assert.ok(fs.existsSync(path.join(out, 'hypothesis_sweep.json')));
  } finally {
    process.env.MEMLAB_STATE_DIR = saved;
    fs.chmodSync(state, 0o700);
  }
});

test('a settle rung compressed in place is read from its archive', async () => {
  const dir = makeRound('gz', {
    combo: 'open-z',
    started: 300,
    pending: 3,
    deleted: 0,
  });
  const rung = path.join(dir, 'snapshots', 'rung_99_settle.heapsnapshot');
  fs.writeFileSync(`${rung}.gz`, zlib.gzipSync(fs.readFileSync(rung)));
  fs.rmSync(rung);
  const r = await handler({
    run_dir: dir,
    out_dir: path.join(root, 'out-gz'),
    record: false,
  });
  assert.ok(!r.isError, textOf(r));
  assert.match(textOf(r), /\| `pending_promises` /);
});

test('a round with no settle rung is refused', async () => {
  const dir = path.join(root, 'sweep', 'nosettle');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({app: 'fixture-app', config: {combos: ['open-x']}}),
  );
  const r = await handler({run_dir: dir});
  assert.ok(r.isError);
  assert.match(textOf(r), /has no settle rung/);
});
