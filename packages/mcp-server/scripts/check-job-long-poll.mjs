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
 * `memlab_job_status` long-polling (tools/jobs.ts): `wait_s` returns as soon
 * as the job finishes, a running job is one compact `{state, pct, eta_s}`
 * line (its notes behind `detail: "notes"`), and `jobProgress` reads the
 * percent and ETA from the job's phases or its prediction. The job ledger
 * (job-ledger.ts) is readable by this user only. A job names its stage
 * (`phase`), and a snapshot load run as a job names its load stages and
 * gives its predicted time once the file header is read, counted from the
 * end of the fetch.
 *
 *   npm run build-pkg && node scripts/check-job-long-poll.mjs
 *
 * Runs against the BUILT dist/, with fake slow jobs.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'jobs.js'))) {
  console.error(
    'check-job-long-poll: dist/tools/jobs.js is missing; build first.',
  );
  process.exit(1);
}
process.env.MEMLAB_STATE_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'job-long-poll-'),
);
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {jobProgress, registerJobs, startJob} = await load('tools/jobs.js');
const {currentProgress} = await load('progress.js');
const {toolResult} = await load('utils.js');
const {loadJobExtra, registerLoadSnapshot} = await load(
  'tools/load-snapshot.js',
);
const {z} = await import('zod');

let shape;
let handler;
registerJobs({
  tool: (...a) => {
    if (a[0] !== 'memlab_job_status') return;
    shape = a[2];
    handler = a.at(-1);
  },
});
const status = async args => {
  const r = await handler(z.object(shape).parse(args), {});
  return r.content.map(c => c.text).join('\n');
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** A job that reports `phases` steps, one every `stepMs`, then answers. */
function slowJob(phases, stepMs, opts = {}) {
  return startJob(
    'memlab_fake_slow',
    async () => {
      for (let i = 1; i <= phases; i++) {
        currentProgress().phase(i, phases, `rung ${i}`);
        await sleep(stepMs);
      }
      return toolResult('the full slow result', null);
    },
    null,
    opts,
  );
}

test('wait_s returns as soon as the job finishes, not when the wait ends', async () => {
  const job = slowJob(2, 400);
  const started = Date.now();
  const text = await status({job_id: job.id, wait_s: 30});
  const took = Date.now() - started;
  assert.ok(took < 5000, `took ${took} ms`);
  assert.match(text, /\*\*done\*\*/);
  assert.match(text, /the full slow result/);
});

test('the job ledger and its result file are readable by this user only', async () => {
  const job = slowJob(1, 10);
  await status({job_id: job.id, wait_s: 30});
  const dir = path.join(process.env.MEMLAB_STATE_DIR, 'jobs');
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const files = fs.readdirSync(dir).filter(f => f.startsWith(job.id));
  assert.deepEqual(files.sort(), [`${job.id}.json`, `${job.id}.md`]);
  for (const f of files) {
    assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600, f);
  }
});

test('a running job is one compact {state, pct, eta_s} line', async () => {
  const job = slowJob(4, 600, {predictedMs: 2400});
  await sleep(700);
  const text = await status({job_id: job.id});
  const [first, hint] = text.split('\n');
  const p = JSON.parse(first);
  assert.equal(p.job_id, job.id);
  assert.equal(p.state, 'running');
  // In step 2 of 4: one done.
  assert.equal(p.pct, 25);
  assert.equal(typeof p.eta_s, 'number');
  assert.match(hint, /wait_s: 90/);
  assert.ok(text.length < 400, text);
  assert.doesNotMatch(text, /rung 1/);
  // The old reply: the notes.
  const notes = await status({job_id: job.id, detail: 'notes'});
  assert.match(notes, /\*\*running\*\*/);
  assert.match(notes, /2\/4 rung 2/);
  // A short wait that ends first returns the progress, not an error.
  const short = await status({job_id: job.id, wait_s: 0.2});
  assert.equal(JSON.parse(short.split('\n')[0]).state, 'running');
  await status({job_id: job.id, wait_s: 30});
});

test('wait_s takes up to the cap; a negative wait is refused', () => {
  assert.equal(
    z.object(shape).safeParse({job_id: 'x', wait_s: 90}).success,
    true,
  );
  assert.equal(
    z.object(shape).safeParse({job_id: 'x', wait_s: -1}).success,
    false,
  );
});

test('jobProgress: phases first, else the prediction, capped at 99%', () => {
  const base = {
    status: 'running',
    startedAt: 0,
    finishedAt: null,
    predictedMs: null,
    phase: null,
  };
  assert.deepEqual(jobProgress(base, 5000), {
    state: 'running',
    pct: null,
    eta_s: null,
    elapsed_s: 5,
  });
  assert.deepEqual(jobProgress({...base, predictedMs: 20000}, 5000), {
    state: 'running',
    pct: 25,
    eta_s: 15,
    elapsed_s: 5,
  });
  // Past the prediction: 99%, no ETA rather than a negative one.
  assert.deepEqual(jobProgress({...base, predictedMs: 4000}, 9000), {
    state: 'running',
    pct: 99,
    eta_s: null,
    elapsed_s: 9,
  });
  // Entering step 3 of 4 after 10 s: 2 done at 5 s each, one to go.
  assert.deepEqual(
    jobProgress(
      {...base, predictedMs: 4000, phase: {step: 3, total: 4}},
      10000,
    ),
    {state: 'running', pct: 50, eta_s: 10, elapsed_s: 10},
  );
  assert.deepEqual(jobProgress({...base, status: 'done', finishedAt: 3000}), {
    state: 'done',
    pct: 100,
    eta_s: 0,
    elapsed_s: 3,
  });
});

test('a job that names its stage and predicts its time reports both', async () => {
  let release;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const job = startJob('memlab_fake_load', async () => {
    currentProgress().stage?.('parse + dominator pass');
    currentProgress().predict?.(60_000);
    await gate;
    return toolResult('loaded', null);
  });
  await sleep(50);
  const p = JSON.parse((await status({job_id: job.id})).split('\n')[0]);
  assert.equal(p.phase, 'parse + dominator pass');
  assert.equal(typeof p.pct, 'number');
  assert.equal(typeof p.eta_s, 'number');
  release();
  await status({job_id: job.id, wait_s: 30});
});

test('a prediction made after a fetch counts the time the fetch took', async () => {
  let release;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const job = startJob('memlab_fake_load', async () => {
    currentProgress().stage?.('resolve / fetch');
    await sleep(3000);
    currentProgress().predict?.(2000);
    await gate;
    return toolResult('loaded', null);
  });
  await sleep(3200);
  const p = JSON.parse((await status({job_id: job.id})).split('\n')[0]);
  // Read from the job's start, a 2 s prediction would already be past: 99%
  // and no ETA for the whole parse.
  assert.ok(p.pct < 99, JSON.stringify(p));
  assert.equal(typeof p.eta_s, 'number', JSON.stringify(p));
  assert.ok(p.eta_s >= 1 && p.eta_s <= 2, JSON.stringify(p));
  release();
  await status({job_id: job.id, wait_s: 30});
});

test('a snapshot load run as a job names its stages and predicts its time', async () => {
  let loadShape;
  let loadHandler;
  registerLoadSnapshot({
    tool: (...a) => {
      loadShape = a[2];
      loadHandler = a.at(-1);
    },
  });
  const file = v8.writeHeapSnapshot(
    path.join(process.env.MEMLAB_STATE_DIR, 'job-load.heapsnapshot'),
  );
  const stages = [];
  const predicted = [];
  const reporter = {
    phase: () => {},
    stage: label => stages.push(label),
    predict: ms => predicted.push(ms),
  };
  const r = await loadHandler(
    z.object(loadShape).parse({file_path: file, quiet: true}),
    loadJobExtra({}, reporter),
  );
  assert.notEqual(r.isError, true, JSON.stringify(r).slice(0, 400));
  assert.deepEqual(stages.slice(0, 3), [
    'resolve / fetch',
    'guards',
    'parse + dominator pass',
  ]);
  assert.ok(stages.includes('index'), stages.join(', '));
  assert.equal(predicted.length, 1);
  assert.ok(predicted[0] > 0);
});
