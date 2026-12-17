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
 * `segment: "all"` on a split round: every answer opens with a CAVEATED line
 * and the call's `tool_call` record carries `caveat` and `spans_isolates`,
 * so a spanning analysis cannot read as clean (spanning-caveat.ts, applied by
 * the guardrail to every tool).
 *
 *   npm run build-pkg && node scripts/check-spanning-caveat.mjs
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

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {spannedIsolates, spanningRecordFields, withSpanningCaveat} =
  await load('spanning-caveat.js');
const {installAnalysisGuardrail} = await load('guardrail.js');
const {toolResult} = await load('utils.js');
const {z} = await import('zod');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spanning-caveat-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

function round(name, splits) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, {recursive: true});
  const rungs = [0, 20, 40, 60].map((cycles, index) => ({
    index,
    path: path.join(dir, `rung_0${index}_c${cycles}.heapsnapshot`),
    cycles,
  }));
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs,
      totals: {cycles: 60},
      ladder_splits_after_rung: splits,
    }),
  );
  return dir;
}

const split = round('split', [1]);
const whole = round('whole', []);

test('only segment "all" on a split round spans isolates', () => {
  assert.equal(spannedIsolates({run_dir: split, segment: 'all'}), 2);
  assert.equal(spannedIsolates({round: split, segment: 'all'}), 2);
  assert.equal(spannedIsolates({round: whole, segment: 'all'}), 0);
  assert.equal(spannedIsolates({run_dir: split, segment: 0}), 0);
  assert.equal(spannedIsolates({run_dir: whole, segment: 'all'}), 0);
  assert.equal(spannedIsolates({run_dir: '/no/such/round', segment: 'all'}), 0);
  assert.deepEqual(spanningRecordFields(2), {
    caveat: 'CAVEATED',
    spans_isolates: 2,
  });
  assert.deepEqual(spanningRecordFields(0), {});
});

test('the caveat opens markdown, is a field of JSON, and skips errors', () => {
  const md = withSpanningCaveat(toolResult('## Report', null), 3);
  assert.match(
    md.content[0].text,
    /^\*\*CAVEATED — `segment: "all"` spans 3 V8 isolates\.\*\*.*\n\n## Report/s,
  );
  const json = withSpanningCaveat(
    toolResult('{"tool":"x","rows":[]}', null),
    2,
  );
  const parsed = JSON.parse(json.content[0].text);
  assert.match(parsed.spanning_caveat, /^\*\*CAVEATED/);
  assert.deepEqual(parsed.rows, []);
  const err = {content: [{type: 'text', text: 'Error: no'}], isError: true};
  assert.equal(withSpanningCaveat(err, 2).content[0].text, 'Error: no');
});

function fakeServer() {
  const handlers = new Map();
  let wrapped = null;
  const server = {
    server: {
      setRequestHandler: (_schema, h) => {
        wrapped = h;
      },
    },
    tool: (...a) => {
      handlers.set(a[0], {shape: a[2], handler: a[a.length - 1]});
      return {};
    },
  };
  installAnalysisGuardrail(server);
  server.server.setRequestHandler({}, async req => {
    const {shape, handler} = handlers.get(req.params.name);
    return handler(z.object(shape).parse(req.params.arguments ?? {}), {});
  });
  const call = (name, args) =>
    wrapped({method: 'tools/call', params: {name, arguments: args}}, {});
  return {server, call};
}

test('every tool through the guardrail: the answer and the record say CAVEATED', async () => {
  const recordFile = path.join(tmp, 'records.jsonl');
  process.env.MEMLAB_RECORD_FILE = recordFile;
  try {
    const {server, call} = fakeServer();
    server.tool(
      'memlab_fake_ladder',
      'fake',
      {
        run_dir: z.string().optional(),
        segment: z.union([z.number(), z.literal('all')]).optional(),
      },
      async () => toolResult('## Fake ladder\n\nrate +3/cycle', null),
    );
    const text = r => r.content.map(c => c.text).join('\n');
    const spanning = await call('memlab_fake_ladder', {
      run_dir: split,
      segment: 'all',
    });
    assert.match(text(spanning), /^\*\*CAVEATED — `segment: "all"` spans 2/);
    const one = await call('memlab_fake_ladder', {run_dir: split, segment: 0});
    server.tool(
      'memlab_fake_failing',
      'fake',
      {
        run_dir: z.string().optional(),
        segment: z.union([z.number(), z.literal('all')]).optional(),
      },
      async () => ({
        content: [{type: 'text', text: 'Error: bad ref'}],
        isError: true,
      }),
    );
    await call('memlab_fake_failing', {run_dir: split, segment: 'all'});
    assert.doesNotMatch(text(one), /CAVEATED/);
    const records = fs
      .readFileSync(recordFile, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l))
      .filter(r => r.kind === 'tool_call' && r.tool === 'memlab_fake_ladder');
    assert.equal(records.length, 2);
    assert.equal(records[0].data.caveat, 'CAVEATED');
    assert.equal(records[0].data.spans_isolates, 2);
    assert.equal(records[1].data.caveat, undefined);
    const failed = fs
      .readFileSync(recordFile, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l))
      .filter(r => r.kind === 'tool_call' && r.tool === 'memlab_fake_failing');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].data.is_error, true);
    assert.equal(failed[0].data.caveat, undefined);
    assert.equal(failed[0].data.spans_isolates, undefined);
  } finally {
    delete process.env.MEMLAB_RECORD_FILE;
  }
});
