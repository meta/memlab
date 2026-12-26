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
 * `memlab_job_status` returns a finished job's `structuredContent` with its
 * text (a call moved to a job kept only the text), and the wait note of a
 * `memlab_job_status` call does not name the job that call collects. A
 * job's progress goes to stderr as `[<tool>] …` lines, which memlab-cli
 * prints while it waits for the job.
 *
 *   npm run build-pkg && node scripts/check-job-status-structured.mjs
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
process.env.MEMLAB_STATE_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'job-status-structured-'),
);
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerJobs, startJob} = await load('tools/jobs.js');
const {waitNote} = await load('loop-stall.js');
const {toolResult} = await load('utils.js');
const {currentProgress} = await load('progress.js');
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

test('a finished job hands back its structuredContent', async () => {
  const rows = [{class: 'Foo', verdict: 'leak'}];
  const job = startJob('memlab_fake_table', async () => ({
    ...toolResult('## Table', null),
    structuredContent: {rows},
  }));
  assert.equal(typeof job, 'object');
  const res = await handler(
    z.object(shape).parse({job_id: job.id, wait_s: 5}),
    {},
  );
  assert.match(res.content[0].text, /\*\*done\*\*[\s\S]*## Table/);
  assert.deepEqual(res.structuredContent, {rows});
});

test('a text-only job answers without structuredContent', async () => {
  const job = startJob('memlab_fake_text', async () =>
    toolResult('plain', null),
  );
  const res = await handler(
    z.object(shape).parse({job_id: job.id, wait_s: 5}),
    {},
  );
  assert.equal(res.structuredContent, undefined);
});

test('the wait note skips the job being collected, not another one', async () => {
  // The earlier tests' jobs must have ended before this stall starts.
  await new Promise(resolve => setTimeout(resolve, 20));
  const job = startJob(
    'memlab_fake_slow',
    () =>
      new Promise(resolve => setTimeout(() => resolve(toolResult('x')), 50)),
  );
  const stall = {start: job.startedAt, end: Date.now() + 10};
  assert.match(waitNote(stall) ?? '', new RegExp(`\`${job.id}\``));
  assert.equal(waitNote(stall, job.id), null);
  await handler(z.object(shape).parse({job_id: job.id, wait_s: 5}), {});
});

test("a job's progress reaches stderr as tool-labelled lines", async () => {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return write.call(process.stderr, chunk, ...rest);
  };
  try {
    const job = startJob('memlab_fake_ladder', async () => {
      currentProgress().phase(2, 5, 'rung 2 of 5');
      currentProgress().note?.('loaded rung_02');
      return toolResult('done', null);
    });
    await handler(z.object(shape).parse({job_id: job.id, wait_s: 5}), {});
  } finally {
    process.stderr.write = write;
  }
  assert.ok(lines.includes('[fake_ladder 2/5] rung 2 of 5\n'), lines.join(''));
  assert.ok(lines.includes('[fake_ladder] loaded rung_02\n'), lines.join(''));
});
