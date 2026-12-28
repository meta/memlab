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
 * Unit tests for auto-job promotion (auto-job.ts): a ladder call whose rungs
 * left to parse predict more than the foreground budget becomes a job; its
 * result (guardrail.ts) reaches `memlab_job_status` with its notes intact,
 * and its outcome and duration count in the session's usage.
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
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'auto-job.js'))) {
  console.error('check-auto-job: dist/auto-job.js is missing; build first.');
  process.exit(1);
}
const {shouldAutoJob, rungFilesOf, autoJobReply, backgroundByDefault} =
  await import(pathToFileURL(path.join(dist, 'auto-job.js')).href);
const hs = await import(pathToFileURL(path.join(dist, 'heap-state.js')).href);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-job-'));
const rung = name => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.alloc(2 * 1024 * 1024));
  return p;
};
const a = rung('rung_00.heapsnapshot');
const b = rung('rung_01.heapsnapshot');
process.env.MEMLAB_AUTO_JOB_MS = '150';

test('over the budget, a ladder call becomes a job', () => {
  const est = shouldAutoJob('memlab_ladder_probe', {paths: [a, b]});
  assert.equal(est.toParse, 2);
  assert.ok(est.ms > 150, `estimate ${est.ms}`);
  const reply = autoJobReply('memlab_ladder_probe', 'ab12', est, false);
  assert.match(
    reply,
    /2 rung\(s\) to parse, predicted ~1 s, over the 0 s foreground budget/,
  );
  // Not every job writes a note per rung (collection_diff writes none).
  assert.doesNotMatch(reply, /each rung/);
  assert.match(reply, /wait_s: 90\}\)`, which returns as soon as it finishes/);
});

test('under the budget, or opted out, it runs in the foreground', () => {
  assert.equal(shouldAutoJob('memlab_ladder_probe', {paths: [a]}), null);
  assert.equal(
    shouldAutoJob('memlab_ladder_probe', {paths: [a, b], background: false}),
    null,
  );
  assert.equal(shouldAutoJob('memlab_class_histogram', {paths: [a, b]}), null);
  // eval_across starts its own job with `async: true`.
  assert.equal(
    shouldAutoJob('memlab_eval_across', {paths: [a, b], async: true}),
    null,
  );
});

test('a tool that runs as a job by default does not say `background: true` was passed', async () => {
  const {z} = await import('zod');
  const own = z.boolean().optional().default(true).describe('x');
  assert.equal(backgroundByDefault(own), true);
  assert.equal(backgroundByDefault(z.boolean().optional()), false);
  const est = {ms: 0, toParse: 0, cached: 0, scanMs: 0};
  const reply = autoJobReply('memlab_growth_atlas', 'ab12', est, true, true);
  assert.doesNotMatch(reply, /`background: true`/);
  assert.match(reply, /runs as a job by default/);
  assert.match(
    autoJobReply('memlab_ladder_probe', 'ab12', est, true),
    /\(`background: true`\)/,
  );
});

test('`background: true` always starts a job', () => {
  assert.notEqual(
    shouldAutoJob('memlab_ladder_probe', {paths: [a], background: true}),
    null,
  );
});

test('a resident rung costs nothing', () => {
  hs.clearAllSnapshots();
  hs.setSnapshot({}, a, {
    fileName: 'rung_00.heapsnapshot',
    nodeCount: 1,
    edgeCount: 0,
    totalSize: 0,
    env: 'browser',
  });
  const est = shouldAutoJob('memlab_ladder_probe', {
    paths: [a, b],
    background: true,
  });
  assert.equal(est.cached, 1);
  assert.equal(est.toParse, 1);
  hs.clearAllSnapshots();
});

test('rung files come from paths, run_dir or a snapshot path', () => {
  const run = path.join(dir, 'run');
  fs.mkdirSync(run);
  fs.writeFileSync(
    path.join(run, 'run.json'),
    JSON.stringify({
      rungs: [
        {index: 0, path: a, cycles: 0},
        {index: 1, path: b, cycles: 10},
      ],
      totals: {cycles: 10},
    }),
  );
  assert.deepEqual(rungFilesOf({run_dir: run}), [a, b]);
  assert.deepEqual(rungFilesOf({snapshot: a}), [a]);
  assert.deepEqual(rungFilesOf({snapshot: 'handle-name'}), []);
});

test("include_settle without rungs counts every arm's settle rung", () => {
  const run = path.join(dir, 'run-ab');
  fs.mkdirSync(run);
  const on = rung('rung_99_settle.heapsnapshot');
  const off = rung('rung_98_settle_off.heapsnapshot');
  fs.writeFileSync(
    path.join(run, 'run.json'),
    JSON.stringify({
      rungs: [
        {index: 0, path: a, cycles: 0},
        {index: 1, path: b, cycles: 10},
      ],
      totals: {cycles: 10},
      settle_rung: {path: on, after_rung_index: 1},
      ab: {
        off: {rungs: [0], settle_rung: {path: off, after_rung_index: 0}},
        on: {rungs: [1]},
      },
    }),
  );
  assert.deepEqual(rungFilesOf({run_dir: run}), [a, b, on]);
  assert.deepEqual(
    new Set(rungFilesOf({run_dir: run, include_settle: true})),
    new Set([a, b, on, off]),
  );
});

test('a .gz rung is priced at its inflated size', () => {
  const gz = path.join(dir, 'rung_02.heapsnapshot.gz');
  fs.writeFileSync(gz, Buffer.alloc(512 * 1024));
  const plain = rung('rung_03.heapsnapshot');
  const g = shouldAutoJob('memlab_ladder_probe', {
    snapshot: gz,
    background: true,
  });
  const p = shouldAutoJob('memlab_ladder_probe', {
    snapshot: plain,
    background: true,
  });
  assert.equal(g.ms, p.ms);
});

test('cached rungs a whole-heap scan reads are priced by node count', () => {
  hs.clearAllSnapshots();
  process.env.MEMLAB_AUTO_JOB_MS = '90000';
  try {
    for (const p of [a, b]) {
      const m = hs.setSnapshot(
        {},
        p,
        {
          fileName: path.basename(p),
          nodeCount: 20e6,
          edgeCount: 0,
          totalSize: 0,
          env: 'browser',
        },
        {replace: false},
      );
      hs.setCachedHandle(m.handle, true);
    }
    const est = shouldAutoJob('memlab_collection_diff', {paths: [a, b]});
    assert.notEqual(est, null);
    assert.equal(est.toParse, 0);
    assert.equal(est.cached, 2);
    assert.ok(est.scanMs > 90000, `scan ${est.scanMs}`);
    assert.match(
      autoJobReply('memlab_collection_diff', 'cd01', est, false),
      /0 rung\(s\) to parse, 2 cached \(~\d+ s to scan\)/,
    );
    // A tool without a fixed whole-heap scan still prices them at 0.
    assert.equal(shouldAutoJob('memlab_ladder_probe', {paths: [a, b]}), null);
  } finally {
    process.env.MEMLAB_AUTO_JOB_MS = '150';
    hs.clearAllSnapshots();
  }
});

/** A server with the guardrail and the job tools, and a way to call a tool. */
async function guardedServer() {
  const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
  const {installAnalysisGuardrail} = await load('guardrail.js');
  const {registerJobs} = await load('tools/jobs.js');
  const handlers = new Map();
  const server = {
    server: {setRequestHandler: () => {}},
    tool: (...a) => {
      handlers.set(a[0], a.at(-1));
      return {enabled: true, enable() {}, disable() {}};
    },
  };
  installAnalysisGuardrail(server);
  registerJobs(server);
  const call = async (name, args) => {
    const r = await handlers.get(name)(args, {});
    return r.content.map(c => c.text).join('\n');
  };
  const collect = async started => {
    const id = /job `([0-9a-f]+)`/.exec(started)?.[1];
    assert.ok(id != null, started);
    return call('memlab_job_status', {job_id: id, wait_s: 10});
  };
  return {server, call, collect};
}

test('a job result keeps its explanatory notes until memlab_job_status shows them', async () => {
  const {z} = await import('zod');
  const {toolResult} = await import(
    pathToFileURL(path.join(dist, 'utils.js')).href
  );
  const {server, call, collect} = await guardedServer();
  const note =
    '_' +
    'This job-only note explains how to read the table above, and it is long enough to count as a standing note. '.repeat(
      2,
    ) +
    '_';
  server.tool(
    'memlab_ladder_probe',
    'fake',
    {paths: z.array(z.string()).optional()},
    async () => toolResult(`Result row\n\n${note}\n\nend`, null),
  );
  const text = await collect(
    await call('memlab_ladder_probe', {background: true}),
  );
  assert.ok(text.includes(note), text);
  assert.doesNotMatch(text, /already shown in this session were omitted/);
});

test("a job's error, timeout and duration count in session_usage", async () => {
  const {z} = await import('zod');
  const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
  const {toolResult} = await load('utils.js');
  const {ScanTimeoutError} = await load('analysis-budget.js');
  const {perfSnapshot, sessionUsage} = await load('perf-stats.js');
  const {server, call, collect} = await guardedServer();
  const run = async (name, body) => {
    server.tool(name, 'fake', {paths: z.array(z.string()).optional()}, body);
    return collect(await call(name, {background: true}));
  };
  const before = sessionUsage();
  await run('memlab_replicate', async () => {
    throw new Error('rung 3 failed to parse');
  });
  await run('memlab_settle_check', async () => {
    throw new ScanTimeoutError(1, 10);
  });
  await run('memlab_ab_compare', async () => {
    await new Promise(r => setTimeout(r, 200));
    return toolResult('fine', null);
  });
  const after = sessionUsage();
  assert.equal(after.errors - before.errors, 1);
  assert.equal(after.timeouts - before.timeouts, 1);
  const ab = perfSnapshot(1000).slowestTools.find(
    t => t.tool === 'memlab_ab_compare',
  );
  assert.equal(ab.count, 1);
  assert.ok(ab.lastMs >= 190, `${ab.lastMs} ms`);
});

test('with job polling off, a call becomes a job only when it asks for one or sets wait_s', () => {
  process.env.MEMLAB_SCAFFOLDS_OFF = 'job_polling';
  try {
    assert.equal(shouldAutoJob('memlab_ladder_probe', {paths: [a, b]}), null);
    assert.notEqual(
      shouldAutoJob('memlab_ladder_probe', {paths: [a, b], wait_s: 30}),
      null,
    );
    assert.notEqual(
      shouldAutoJob('memlab_ladder_probe', {paths: [a, b], background: true}),
      null,
    );
  } finally {
    delete process.env.MEMLAB_SCAFFOLDS_OFF;
  }
  assert.notEqual(shouldAutoJob('memlab_ladder_probe', {paths: [a, b]}), null);
});
