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
 * Unit tests for `memlab_feedback` (tools/memlab-feedback.ts, feedback.ts):
 * the record it writes, the prompt mode that writes none, area validation,
 * the session usage it carries, the status line, and the pointer on
 * final-step tools that shows once and stops after a submission.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import {createHash} from 'crypto';
import fs from 'fs';
import {beforeEach, test} from 'node:test';
import os from 'os';
import path from 'path';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'memlab-feedback.js'))) {
  console.error(
    'check-memlab-feedback: dist/tools/memlab-feedback.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const feedback = await load('feedback.js');
const {registerMemlabFeedback} = await load('tools/memlab-feedback.js');
const {registerServerStatus} = await load('tools/server-status.js');
const {installAnalysisGuardrail} = await load('guardrail.js');
const {resetRecordFilesForTests, roundOf} = await load('session-record.js');
const {toolResult, errorResult} = await load('utils.js');
const {z} = await import('zod');

const tmp = () =>
  fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-feedback-')));

// No uploader: only MEMLAB_RECORD_FILE turns recording on in these tests.
delete process.env.MEMLAB_RECORD_UPLOAD_CMD;
delete process.env.MEMLAB_RECORD_FILE;
process.env.MEMLAB_RECORDS_DIR = tmp();

/** A fake server whose tools run through the real guardrail. */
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
  registerMemlabFeedback(server);
  registerServerStatus(server);
  server.tool('memlab_leak_report', 'fake', {}, async () =>
    toolResult('the report', null),
  );
  server.tool('memlab_round_digest', 'fake', {}, async () =>
    errorResult('no round'),
  );
  server.tool('memlab_class_histogram', 'fake', {}, async () =>
    toolResult('a table', null),
  );
  const call = async (name, args = {}) => {
    const r = await wrapped(
      {method: 'tools/call', params: {name, arguments: args}},
      {},
    );
    return {
      text: r.content.map(c => c.text).join('\n'),
      isError: r.isError === true,
    };
  };
  return {call};
}

const {call} = fakeServer();

let file = null;
beforeEach(() => {
  file = path.join(tmp(), 'records.jsonl');
  process.env.MEMLAB_RECORD_FILE = file;
  resetRecordFilesForTests();
  feedback.resetFeedbackForTests();
});

const records = () =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l))
        .filter(r => r.kind === 'memlab_feedback')
    : [];

test('prompt mode returns the shared prompt and records nothing', async () => {
  const r = await call('memlab_feedback', {prompt: true});
  assert.equal(r.isError, false);
  assert.ok(r.text.includes(feedback.FEEDBACK_PROMPT));
  assert.match(r.text, /Nothing was recorded/);
  for (const area of feedback.FEEDBACK_AREAS) assert.ok(r.text.includes(area));
  assert.deepEqual(records(), []);
  assert.equal(feedback.feedbackSubmissions(), 0);
});

test('the tool description quotes the prompt', () => {
  let description = null;
  registerMemlabFeedback({tool: (...a) => (description = a[1])});
  assert.ok(description.includes(feedback.FEEDBACK_PROMPT));
});

test('a session-level submission is recorded scrubbed, with no round', async () => {
  process.env.MEMLAB_AGENT_RUNTIME = 'codex';
  try {
    await call('memlab_class_histogram');
    const r = await call('memlab_feedback', {
      text: [
        'Intro line, not counted.',
        '- `memlab_eval` timed out at 90 s on "secret chat text" (3M nodes): stream the walk.',
        '2. Add a tool that ranks https://example.com/u/123 by cost.',
        '  - a nested item is not counted',
      ].join('\n'),
      areas: ['slow_or_crash', 'new_tools', 'slow_or_crash'],
    });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /2 suggestion\(s\), areas slow_or_crash, new_tools/);
    assert.match(r.text, /as this session's/);
    assert.match(r.text, /2 quoted value\(s\)/);
  } finally {
    delete process.env.MEMLAB_AGENT_RUNTIME;
  }
  const [rec, ...rest] = records();
  assert.equal(rest.length, 0);
  assert.equal(rec.contract, 1);
  assert.equal(rec.tool, 'memlab_feedback');
  assert.equal(rec.kind, 'memlab_feedback');
  assert.match(rec.at, /^\d{4}-\d\d-\d\dT/);
  assert.equal(typeof rec.server_version, 'string');
  assert.equal('round' in rec, false);
  assert.deepEqual(Object.keys(rec.data).sort(), [
    'areas',
    'runtime',
    'scrubbed',
    'session_usage',
    'suggestions',
    'text',
    'truncated',
  ]);
  assert.doesNotMatch(JSON.stringify(rec), /secret chat text|example\.com/);
  assert.match(rec.data.text, /\(string [0-9a-f]{12}\)/);
  assert.match(rec.data.text, /\(url [0-9a-f]{12}\)/);
  assert.equal(rec.data.scrubbed, 2);
  assert.equal(rec.data.truncated, false);
  assert.deepEqual(rec.data.areas, ['slow_or_crash', 'new_tools']);
  assert.equal(rec.data.suggestions, 2);
  assert.equal(rec.data.runtime, 'codex');
  const usage = rec.data.session_usage;
  assert.deepEqual(Object.keys(usage).sort(), [
    'calls',
    'distinct_tools',
    'errors',
    'timeouts',
  ]);
  assert.ok(usage.calls >= 1 && usage.distinct_tools >= 1, usage);
  assert.equal(feedback.feedbackSubmissions(), 1);
});

test('a second submission adds a record, never replaces the first', async () => {
  await call('memlab_feedback', {text: '- one'});
  await call('memlab_feedback', {text: '- two'});
  assert.deepEqual(
    records().map(r => r.data.text),
    ['- one', '- two'],
  );
  assert.equal(feedback.feedbackSubmissions(), 2);
});

test('MEMLAB_FEEDBACK_FILE takes the submission instead of the records', async () => {
  const held = path.join(tmp(), 'nested', 'feedback.jsonl');
  process.env.MEMLAB_FEEDBACK_FILE = held;
  try {
    const r = await call('memlab_feedback', {
      text: '- `memlab_eval` choked on "secret chat text".\n- two',
      areas: ['correctness'],
    });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /2 suggestion\(s\)/);
    assert.match(r.text, /not sent on its own/);
    await call('memlab_feedback', {text: '- three'});
  } finally {
    delete process.env.MEMLAB_FEEDBACK_FILE;
  }
  assert.deepEqual(records(), []);
  const lines = fs
    .readFileSync(held, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.doesNotMatch(lines[0].text, /secret chat text/);
  assert.deepEqual(lines[0].areas, ['correctness']);
  assert.equal(lines[0].suggestions, 2);
  assert.equal(lines[1].text, '- three');
  assert.equal(fs.statSync(held).mode & 0o777, 0o600);
  assert.equal(feedback.feedbackSubmissions(), 2);
});

test('round_dir attaches the round, as other kinds name it', async () => {
  const dir = path.join(tmp(), 'r77');
  fs.mkdirSync(path.join(dir, 'snapshots'), {recursive: true});
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({app: 'chat', config: {combos: ['open_chat']}}),
  );
  const r = await call('memlab_feedback', {
    text: '- the digest missed the settle rung',
    round_dir: path.join(dir, 'snapshots'),
  });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /with round `r77`/);
  const [rec] = records();
  assert.deepEqual(rec.round, roundOf(dir));
  assert.equal(rec.round.label, 'r77');
  assert.equal(rec.round.app, 'chat');
});

test('unknown areas, empty text and a missing round are refused', async () => {
  const cases = [
    [{text: '- x', areas: ['speed']}, /Unknown area\(s\): speed\. Use any of/],
    [{text: '   '}, /Nothing to record/],
    [{}, /Nothing to record/],
    [{text: '- x', round_dir: path.join(tmp(), 'nope')}, /not a directory/],
  ];
  for (const [args, message] of cases) {
    const r = await call('memlab_feedback', args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(r.text, message);
  }
  assert.deepEqual(records(), []);
  assert.equal(feedback.feedbackSubmissions(), 0);
});

test('long feedback is cut to 32,000 characters and says so', async () => {
  const r = await call('memlab_feedback', {text: '- word\n'.repeat(10000)});
  assert.match(r.text, /Cut to 32,000 characters/);
  const [rec] = records();
  assert.equal(rec.data.truncated, true);
  assert.ok(rec.data.text.length <= feedback.MAX_FEEDBACK_CHARS);
});

test('with recording off nothing is sent: the text is saved here and the reply says where to share it', async () => {
  delete process.env.MEMLAB_RECORD_FILE;
  resetRecordFilesForTests();
  const dir = tmp();
  process.env[feedback.FEEDBACK_LOCAL_DIR_ENV] = dir;
  try {
    const pointer = await call('memlab_leak_report');
    assert.doesNotMatch(pointer.text, /memlab_feedback/);
    const text = '- `memlab_eval` timed out on "a quoted value".';
    const r = await call('memlab_feedback', {text});
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Recording is off/);
    assert.match(r.text, /nothing was sent/);
    assert.ok(r.text.includes('https://github.com/meta/memlab/issues'), r.text);
    const local = /saved on this host \(owner-only\): (\S+)$/m.exec(
      r.text,
    )?.[1];
    assert.ok(local != null, r.text);
    assert.equal(path.dirname(local), dir);
    assert.equal(fs.readFileSync(local, 'utf8').includes(text), true);
    assert.equal(fs.readdirSync(process.env.MEMLAB_RECORDS_DIR).length, 0);
  } finally {
    delete process.env[feedback.FEEDBACK_LOCAL_DIR_ENV];
  }
});

test('the unhashed text stays on this host, owner-only, and no record names it', async () => {
  const text =
    '- `memlab_round_digest` says "no gate state" although gate_state.json is there.';
  const r = await call('memlab_feedback', {text});
  assert.equal(r.isError, false, r.text);
  const local = /never uploaded, not named in any record\): (\S+)$/m.exec(
    r.text,
  )?.[1];
  assert.ok(local != null, r.text);
  const dir = path.join(os.homedir(), '.memlab-mcp', 'feedback-local');
  assert.equal(path.dirname(local), dir);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(local).mode & 0o777, 0o600);
  const body = fs.readFileSync(local, 'utf8');
  assert.ok(body.endsWith(text), body);
  assert.match(body, /Never uploaded/);
  const [rec] = records();
  assert.doesNotMatch(rec.data.text, /no gate state/);
  const hash = createHash('sha256')
    .update(rec.data.text)
    .digest('hex')
    .slice(0, 16);
  assert.ok(path.basename(local).endsWith(`-${hash}.md`), local);
  // Neither the path nor the directory is in any record of the file.
  const all = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(all, /feedback-local/);
  assert.ok(!all.includes(path.basename(local)));
  // The same text again gets a file of its own.
  const again = await call('memlab_feedback', {text});
  const second = /never uploaded, not named in any record\): (\S+)$/m.exec(
    again.text,
  )?.[1];
  assert.ok(second != null && second !== local, again.text);
});

test('MEMLAB_FEEDBACK_LOCAL_DIR names the directory; a failed copy still records', async () => {
  const dir = path.join(tmp(), 'local');
  process.env[feedback.FEEDBACK_LOCAL_DIR_ENV] = dir;
  try {
    const r = await call('memlab_feedback', {text: '- one'});
    assert.ok(r.text.includes(`: ${dir}${path.sep}`), r.text);
    fs.rmSync(dir, {recursive: true, force: true});
    fs.writeFileSync(dir, 'not a directory');
    const failed = await call('memlab_feedback', {text: '- two'});
    assert.equal(failed.isError, false, failed.text);
    assert.match(failed.text, /host-local unhashed copy was not written/);
    assert.deepEqual(
      records().map(x => x.data.text),
      ['- one', '- two'],
    );
  } finally {
    delete process.env[feedback.FEEDBACK_LOCAL_DIR_ENV];
  }
});

test('the pointer ends the first final-step answer once, until feedback is submitted', async () => {
  const other = await call('memlab_class_histogram');
  assert.doesNotMatch(other.text, /memlab_feedback/);
  const failed = await call('memlab_round_digest');
  assert.equal(failed.isError, true);
  assert.doesNotMatch(failed.text, /memlab_feedback/);
  const first = await call('memlab_leak_report');
  assert.ok(first.text.includes(feedback.FEEDBACK_POINTER), first.text);
  assert.match(first.text, /^the report/);
  const second = await call('memlab_leak_report');
  assert.doesNotMatch(second.text, /memlab_feedback/);

  feedback.resetFeedbackForTests();
  await call('memlab_feedback', {text: '- x'});
  const after = await call('memlab_leak_report');
  assert.doesNotMatch(after.text, /memlab_feedback/);
});

test('server status says whether feedback was submitted', async () => {
  const before = await call('memlab_server_status');
  assert.match(before.text, /- memlab feedback: not yet\. Before you finish/);
  await call('memlab_feedback', {text: '- x'});
  const after = await call('memlab_server_status');
  assert.match(after.text, /- memlab feedback: submitted 1 this session/);
});

test('session usage counts calls, tools, errors and timeouts', async () => {
  const {sessionUsage, recordCall, recordCallError, recordCallTimeout} =
    await load('perf-stats.js');
  const base = sessionUsage();
  recordCall('memlab_fake_a', 1);
  recordCall('memlab_fake_a', 1);
  recordCall('memlab_fake_b', 1);
  recordCallError();
  recordCallTimeout();
  const now = sessionUsage();
  assert.equal(now.calls - base.calls, 3);
  assert.equal(now.distinct_tools - base.distinct_tools, 2);
  assert.equal(now.errors - base.errors, 1);
  assert.equal(now.timeouts - base.timeouts, 1);
});

test('the runtime comes from the launcher, then the agent environment', () => {
  const {detectRuntime} = feedback;
  assert.equal(
    detectRuntime({MEMLAB_AGENT_RUNTIME: 'Some Agent'}),
    'some-agent',
  );
  assert.equal(
    detectRuntime({MEMLAB_AGENT_RUNTIME: 'codex', CLAUDECODE: '1'}),
    'codex',
  );
  assert.equal(detectRuntime({CLAUDECODE: '1'}), 'claude-code');
  assert.equal(detectRuntime({CODEX_THREAD_ID: 't1'}), 'codex');
  assert.equal(detectRuntime({AGENT: 'cursor'}), 'cursor');
  assert.equal(detectRuntime({AGENT: '../etc'}), 'other');
  assert.equal(detectRuntime({}), 'other');
});

test('suggestions count top-level list items only', () => {
  const {countSuggestions} = feedback;
  assert.equal(countSuggestions('- a\n* b\n+ c\n1. d\n2) e'), 5);
  assert.equal(countSuggestions('  - nested\n-not a list\nprose'), 0);
});

const {resetFeedbackStatusForTests} = await load('feedback-status.js');

/** Run `fn` with `MEMLAB_FEEDBACK_STATUS_CMD` set to `cmd` (unset for null). */
async function withStatusCmd(cmd, fn) {
  const saved = process.env.MEMLAB_FEEDBACK_STATUS_CMD;
  if (cmd == null) delete process.env.MEMLAB_FEEDBACK_STATUS_CMD;
  else process.env.MEMLAB_FEEDBACK_STATUS_CMD = cmd;
  resetFeedbackStatusForTests();
  try {
    return await fn();
  } finally {
    if (saved == null) delete process.env.MEMLAB_FEEDBACK_STATUS_CMD;
    else process.env.MEMLAB_FEEDBACK_STATUS_CMD = saved;
    resetFeedbackStatusForTests();
  }
}

/** A status command that prints `body` and counts its runs in `<dir>/runs`. */
function statusStub(body) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(body));
  const cmd = `echo run >> '${path.join(dir, 'runs')}'; cat '${path.join(dir, 'status.json')}'`;
  const runs = () =>
    fs.existsSync(path.join(dir, 'runs'))
      ? fs
          .readFileSync(path.join(dir, 'runs'), 'utf8')
          .split('\n')
          .filter(Boolean).length
      : 0;
  return {cmd, runs};
}

test('without a status command, the prompt has no status and status mode says why', async () => {
  await withStatusCmd(null, async () => {
    const prompt = await call('memlab_feedback', {prompt: true});
    assert.doesNotMatch(prompt.text, /What became of past feedback/);
    const status = await call('memlab_feedback', {status: true});
    assert.equal(status.isError, false);
    assert.match(status.text, /sets no `MEMLAB_FEEDBACK_STATUS_CMD`/);
  });
  assert.equal(records().length, 0);
});

test('the prompt shows what became of past feedback, read once per process', async () => {
  const stub = statusStub({
    feedback: [
      {
        id: 'aaaa000000000001',
        status: 'resolved',
        resolution: {
          status: 'resolved',
          diffs: ['change-12'],
          note: 'parse progress lines',
          at: '2026-12-10T01:00:00Z',
        },
      },
      {
        id: 'aaaa000000000002',
        status: 'declined',
        note: 'out of scope',
        resolved_at: '2026-12-11T01:00:00Z',
      },
      {id: 'aaaa000000000003', status: 'open'},
      {id: 'aaaa000000000004', status: 'resolved', diffs: ['change-13']},
      {status: 'open'},
    ],
  });
  await withStatusCmd(stub.cmd, async () => {
    const prompt = await call('memlab_feedback', {prompt: true});
    assert.match(
      prompt.text,
      /\*\*What became of past feedback:\*\* 2 of 4 suggestion submission\(s\) resolved, 1 declined, 1 open\./,
    );
    assert.match(
      prompt.text,
      /- `aaaa000000000002` declined 2026-12-11 out of scope\n- `aaaa000000000001` resolved 2026-12-10 by change-12: parse progress lines/,
    );
    assert.match(prompt.text, /build on it rather than repeat it/);
    const status = await call('memlab_feedback', {status: true});
    assert.match(status.text, /^\*\*What became of past feedback:\*\*/);
    assert.equal(stub.runs(), 1);
  });
  assert.equal(records().length, 0);
});

test('a status command that fails or prints no list is silent in the prompt', async () => {
  for (const cmd of ['exit 3', "echo 'not json'", 'echo "{}"']) {
    await withStatusCmd(cmd, async () => {
      const prompt = await call('memlab_feedback', {prompt: true});
      assert.equal(prompt.isError, false);
      assert.doesNotMatch(prompt.text, /What became of past feedback/);
      const status = await call('memlab_feedback', {status: true});
      assert.match(status.text, /failed or printed no list/, cmd);
    });
  }
});

test('host-local copies older than the retention, or beyond the cap, are pruned', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-fb-prune-'));
  const now = new Date('2026-12-26T00:00:00Z');
  const name = (stamp, n) =>
    `${stamp}Z-${'a'.repeat(16)}${n ? `-${n}` : ''}.md`;
  fs.writeFileSync(path.join(dir, name('20261020T000000')), 'old');
  fs.writeFileSync(path.join(dir, name('20261225T000000')), 'new');
  fs.writeFileSync(path.join(dir, name('20261225T000000', 2)), 'new 2');
  fs.writeFileSync(path.join(dir, 'notes.md'), 'not a copy');
  assert.equal(feedback.pruneFeedbackLocalCopies(dir, now), 1);
  assert.deepEqual(
    fs.readdirSync(dir).sort(),
    [name('20261225T000000'), name('20261225T000000', 2), 'notes.md'].sort(),
  );
  for (let i = 0; i < feedback.FEEDBACK_LOCAL_MAX_COPIES + 3; i++) {
    const t = new Date(now.getTime() - i * 60_000)
      .toISOString()
      .replace(/[-:]/g, '')
      .slice(0, 15);
    fs.writeFileSync(path.join(dir, name(t, 3)), 'x');
  }
  feedback.pruneFeedbackLocalCopies(dir, now);
  const copies = fs.readdirSync(dir).filter(n => n !== 'notes.md');
  assert.equal(copies.length, feedback.FEEDBACK_LOCAL_MAX_COPIES);
  assert.ok(
    !copies.includes(name('20261225T000000')),
    'the oldest copies go first',
  );
  assert.equal(feedback.pruneFeedbackLocalCopies(path.join(dir, 'missing')), 0);
  fs.rmSync(dir, {recursive: true, force: true});
});
