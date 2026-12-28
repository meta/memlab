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
 * `wait_s` on a call that runs as a background job: a job that finishes
 * within it is answered inline, else the call returns its job id.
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
  console.error('check-wait-s: dist/index.js is missing; build first.');
  process.exit(1);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-s-'));
const Grows = {WaitSFixture: function () {}}.WaitSFixture;
const rungs = [5, 50].map((n, i) => {
  globalThis.__waitSFixture = Array.from({length: n}, () => new Grows());
  return v8.writeHeapSnapshot(path.join(dir, `rung_0${i}.heapsnapshot`));
});
delete globalThis.__waitSFixture;

async function session(fn) {
  const child = spawn(process.execPath, [entry], {
    env: {...process.env, MEMLAB_AUTO_JOB_MS: '0'},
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
    clientInfo: {name: 'check-wait-s', version: '1'},
  });
  child.stdin.write(
    JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) +
      '\n',
  );
  const call = async (name, args) => {
    const r = await rpc('tools/call', {name, arguments: args});
    return (r.result.content ?? []).map(c => c.text).join('\n');
  };
  try {
    return await fn(call);
  } finally {
    child.kill();
  }
}

test('a job that finishes within wait_s is answered inline; without wait_s the call returns its id', async () => {
  await session(async call => {
    const inline = await call('memlab_verdict_table', {
      paths: rungs,
      background: true,
      wait_s: 60,
    });
    assert.match(inline, /Verdict table/);
    assert.doesNotMatch(inline, /background job/);
    const queued = await call('memlab_verdict_table', {
      paths: rungs,
      background: true,
    });
    assert.match(queued, /as background job `[0-9a-f]+`/);
  });
});
