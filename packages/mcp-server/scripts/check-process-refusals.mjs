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
 * The `process_refusals` scaffold (harness-profile.ts): under `full` a split
 * ladder and a round with no settle rung are refused; with the scaffold off
 * they are answered under a caveat, and the record names the waived refusal.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/, through a spawned server.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import {spawn} from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import readline from 'readline';
import {test} from 'node:test';
import {fileURLToPath} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, '..', 'dist', 'index.js');
if (!fs.existsSync(entry)) {
  console.error(
    'check-process-refusals: dist/index.js is missing; build first.',
  );
  process.exit(1);
}

/** Four rungs, reloaded after the second; no settle rung. */
const round = fs.mkdtempSync(path.join(os.tmpdir(), 'refusals-'));
fs.mkdirSync(path.join(round, 'snapshots'));
const Item = {RefusalFixture: function () {}}.RefusalFixture;
const rungs = [0, 20, 0, 20].map((n, i) => {
  globalThis.__refusalFixture = Array.from({length: n}, () => new Item());
  return {
    index: i,
    cycles: i * 10,
    path: v8.writeHeapSnapshot(
      path.join(round, 'snapshots', `rung_0${i}_c${i * 10}.heapsnapshot`),
    ),
  };
});
delete globalThis.__refusalFixture;
fs.writeFileSync(
  path.join(round, 'run.json'),
  JSON.stringify({rungs, ladder_splits_after_rung: [1]}),
);
/** The same rungs as one ladder, still with no settle rung. */
const unsplit = fs.mkdtempSync(path.join(os.tmpdir(), 'refusals-unsplit-'));
fs.writeFileSync(path.join(unsplit, 'run.json'), JSON.stringify({rungs}));

async function session(env, fn) {
  const child = spawn(process.execPath, [entry], {
    env: {...process.env, ...env},
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = readline.createInterface({input: child.stdout});
  const waiting = new Map();
  lines.on('line', l => {
    try {
      const m = JSON.parse(l);
      waiting.get(m.id)?.(m);
    } catch {}
  });
  let id = 0;
  const rpc = (method, params) =>
    new Promise(resolve => {
      const n = ++id;
      waiting.set(n, resolve);
      child.stdin.write(
        JSON.stringify({jsonrpc: '2.0', id: n, method, params}) + '\n',
      );
    });
  await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: {name: 'check-process-refusals', version: '1'},
  });
  child.stdin.write(
    JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) +
      '\n',
  );
  const call = async (name, args) => {
    const r = (await rpc('tools/call', {name, arguments: args})).result;
    return {
      text: (r.content ?? []).map(c => c.text).join('\n'),
      isError: r.isError === true,
    };
  };
  try {
    return await fn(call);
  } finally {
    child.kill();
  }
}

test('full refuses a split ladder and a round with no settle rung', async () => {
  await session({MEMLAB_HARNESS_PROFILE: 'full'}, async call => {
    const split = await call('memlab_verdict_table', {run_dir: round});
    assert.equal(split.isError, true);
    assert.match(split.text, /ladder is split/);
    const settle = await call('memlab_settle_check', {run_dir: unsplit});
    assert.equal(settle.isError, true);
  });
});

test('with process refusals off both are answered under a caveat, and the record names the waived refusal', async () => {
  const records = path.join(round, 'records.jsonl');
  await session(
    {
      MEMLAB_SCAFFOLDS_OFF: 'process_refusals',
      MEMLAB_RECORD_FILE: records,
      MEMLAB_RECORDS_DIR: path.join(round, 'records'),
    },
    async call => {
      const split = await call('memlab_verdict_table', {run_dir: round});
      assert.equal(split.isError, false, split.text);
      assert.match(split.text, /CAVEATED/);
      const settle = await call('memlab_settle_check', {run_dir: unsplit});
      assert.equal(settle.isError, false);
      assert.match(settle.text, /^\*\*UNSETTLED\*\*/);
      const missing = await call('memlab_settle_check', {
        run_dir: path.join(round, 'no-such-round'),
      });
      assert.equal(missing.isError, true, missing.text);
      assert.doesNotMatch(missing.text, /UNSETTLED/);
      // memlab_settle_check takes no segment: no split-ladder waiver for it.
      await call('memlab_settle_check', {run_dir: round});
    },
  );
  const calls = fs
    .readFileSync(records, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l))
    .filter(r => r.kind === 'tool_call' && r.tool === 'memlab_verdict_table');
  assert.equal(calls[0].data.refusal_waived, 'split_ladder');
  assert.equal(calls[0].data.caveat, 'CAVEATED');
  assert.deepEqual(calls[0].agent.scaffolds_off, ['process_refusals']);
  const settles = fs
    .readFileSync(records, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l))
    .filter(r => r.kind === 'tool_call' && r.tool === 'memlab_settle_check');
  assert.ok(settles.length > 0);
  for (const r of settles) assert.equal(r.data.refusal_waived, undefined);
});
