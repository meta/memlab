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
 * A `memlab-cli serve` process answers one call at a time. A call that
 * arrives while another is running is told at once, on stderr, which call is
 * running and since when, then gets its answer when its turn comes.
 *
 *   node scripts/check-memlab-cli-serve-busy.mjs
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import {spawn, spawnSync} from 'child_process';
import fs from 'fs';
import {after, test} from 'node:test';
import os from 'os';
import path from 'path';
import {fileURLToPath} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'bin', 'memlab-cli.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-serve-busy-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

// `slow`, and the switch to verbose notes before a verbose call, answer
// after 1.5 s; everything else at once.
const fake = path.join(tmp, 'fake-server.mjs');
fs.writeFileSync(
  fake,
  [
    "import readline from 'readline';",
    'const send = m => process.stdout.write(JSON.stringify({jsonrpc: "2.0", ...m}) + "\\n");',
    'readline.createInterface({input: process.stdin}).on("line", line => {',
    '  const {id, method, params} = JSON.parse(line);',
    '  if (id == null) return;',
    '  if (method === "initialize") return send({id, result: {protocolVersion: "2024-11-05", capabilities: {}, serverInfo: {name: "fake", version: "1"}}});',
    '  if (method === "tools/list") return send({id, result: {tools: [{name: "slow", inputSchema: {}}, {name: "quick", inputSchema: {}}]}});',
    '  const name = params?.name;',
    '  const slow = name === "slow" || (name === "memlab_snapshots" && params?.arguments?.terse === false);',
    '  setTimeout(() => send({id, result: {content: [{type: "text", text: `${name} done`}]}}), slow ? 1500 : 0);',
    '});',
  ].join('\n'),
);

const env = extra => {
  const e = {...process.env, MEMLAB_MCP_SERVER: fake};
  delete e.MEMLAB_CLI_QUIET;
  return {...e, ...extra};
};

function runCli(args, extra = {}) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [cli, ...args], {env: env(extra)});
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', d => (stdout += String(d)));
    p.stderr.on('data', d => (stderr += String(d)));
    p.on('exit', status => resolve({status, stdout, stderr}));
  });
}

function startServe(sock) {
  const serve = spawn(process.execPath, [cli, 'serve', '--socket', sock], {
    env: env({}),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const ready = new Promise((resolve, reject) => {
    let err = '';
    serve.stderr.on('data', d => {
      err += String(d);
      if (err.includes('serving')) resolve();
    });
    serve.on('exit', code => reject(new Error(`serve exited ${code}: ${err}`)));
  });
  return {serve, ready};
}

function stopServe(serve, sock) {
  spawnSync(process.execPath, [cli, 'stop', '--socket', sock], {env: env({})});
  serve.kill();
}

test('a call queued behind a running one says what is running', async () => {
  const sock = path.join(tmp, 's.sock');
  const {serve, ready} = startServe(sock);
  try {
    await ready;
    const first = runCli(['call', '--socket', sock, 'slow', '{}']);
    await new Promise(r => setTimeout(r, 400));
    const [second, quiet] = await Promise.all([
      runCli(['call', '--socket', sock, 'quick', '{}']),
      runCli(['call', '--socket', sock, 'quick', '{}'], {
        MEMLAB_CLI_QUIET: '1',
      }),
    ]);
    const slow = await first;
    assert.equal(slow.status, 0, slow.stderr);
    assert.match(slow.stdout, /slow done/);
    assert.doesNotMatch(slow.stderr, /busy/);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /quick done/);
    assert.match(
      second.stderr,
      /^memlab-cli serve: busy, running slow since \d{4}-\d\d-\d\dT[\d:.]+Z \(\d+s\); quick is queued \([01] other call\(s\) ahead of it\)$/m,
    );
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.doesNotMatch(quiet.stderr, /busy/);
    // Idle again: no busy line.
    const idle = await runCli(['call', '--socket', sock, 'quick', '{}']);
    assert.equal(idle.status, 0, idle.stderr);
    assert.doesNotMatch(idle.stderr, /busy/);
  } finally {
    stopServe(serve, sock);
  }
});

test('a call arriving while a verbose call switches modes is told too', async () => {
  const sock = path.join(tmp, 'v.sock');
  const {serve, ready} = startServe(sock);
  try {
    await ready;
    const first = runCli(['call', '--socket', sock, 'quick', '{}'], {
      MEMLAB_CLI_VERBOSE: '1',
    });
    await new Promise(r => setTimeout(r, 400));
    const second = await runCli(['call', '--socket', sock, 'quick', '{}']);
    const verbose = await first;
    assert.equal(verbose.status, 0, verbose.stderr);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /quick done/);
    assert.match(
      second.stderr,
      /^memlab-cli serve: busy, running quick since .*; quick is queued/m,
    );
  } finally {
    stopServe(serve, sock);
  }
});
