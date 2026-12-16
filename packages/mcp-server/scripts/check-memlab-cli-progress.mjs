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
 * memlab-cli passes the server's progress lines (`[tool] still parsing …`)
 * to its own stderr, directly and through a `serve` process, and keeps the
 * rest of the server's stderr to itself.
 *
 *   node scripts/check-memlab-cli-progress.mjs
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-progress-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

// Notes progress on stderr, plus a line that is not progress, before answering.
const fake = path.join(tmp, 'fake-server.mjs');
fs.writeFileSync(
  fake,
  [
    "import readline from 'readline';",
    'const send = m => process.stdout.write(JSON.stringify({jsonrpc: "2.0", ...m}) + "\\n");',
    'readline.createInterface({input: process.stdin}).on("line", line => {',
    '  const {id, method} = JSON.parse(line);',
    '  if (id == null) return;',
    '  if (method === "initialize") return send({id, result: {protocolVersion: "2024-11-05", capabilities: {}, serverInfo: {name: "fake", version: "1"}}});',
    '  if (method === "tools/list") return send({id, result: {tools: [{name: "slow", inputSchema: {}}]}});',
    '  process.stderr.write("[slow] still parsing a.heapsnapshot (300 MB): 10s so far\\n");',
    '  process.stderr.write("internal debug chatter\\n[slow 2/3] dominator pass\\n");',
    '  setTimeout(() => send({id, result: {content: [{type: "text", text: "done"}]}}), 200);',
    '});',
  ].join('\n'),
);

const env = extra => {
  const e = {...process.env, MEMLAB_MCP_SERVER: fake};
  delete e.MEMLAB_CLI_QUIET;
  return {...e, ...extra};
};

test('a direct call prints the progress lines, and only those', () => {
  const res = spawnSync(process.execPath, [cli, 'call', 'slow', '{}'], {
    env: env({}),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /done/);
  assert.match(res.stderr, /^\[slow\] still parsing a\.heapsnapshot/m);
  assert.match(res.stderr, /^\[slow 2\/3\] dominator pass$/m);
  assert.doesNotMatch(res.stderr, /internal debug chatter/);
  const quiet = spawnSync(process.execPath, [cli, 'call', 'slow', '{}'], {
    env: env({MEMLAB_CLI_QUIET: '1'}),
    encoding: 'utf8',
  });
  assert.doesNotMatch(quiet.stderr, /still parsing/);
});

test('a call through `serve` gets the progress lines too', async () => {
  const sock = path.join(tmp, 's.sock');
  const serve = spawn(process.execPath, [cli, 'serve', '--socket', sock], {
    env: env({}),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  try {
    await new Promise((resolve, reject) => {
      let err = '';
      serve.stderr.on('data', d => {
        err += String(d);
        if (err.includes('serving')) resolve();
      });
      serve.on('exit', code =>
        reject(new Error(`serve exited ${code}: ${err}`)),
      );
    });
    const res = spawnSync(
      process.execPath,
      [cli, 'call', '--socket', sock, 'slow', '{}'],
      {env: env({}), encoding: 'utf8'},
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /done/);
    assert.match(res.stderr, /^\[slow\] still parsing/m);
  } finally {
    spawnSync(process.execPath, [cli, 'stop', '--socket', sock], {
      env: env({}),
    });
    serve.kill();
  }
});
