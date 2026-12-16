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
 * The bin/launcher/memlab-cli launcher runs memlab-cli without `node` in front
 * (memlab-cli.js keeps its docblock first, as lint requires), and
 * `memlab-cli list` opens with a pointer to memlab_tools and cuts long
 * descriptions at a sentence, whole with `--full`. `describe <tool>` prints
 * a tool's whole description and then its input schema.
 *
 *   node scripts/check-memlab-cli-list.mjs
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import {spawnSync} from 'child_process';
import fs from 'fs';
import {after, test} from 'node:test';
import os from 'os';
import path from 'path';
import {fileURLToPath} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'bin', 'memlab-cli.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-list-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

const LONG =
  'Find the widest rows in the loaded snapshot and say which hold the rest. '.repeat(
    8,
  ) + 'The end.';
const TOOLS = [
  {
    name: 'memlab_short',
    description: 'One short line.',
    inputSchema: {type: 'object', properties: {n: {type: 'number'}}},
  },
  {name: 'memlab_long', description: LONG, inputSchema: {}},
];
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
    `  if (method === "tools/list") return send({id, result: {tools: ${JSON.stringify(TOOLS)}}});`,
    '  send({id, result: {content: [{type: "text", text: "ok"}]}});',
    '});',
  ].join('\n'),
);

function run(args, exe = process.execPath) {
  const argv = exe === process.execPath ? [cli, ...args] : args;
  return spawnSync(exe, argv, {
    env: {
      ...process.env,
      MEMLAB_MCP_SERVER: fake,
      PATH: [path.dirname(process.execPath), process.env.PATH].join(
        path.delimiter,
      ),
    },
    encoding: 'utf8',
  });
}

test('the memlab-cli launcher runs on its own', () => {
  const launcher = path.join(path.dirname(cli), 'launcher', 'memlab-cli');
  assert.equal(
    fs.readFileSync(launcher, 'utf8').split('\n')[0],
    '#!/usr/bin/env node',
  );
  assert.ok(
    fs.statSync(launcher).mode & 0o111,
    'the launcher is not executable',
  );
  const res = run(['--help'], launcher);
  assert.equal(res.error, undefined, String(res.error));
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^Usage: memlab-cli/);
});

test('list points at memlab_tools first and cuts at a sentence', () => {
  const res = run(['list']);
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.trim().split('\n');
  assert.match(lines[0], /^# .*memlab_tools/);
  assert.match(lines[0], /--full/);
  assert.equal(lines[1], 'memlab_short\tOne short line.');
  const long = lines[2].split('\t')[1];
  assert.ok(long.length > 150 && long.length <= 330, long);
  assert.match(long, /hold the rest\. …$/, long);
});

test('list --full prints whole descriptions', () => {
  const res = run(['list', '--full']);
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.trim().split('\n');
  assert.equal(lines[2], `memlab_long\t${LONG.replace(/\s+/g, ' ').trim()}`);
});

test('list --json is the tool array alone', () => {
  const res = run(['list', '--json']);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(
    JSON.parse(res.stdout).map(t => t.name),
    ['memlab_short', 'memlab_long'],
  );
});

test('--full is refused outside list', () => {
  const res = run(['call', '--full', 'memlab_short', '{}']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /--full works with list, not call/);
});

test('describe prints the whole description, then the input schema', () => {
  const res = run(['describe', 'memlab_long']);
  assert.equal(res.status, 0, res.stderr);
  const [name, , description, , ...schema] = res.stdout.trim().split('\n');
  assert.equal(name, 'memlab_long');
  assert.equal(description, LONG);
  assert.deepEqual(JSON.parse(schema.join('\n')), {});
  const short = run(['describe', 'memlab_short']);
  assert.match(short.stdout, /One short line\.\n\n\{\n {2}"type": "object"/);
});

test('describe --json is one object; schema is unchanged', () => {
  const res = run(['describe', '--json', 'memlab_short']);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), TOOLS[0]);
  const schema = run(['schema', 'memlab_short']);
  assert.deepEqual(JSON.parse(schema.stdout), TOOLS[0].inputSchema);
});

test('describe of an unknown tool exits 1', () => {
  const res = run(['describe', 'memlab_nope']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Unknown tool: memlab_nope/);
});
