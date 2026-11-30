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
 * Unit tests for the request-level parameter handling (param-aliases.ts and
 * guardrail.ts): one alias vocabulary across tools, refusals only when the
 * meaning is ambiguous.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'param-aliases.js'))) {
  console.error('check-guardrail-params: dist/param-aliases.js is missing.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {translateAliases} = await load('param-aliases.js');
const {installAnalysisGuardrail} = await load('guardrail.js');
const {toolResult} = await load('utils.js');
const {z} = await import('zod');

const str = () => z.string().optional();
const ids = () => z.array(z.number()).optional();

function runDir(n = 4) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardrail-params-'));
  const rungs = Array.from({length: n}, (_, i) => ({
    index: i,
    path: path.join(dir, `rung_0${i}_c${i * 20}.heapsnapshot`),
    cycles: i * 20,
  }));
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({rungs, totals: {cycles: (n - 1) * 20}}),
  );
  return {dir, paths: rungs.map(r => r.path)};
}

test('before/after read as baseline/target', () => {
  const r = translateAliases(
    {before: 'a', after: 'b'},
    {baseline: str(), target: str()},
  );
  assert.deepEqual(r.args, {baseline: 'a', target: 'b'});
  assert.deepEqual(r.notes, ['`before` as `baseline`', '`after` as `target`']);
});

test('baseline/target (or before/after) read as paths on a paths tool', () => {
  const shape = {paths: z.array(z.string()).optional(), run_dir: str()};
  assert.deepEqual(translateAliases({baseline: 'a', target: 'b'}, shape).args, {
    paths: ['a', 'b'],
  });
  assert.deepEqual(translateAliases({before: 'a', after: 'b'}, shape).args, {
    paths: ['a', 'b'],
  });
});

test('snapshot / path read as paths: [x] on a tool without snapshot', () => {
  const shape = {paths: z.array(z.string()).optional(), run_dir: str()};
  const r = translateAliases({snapshot: 'a.heapsnapshot'}, shape);
  assert.deepEqual(r.args, {paths: ['a.heapsnapshot']});
  assert.match(r.notes[0], /`snapshot` as `paths: \["a.heapsnapshot"\]`/);
  assert.deepEqual(translateAliases({path: 'a'}, shape).args, {paths: ['a']});
});

test('a tool that declares both snapshot and paths keeps each', () => {
  const shape = {snapshot: str(), paths: z.array(z.string()).optional()};
  const r = translateAliases({snapshot: 'a'}, shape);
  assert.deepEqual(r.args, {snapshot: 'a'});
  assert.deepEqual(r.notes, []);
});

test('node_id read as node_ids / seed_node_ids, node_ids as node_id', () => {
  assert.deepEqual(translateAliases({node_id: 7}, {node_ids: ids()}).args, {
    node_ids: [7],
  });
  assert.deepEqual(
    translateAliases({node_id: 7}, {seed_node_ids: ids()}).args,
    {seed_node_ids: [7]},
  );
  assert.deepEqual(
    translateAliases({node_ids: [7, 8]}, {seed_node_ids: ids()}).args,
    {seed_node_ids: [7, 8]},
  );
  assert.deepEqual(
    translateAliases({node_ids: [7]}, {node_id: z.number().optional()}).args,
    {node_id: 7},
  );
  const many = translateAliases(
    {node_ids: [7, 8]},
    {node_id: z.number().optional()},
  );
  assert.match(many.error, /`node_id` takes one value here/);
});

test('query and app read as title and workstream where those exist', () => {
  const r = translateAliases(
    {query: 'listener', app: 'web'},
    {title: str(), workstream: str()},
  );
  assert.deepEqual(r.args, {title: 'listener', workstream: 'web'});
  // Where `title` does not exist, `query` is left for the unknown-param check.
  assert.deepEqual(translateAliases({query: 'x'}, {class_name: str()}).args, {
    query: 'x',
  });
});

test('an alias and its name with different values is refused', () => {
  const shape = {baseline: str(), target: str()};
  const r = translateAliases({before: 'a', baseline: 'b'}, shape);
  assert.match(r.error, /`before` means `baseline` here.*"a" and "b"/);
  // The same value twice is not ambiguous.
  assert.deepEqual(translateAliases({before: 'a', baseline: 'a'}, shape).args, {
    baseline: 'a',
  });
  const n = translateAliases({node_id: 1, node_ids: [2]}, {node_ids: ids()});
  assert.match(n.error, /`node_id` means `node_ids`/);
});

test('run_dir + rungs read as one snapshot on a single-snapshot tool', () => {
  const {dir, paths} = runDir();
  const shape = {snapshot: str(), top: z.number().optional()};
  const last = translateAliases({run_dir: dir}, shape);
  assert.equal(last.args.snapshot, paths[3]);
  assert.equal(last.args.run_dir, undefined);
  assert.match(
    last.notes[0],
    /`snapshot: rung_03_c60.heapsnapshot` \(rung 3 of 4/,
  );
  assert.equal(
    translateAliases({run_dir: dir, rungs: [1]}, shape).args.snapshot,
    paths[1],
  );
  assert.equal(
    translateAliases({run_dir: dir, rungs: 'first'}, shape).args.snapshot,
    paths[0],
  );
  assert.match(
    translateAliases({run_dir: dir, rungs: [0, 1]}, shape).error,
    /reads one snapshot, and `rungs` names 2/,
  );
  assert.match(
    translateAliases({run_dir: dir, rungs: [9]}, shape).error,
    /has 4 rung\(s\); rung 9/,
  );
});

test('run_dir read as baseline/target, and as paths', () => {
  const {dir, paths} = runDir();
  const bt = translateAliases(
    {run_dir: dir, rungs: ['first', -2]},
    {baseline: str(), target: str()},
  );
  assert.deepEqual(bt.args, {baseline: paths[0], target: paths[2]});
  const p = translateAliases(
    {run_dir: dir, rungs: [1, 3]},
    {paths: z.array(z.string()).optional()},
  );
  assert.deepEqual(p.args, {paths: [paths[1], paths[3]]});
  assert.match(p.notes[0], /`run_dir` as `paths` \(2 of 4 rung\(s\)\)/);
});

test('background on a tool without a background mode is dropped with a note', () => {
  const r = translateAliases({background: true, top: 3}, {top: z.number()});
  assert.deepEqual(r.args, {top: 3});
  assert.match(r.notes[0], /`background: true` as a foreground call/);
  assert.deepEqual(
    translateAliases({background: false}, {top: z.number()}).notes,
    [],
  );
});

test('a budget past its maximum is read as the maximum', () => {
  const shape = {
    wait_ms: z.number().int().min(0).max(90000).optional(),
    limit: z.number().max(100).default(20),
    threshold: z.number().max(1).optional(),
  };
  const r = translateAliases({wait_ms: 200000, limit: 500}, shape);
  assert.deepEqual(r.args, {wait_ms: 90000, limit: 100});
  assert.deepEqual(r.notes, [
    '`wait_ms: 200000` as 90000 (its maximum)',
    '`limit: 500` as 100 (its maximum)',
  ]);
  // Within range, and a bound that encodes meaning, are left to the schema.
  assert.deepEqual(translateAliases({wait_ms: 5, threshold: 5}, shape).args, {
    wait_ms: 5,
    threshold: 5,
  });
});

/**
 * A fake server through the real guardrail: `tools/call` requests go through
 * the request-level wrapper, then the SDK-style handler below parses the
 * arguments with the tool's zod shape and calls the wrapped tool handler.
 */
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
      // tool(name, description, shape, annotations, handler)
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

const textOf = r => r.content.map(c => c.text).join('\n');

test('a direct call reads the aliases and says so', async () => {
  const {server, call} = fakeServer();
  server.tool(
    'memlab_fake_node_ids',
    'fake',
    {node_ids: z.array(z.number())},
    async args => toolResult(`got ${JSON.stringify(args.node_ids)}`, null),
  );
  const r = await call('memlab_fake_node_ids', {node_id: 42});
  assert.match(textOf(r), /_Read `node_id` as `node_ids: \[42\]`\._/);
  assert.match(textOf(r), /got \[42\]/);
});

test('job_status wait_ms over the cap is clamped, not refused', async () => {
  const {server, call} = fakeServer();
  const {registerJobs, MAX_STATUS_WAIT_MS} = await load('tools/jobs.js');
  registerJobs(server);
  const r = await call('memlab_job_status', {job_id: 'nope', wait_ms: 200000});
  assert.match(
    textOf(r),
    new RegExp(
      `\`wait_ms: 200000\` as ${MAX_STATUS_WAIT_MS} \\(its maximum\\)`,
    ),
  );
  assert.match(textOf(r), /no job `nope`/);
});

const hs = await load('heap-state.js');

function withResident() {
  hs.clearAllSnapshots();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardrail-header-'));
  const file = path.join(dir, 'rung_07_c120.heapsnapshot');
  fs.writeFileSync(file, 'x');
  hs.setSnapshot({}, file, {
    fileName: 'rung_07_c120.heapsnapshot',
    nodeCount: 3,
    edgeCount: 0,
    totalSize: 1024,
    env: 'browser',
  });
}

test('a refusal never prints the active-snapshot header', async () => {
  withResident();
  const {server, call} = fakeServer();
  server.tool(
    'memlab_fake_header_refusal',
    'fake',
    {node_ids: z.array(z.number()).optional()},
    async () => toolResult('ran'),
  );
  const unknown = await call('memlab_fake_header_refusal', {nope: 1});
  assert.match(textOf(unknown), /does not accept `nope`/);
  assert.doesNotMatch(textOf(unknown), /> Snapshot:/);
  const ambiguous = await call('memlab_fake_header_refusal', {
    node_id: 1,
    node_ids: [2],
  });
  assert.match(textOf(ambiguous), /different values/);
  assert.doesNotMatch(textOf(ambiguous), /> Snapshot:/);
});

test('only a call that read the active snapshot prints its header', async () => {
  withResident();
  const {server, call} = fakeServer();
  server.tool('memlab_fake_reads', 'fake', {}, async () => {
    hs.getSnapshot();
    return toolResult('read it');
  });
  server.tool('memlab_fake_no_read', 'fake', {}, async () =>
    toolResult('read nothing'),
  );
  assert.match(
    textOf(await call('memlab_fake_reads', {})),
    /> Snapshot: rung_07_c120\.heapsnapshot/,
  );
  assert.doesNotMatch(
    textOf(await call('memlab_fake_no_read', {})),
    /> Snapshot:/,
  );
});

test('finding_index replies carry no snapshot header', async () => {
  withResident();
  const before = process.env.MEMLAB_FINDINGS_INDEX;
  process.env.MEMLAB_FINDINGS_INDEX = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'guardrail-findings-')),
    'findings.json',
  );
  try {
    const {server, call} = fakeServer();
    const {registerFindingIndex} = await load('tools/finding-index.js');
    registerFindingIndex(server);
    const r = await call('memlab_finding_index', {action: 'list'});
    assert.match(textOf(r), /Index: /);
    assert.doesNotMatch(textOf(r), /> Snapshot:/);
  } finally {
    if (before == null) delete process.env.MEMLAB_FINDINGS_INDEX;
    else process.env.MEMLAB_FINDINGS_INDEX = before;
  }
});
