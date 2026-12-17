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
import './test-isolation.mjs';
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

test('max_output_chars reads as max_result_bytes', () => {
  const shape = {code: 1, max_result_bytes: 1};
  assert.deepEqual(
    translateAliases({code: 'x', max_output_chars: 4096}, shape).args,
    {code: 'x', max_result_bytes: 4096},
  );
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
    /there is no rung 9 \(4 driven rung\(s\), 0-3\)/,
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
  assert.match(
    p.notes[0],
    /`run_dir` \+ `rungs` as `paths: \[rung_01_c20.heapsnapshot, rung_03_c60.heapsnapshot\]`/,
  );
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

test('a batch step with an unknown parameter is refused, not stripped', async () => {
  const {server, call} = fakeServer();
  const {registerBatch} = await load('tools/batch.js');
  registerBatch(server);
  let ran = 0;
  server.tool(
    'memlab_fake_listing',
    'fake',
    {limit: z.number().optional(), title: z.string().optional()},
    async () => {
      ran++;
      return toolResult('listed', null);
    },
  );
  const r = await call('memlab_batch', {
    steps: [{tool: 'memlab_fake_listing', args: {limitt: 3}}],
  });
  const text = textOf(r);
  assert.match(
    text,
    /step 1 `memlab_fake_listing` — does not accept `limitt` \(did you mean `limit`\?\)/,
  );
  assert.match(text, /nothing was run/);
  assert.equal(ran, 0);
  await call('memlab_batch', {
    steps: [{tool: 'memlab_fake_listing', args: {limit: 3}}],
  });
  assert.equal(ran, 1);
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
  const s = await call('memlab_job_status', {job_id: 'nope', wait_s: 120});
  assert.match(
    textOf(s),
    new RegExp(
      `\`wait_s: 120\` as ${MAX_STATUS_WAIT_MS / 1000} \\(its maximum\\)`,
    ),
  );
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
  assert.equal(unknown.isError, true);
  assert.doesNotMatch(textOf(unknown), /> Snapshot:/);
  const ambiguous = await call('memlab_fake_header_refusal', {
    node_id: 1,
    node_ids: [2],
  });
  assert.match(textOf(ambiguous), /different values/);
  assert.equal(ambiguous.isError, true);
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

const pm = await load('param-messages.js');

function bigShape() {
  const shape = {node_id: z.number()};
  for (let i = 0; i < 24; i++) {
    shape[`option_${i}`] =
      i % 3 === 0
        ? z.boolean().optional().default(false)
        : i % 3 === 1
          ? z.array(z.string()).optional()
          : z
              .number()
              .int()
              .optional()
              .describe('a long description '.repeat(9));
  }
  return shape;
}

test('an unknown-param refusal lists names and types, not a schema', () => {
  hs.resetEmittedNotes();
  const shape = bigShape();
  const first = pm.unknownParamMessage(
    'memlab_fake',
    [{key: 'nodeid', suggestion: 'node_id'}],
    shape,
  );
  assert.match(
    first,
    /^⚠ `memlab_fake` does not accept `nodeid` \(did you mean `node_id`\?\)\./,
  );
  assert.match(
    first,
    /Parameters \(\* required\): `node_id`\*: number, `option_0`: boolean, `option_1`: string\[\]/,
  );
  assert.match(first, /Refused rather than ignored/);
  assert.doesNotMatch(first, /a long description/);
  const second = pm.unknownParamMessage(
    'memlab_fake',
    [{key: 'nodeid', suggestion: 'node_id'}],
    shape,
  );
  assert.doesNotMatch(second, /Refused rather than ignored/);
  assert.ok(second.length < 700, `${second.length} chars`);
});

test('an invalid value names the parameter, what it got and what it takes', () => {
  const shape = {
    kind: z
      .enum([
        'retainer-path',
        'update-queue',
        'collection',
        'probe',
        'optimization',
      ])
      .optional(),
    node_id: z.number(),
    rungs: z.array(z.number().int()).optional(),
    limit: z.number().int().min(1).optional(),
  };
  const args = {kind: 'dev_only', rungs: [0, 'settle'], limit: 0};
  const issues = pm.invalidParams(args, shape);
  const msg = pm.invalidParamMessage('memlab_fake', issues, args, shape);
  assert.match(msg, /4 parameters not valid; nothing ran/);
  assert.match(
    msg,
    /- `kind`: got "dev_only"; expected one of retainer-path \| update-queue \| collection \| probe \| optimization/,
  );
  assert.match(msg, /- `node_id`: is required \(number\)/);
  assert.match(msg, /- `rungs\[1\]`: got "settle"; expected number/);
  assert.match(msg, /- `limit`: got 0; at least 1/);
  assert.equal(pm.invalidParams({node_id: 1}, shape), null);
});

test('exclusive and exact bounds, and a long enum given the wrong type', () => {
  const shape = {
    limit: z.number().positive().optional(),
    top: z.number().lt(10).optional(),
    pair: z.array(z.number()).length(2).optional(),
    kind: z.enum(['x'.repeat(30), 'y'.repeat(30)]).optional(),
  };
  const args = {limit: 0, top: 10, pair: [1], kind: 1};
  const msg = pm.invalidParamMessage(
    'memlab_fake',
    pm.invalidParams(args, shape),
    args,
    shape,
  );
  assert.match(msg, /- `limit`: got 0; more than 0/);
  assert.match(msg, /- `top`: got 10; less than 10/);
  assert.match(msg, /- `pair`: got \[1\]; length exactly 2/);
  assert.match(msg, /- `kind`: got 1; expected one of x+ \| y+/);
});

test('an invalid value is refused before the SDK, as a plain reply', async () => {
  withResident();
  const {server, call} = fakeServer();
  let ran = false;
  server.tool(
    'memlab_fake_enum',
    'fake',
    {kind: z.enum(['a', 'b']).optional(), n: z.number().optional().default(3)},
    async args => {
      ran = true;
      return toolResult(`n=${args.n}`, null);
    },
  );
  const r = await call('memlab_fake_enum', {kind: 'c'});
  assert.equal(ran, false);
  // An error result (nothing ran), not a protocol error.
  assert.equal(r.isError, true);
  assert.match(textOf(r), /- `kind`: got "c"; expected one of a \| b/);
  assert.doesNotMatch(textOf(r), /> Snapshot:/);
  // A valid call still gets the SDK's defaults, applied once.
  assert.match(textOf(await call('memlab_fake_enum', {kind: 'a'})), /n=3/);
});

test('short types read through optional, default, arrays, enums and unions', () => {
  assert.equal(pm.shortType(z.string().optional()), 'string');
  assert.equal(pm.shortType(z.array(z.number()).default([])), 'number[]');
  assert.equal(pm.shortType(z.enum(['first', 'last'])), 'first|last');
  assert.equal(
    pm.shortType(z.array(z.union([z.number(), z.string()]))),
    '(number|string)[]',
  );
  assert.equal(pm.shortType(z.enum(['x'.repeat(30), 'y'.repeat(30)])), 'enum');
});

test('every refusal points to the full schema in memlab_tools', async () => {
  const {server, call} = fakeServer();
  server.tool(
    'memlab_fake_pointer',
    'fake',
    {kind: z.enum(['a', 'b']).optional(), node_ids: ids()},
    async () => toolResult('ran', null),
  );
  const pointer =
    /Full schema: `memlab_tools\(\{tool: "fake_pointer", schema: true\}\)`\./;
  assert.match(textOf(await call('memlab_fake_pointer', {nope: 1})), pointer);
  assert.match(textOf(await call('memlab_fake_pointer', {kind: 'c'})), pointer);
  assert.match(
    textOf(await call('memlab_fake_pointer', {node_id: 1, node_ids: [2]})),
    pointer,
  );
  const {registerBatch} = await load('tools/batch.js');
  registerBatch(server);
  const r = await call('memlab_batch', {
    steps: [{tool: 'memlab_fake_pointer', args: {kind: 'c'}}],
  });
  assert.match(textOf(r), /step 1 `memlab_fake_pointer` — `kind`: got "c"/);
  assert.match(textOf(r), pointer);
});

test('a call held by a background job’s synchronous work says so', async () => {
  const {server, call} = fakeServer();
  server.tool('memlab_fake_quick', 'fake', {}, async () =>
    toolResult('quick', null),
  );
  // The job ledger goes to a temp dir, not the user's.
  process.env.MEMLAB_STATE_DIR = fs.mkdtempSync(
    path.join(os.tmpdir(), 'guardrail-jobs-'),
  );
  const {startJob} = await load('tools/jobs.js');
  const job = startJob('memlab_fake_scan', () => {
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      // A synchronous parse: nothing else runs meanwhile.
    }
    return toolResult('scanned', null);
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  const held = await call('memlab_fake_quick', {});
  assert.match(
    textOf(held),
    new RegExp(
      `_Waited up to ~[23] s before it ran \\(the server sees when a call runs, not when it was sent\\), behind background job \`${job.id}\` \\(\`memlab_fake_scan\`\\)`,
    ),
  );
  // Sent after that answer, so not queued behind the block.
  assert.doesNotMatch(textOf(await call('memlab_fake_quick', {})), /Waited/);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.doesNotMatch(textOf(await call('memlab_fake_quick', {})), /Waited/);
  // Sent once the loop was free again (a heartbeat ran), within the second.
  startJob('memlab_fake_scan', () => {
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      // A synchronous parse: nothing else runs meanwhile.
    }
    return toolResult('scanned', null);
  });
  // The first timer runs once the block is over; the second, 400 ms later.
  await new Promise(resolve => setTimeout(resolve, 20));
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.doesNotMatch(textOf(await call('memlab_fake_quick', {})), /Waited/);
});

test('a call that failed still counts as answered for the wait note', async () => {
  const {server, call} = fakeServer();
  server.tool('memlab_fake_quick2', 'fake', {}, async () =>
    toolResult('quick', null),
  );
  server.tool('memlab_fake_throws', 'fake', {}, async () => {
    throw new Error('boom');
  });
  const {startJob} = await load('tools/jobs.js');
  startJob('memlab_fake_scan', () => {
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      // A synchronous parse: nothing else runs meanwhile.
    }
    return toolResult('scanned', null);
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  await assert.rejects(call('memlab_fake_throws', {}), /boom/);
  // Sent after the failed call's answer, so not queued behind the block.
  assert.doesNotMatch(textOf(await call('memlab_fake_quick2', {})), /Waited/);
});

test('every call queued behind the same block gets the wait note', async () => {
  const {server, call} = fakeServer();
  server.tool('memlab_fake_quick3', 'fake', {}, async () =>
    toolResult('quick', null),
  );
  const {startJob} = await load('tools/jobs.js');
  const job = startJob('memlab_fake_scan', () => {
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      // A synchronous parse: nothing else runs meanwhile.
    }
    return toolResult('scanned', null);
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  // Three calls read back to back, a few ms apart, before any heartbeat.
  const calls = [];
  for (let i = 0; i < 3; i++) {
    calls.push(call('memlab_fake_quick3', {}));
    const until = Date.now() + 3;
    while (Date.now() < until) {
      // Apart in time, still in one loop turn.
    }
  }
  for (const r of await Promise.all(calls)) {
    assert.match(
      textOf(r),
      new RegExp(`_Waited up to ~[23] s .*\`${job.id}\``),
    );
  }
});

test('a block run by a call still in flight names that call, not only an idle job', async () => {
  const {server, call} = fakeServer();
  server.tool('memlab_fake_quick4', 'fake', {}, async () =>
    toolResult('quick', null),
  );
  server.tool('memlab_fake_blocker', 'fake', {}, async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      // A synchronous pass between two awaits of a foreground call.
    }
    await new Promise(resolve => setTimeout(resolve, 10));
    return toolResult('blocked', null);
  });
  const {startJob} = await load('tools/jobs.js');
  const idle = startJob(
    'memlab_fake_idle',
    () =>
      new Promise(resolve =>
        setTimeout(() => resolve(toolResult('idle', null)), 4000),
      ),
  );
  const blocker = call('memlab_fake_blocker', {});
  await new Promise(resolve => setTimeout(resolve, 20));
  const text = textOf(await call('memlab_fake_quick4', {}));
  assert.match(
    text,
    new RegExp(
      `behind the earlier call \`memlab_fake_blocker\` still running or background job \`${idle.id}\` \\(\`memlab_fake_idle\`\\): calls and jobs run`,
    ),
  );
  await blocker;
});

test('a repeat of a call still running as a background job attaches to it', async () => {
  const {server, call} = fakeServer();
  let release;
  const gate = new Promise(resolve => (release = resolve));
  let runs = 0;
  server.tool(
    'memlab_leak_report',
    'fake',
    {run_dir: str(), limit: z.number().optional()},
    async () => {
      runs++;
      await gate;
      return toolResult('report', null);
    },
  );
  const {dir} = runDir();
  const first = textOf(
    await call('memlab_leak_report', {run_dir: dir, background: true}),
  );
  const id = /background job `([0-9a-f]+)`/.exec(first)?.[1];
  assert.ok(id != null, first);
  const again = textOf(
    await call('memlab_leak_report', {background: true, run_dir: dir}),
  );
  assert.match(
    again,
    new RegExp(`already running as background job \`${id}\``),
  );
  const other = textOf(
    await call('memlab_leak_report', {
      run_dir: dir,
      limit: 3,
      background: true,
    }),
  );
  assert.doesNotMatch(other, new RegExp(id));
  release();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(runs, 2);
});

test("`limit` reads as a paged tool's `page_size`, or a ranked one's `top`", () => {
  const paged = translateAliases(
    {limit: 20},
    {page_size: z.number().optional()},
  );
  assert.deepEqual(paged.args, {page_size: 20});
  const ranked = translateAliases({limit: 5}, {top: z.number().optional()});
  assert.deepEqual(ranked.args, {top: 5});
  const sampled = translateAliases(
    {limit: 5},
    {n: z.number().optional(), top: z.number().optional()},
  );
  assert.deepEqual(sampled.args, {n: 5});
});
