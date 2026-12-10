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
 * memlab-cli collects the background jobs its calls start: a script has no
 * later turn to call `memlab_job_status`, and a server started for one
 * session exits with the CLI.
 *
 *   npm run build-pkg && node scripts/check-memlab-cli-jobs.mjs
 *
 * Runs against the BUILT dist/.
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
const server = path.join(here, '..', 'dist', 'index.js');
if (!fs.existsSync(server)) {
  console.error(
    'check-memlab-cli-jobs: dist/index.js is missing; build first.',
  );
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-jobs-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

function runCli(args, serverPath = server) {
  const env = {
    ...process.env,
    MEMLAB_MCP_SERVER: serverPath,
    MEMLAB_RECORDS_DIR: fs.mkdtempSync(path.join(tmp, 'rec-')),
    MEMLAB_RECORD_UPLOAD_CMD: 'true',
  };
  delete env.MEMLAB_RECORD_FILE;
  return spawnSync(process.execPath, [cli, ...args], {env, encoding: 'utf8'});
}

/** The smallest heap snapshot memlab parses: a root and one object. */
function writeSnapshot(file) {
  const meta = {
    node_fields: [
      'type',
      'name',
      'id',
      'self_size',
      'edge_count',
      'trace_node_id',
      'detachedness',
    ],
    node_types: [
      [
        'hidden',
        'array',
        'string',
        'object',
        'code',
        'closure',
        'regexp',
        'number',
        'native',
        'synthetic',
        'concatenated string',
        'sliced string',
        'symbol',
        'bigint',
        'object shape',
      ],
      'string',
      'number',
      'number',
      'number',
      'number',
      'number',
    ],
    edge_fields: ['type', 'name_or_index', 'to_node'],
    edge_types: [
      [
        'context',
        'element',
        'property',
        'internal',
        'hidden',
        'shortcut',
        'weak',
      ],
      'string_or_number',
      'node',
    ],
    trace_function_info_fields: [],
    trace_node_fields: [],
    sample_fields: [],
    location_fields: [],
  };
  fs.writeFileSync(
    file,
    JSON.stringify({
      snapshot: {meta, node_count: 2, edge_count: 1, trace_function_count: 0},
      nodes: [9, 0, 1, 0, 1, 0, 0, 3, 1, 3, 16, 0, 0, 0],
      edges: [2, 2, 7],
      trace_function_infos: [],
      trace_tree: [],
      samples: [],
      locations: [],
      strings: ['', 'JobFixture', 'p0'],
    }),
  );
  return file;
}

test('script waits for a job a call started and prints its result in place', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'round-'));
  const a = writeSnapshot(path.join(dir, 'rung_00_c0.heapsnapshot'));
  const b = writeSnapshot(path.join(dir, 'rung_01_c10.heapsnapshot'));
  const steps = path.join(dir, 'steps.jsonl');
  fs.writeFileSync(
    steps,
    JSON.stringify({
      tool: 'memlab_eval_across',
      args: {
        paths: [a, b],
        code: 'result = {nodes: snapshot.nodes.length}',
        async: true,
      },
    }),
  );
  const res = runCli(['script', '--json', steps]);
  assert.equal(res.status, 0, res.stderr);
  const [only] = JSON.parse(res.stdout);
  assert.equal(only.tool, 'memlab_eval_across');
  assert.equal(only.is_error, false, only.text);
  assert.match(only.job_id, /^[0-9a-f]{8}$/);
  assert.match(
    only.text,
    /^\(memlab-cli waited \d+ s for background job `[0-9a-f]{8}`/,
  );
  assert.match(only.text, /\*\*done\*\*/);
  assert.match(only.text, /nodes/);
  assert.doesNotMatch(only.text, /Collect it with/);
});

/** A server whose `slow` tool always answers with a job notice. */
function fakeServer() {
  const file = path.join(tmp, 'fake-server.mjs');
  fs.writeFileSync(
    file,
    [
      "import readline from 'readline';",
      'const polls = {};',
      'let next = 0;',
      'const send = m => process.stdout.write(JSON.stringify({jsonrpc: "2.0", ...m}) + "\\n");',
      'const text = t => ({content: [{type: "text", text: t}]});',
      'readline.createInterface({input: process.stdin}).on("line", line => {',
      '  const {id, method, params} = JSON.parse(line);',
      '  if (id == null) return;',
      '  if (method === "initialize") return send({id, result: {protocolVersion: "2024-11-05", capabilities: {}, serverInfo: {name: "fake", version: "1"}}});',
      '  if (method === "tools/list") return send({id, result: {tools: []}});',
      '  const {name, arguments: args} = params;',
      '  if (name === "memlab_snapshots") return send({id, result: text("ok")});',
      '  if (name === "slow") {',
      '    const job = `0000000${++next}`;',
      '    return send({id, result: text(`Started \\`slow\\` as background job \\`${job}\\`: predicted ~200 s.\\n\\nCollect it with \\`memlab_job_status({job_id: "${job}", wait_s: 90})\\`.`)});',
      '  }',
      '  if (name === "memlab_job_status") {',
      '    const n = (polls[args.job_id] = (polls[args.job_id] ?? 0) + 1);',
      '    if (n < 3) return send({id, result: text(JSON.stringify({job_id: args.job_id, tool: "slow", state: "running", pct: 50, eta_s: 9, elapsed_s: 9}) + "\\n_wait again_")});',
      '    return send({id, result: text(`Job \\`${args.job_id}\\` (\\`slow\\`): **done** after 9s.\\n\\nANSWER after ${n} polls`)});',
      '  }',
      '  send({id, result: text("?")});',
      '});',
    ].join('\n'),
  );
  return file;
}

test('every job is collected without a socket; the polls are not printed', () => {
  const fake = fakeServer();
  const res = runCli(
    ['call', '--json', 'slow', '{}', 'slow', '{"background": true}'],
    fake,
  );
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.length, 2);
  for (const r of out) {
    assert.match(r.text, /ANSWER after 3 polls/);
    assert.doesNotMatch(r.text, /"state":"running"/);
  }
});

function startServe(sock, serverPath) {
  const serve = spawn(process.execPath, [cli, 'serve', '--socket', sock], {
    env: {...process.env, MEMLAB_MCP_SERVER: serverPath},
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    serve.stderr.on('data', d => {
      if (String(d).includes('serving')) resolve(serve);
    });
    serve.on('exit', code => reject(new Error(`serve exited ${code}`)));
  });
}

test('on a socket, a job the call asked for is left to collect later', async () => {
  const fake = fakeServer();
  const sock = path.join(tmp, 's.sock');
  const serve = await startServe(sock, fake);
  try {
    const res = runCli(
      [
        'call',
        '--socket',
        sock,
        '--json',
        'slow',
        '{}',
        'slow',
        '{"background": true}',
      ],
      fake,
    );
    assert.equal(res.status, 0, res.stderr);
    const [moved, asked] = JSON.parse(res.stdout);
    assert.match(moved.text, /ANSWER after 3 polls/);
    assert.match(asked.text, /^Started `slow` as background job/);
    assert.equal(asked.job_id, undefined);
  } finally {
    runCli(['stop', '--socket', sock], fake);
    serve.kill();
  }
});
