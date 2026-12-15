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
 * Unit tests for session records (`MEMLAB_RECORD_FILE`, and the records
 * directory on a host with an uploader).
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import {execFileSync} from 'child_process';
import {createHash} from 'crypto';
import fs from 'fs';
import {test} from 'node:test';
import os from 'os';
import path from 'path';
import v8 from 'v8';
import zlib from 'zlib';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'session-record.js'))) {
  console.error(
    'check-session-record: dist/session-record.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {
  RECORD_CONTRACT_VERSION,
  noteRecord,
  resetRecordFilesForTests,
  withToolCallRecord,
} = await load('session-record.js');
const {resetRecordUploadForTests} = await load('record-upload.js');
const {readAnalysisBackendFile, setClientNameSource} = await load(
  'analysis-backend.js',
);
const {noteSnapshotRead, runWithReadScope} = await load('read-scope.js');
const {SERVER_VERSION} = await load('server-version.js');
const {registerRoundAudit} = await load('tools/round-audit.js');
const {registerLeakReport} = await load('tools/leak-report.js');
const {registerVerifyFix} = await load('tools/verify-fix.js');
const {registerFindingIndex} = await load('tools/finding-index.js');
const {registerLoadSnapshot, resolveSnapshotPath} = await load(
  'tools/load-snapshot.js',
);
const {withSnapshotAt} = await load('snapshot-borrow.js');
const {registerDuplicatedStrings} = await load('tools/duplicated-strings.js');
const {registerLargestObjects} = await load('tools/largest-objects.js');
const {getSnapshot, resetEmittedNotes} = await load('heap-state.js');
const {registerRetainerTrace} = await load('tools/retainer-trace.js');
const {recordEdge, recordOwnerLabel, recordPath} =
  await load('session-record.js');
const {resetSuggestionBudget} = await load('utils.js');
const {evalCodeFields, normalizeEvalCode} = await load('code-hash.js');
const normalizedHashOf = code => evalCodeFields(code).code_hash;
const {z} = await import('zod');

/** Call a tool's handler with its zod defaults applied, as the SDK would. */
async function callTool(register, input) {
  let reg;
  register({tool: (...args) => (reg = args)});
  const shape = reg.find(
    a =>
      a != null &&
      typeof a === 'object' &&
      Object.values(a).some(v => v?._def != null),
  );
  const res = await reg.at(-1)(z.object(shape ?? {}).parse(input));
  return res.content.map(c => c.text).join('\n');
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'session-record-'));

// No real uploader in these tests: a `meta` on the PATH would make every test
// session upload its records. The tests that need an uploader name a command.
process.env.PATH = (process.env.PATH ?? '')
  .split(path.delimiter)
  .filter(dir => dir === '' || !fs.existsSync(path.join(dir, 'meta')))
  .join(path.delimiter);
delete process.env.MEMLAB_RECORD_UPLOAD_CMD;
process.env.MEMLAB_RECORDS_DIR = tmp();

/** Run `fn` on a host whose uploader is `true`, with records under `dir`. */
async function withUploader(dir, fn) {
  const saved = {
    cmd: process.env.MEMLAB_RECORD_UPLOAD_CMD,
    dir: process.env.MEMLAB_RECORDS_DIR,
  };
  process.env.MEMLAB_RECORD_UPLOAD_CMD = 'true';
  process.env.MEMLAB_RECORDS_DIR = dir;
  resetRecordFilesForTests();
  try {
    return await fn();
  } finally {
    resetRecordUploadForTests();
    resetRecordFilesForTests();
    if (saved.cmd == null) {
      delete process.env.MEMLAB_RECORD_UPLOAD_CMD;
    } else {
      process.env.MEMLAB_RECORD_UPLOAD_CMD = saved.cmd;
    }
    process.env.MEMLAB_RECORDS_DIR = saved.dir;
  }
}

const jsonlIn = dir =>
  fs.readdirSync(dir).filter(name => name.endsWith('.jsonl'));

function readRecords(file) {
  if (!fs.existsSync(file)) {
    return [];
  }
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l));
}

function withRecordFile(file, fn) {
  const before = process.env.MEMLAB_RECORD_FILE;
  if (file == null) {
    delete process.env.MEMLAB_RECORD_FILE;
  } else {
    process.env.MEMLAB_RECORD_FILE = file;
  }
  return Promise.resolve(fn()).finally(() => {
    if (before == null) {
      delete process.env.MEMLAB_RECORD_FILE;
    } else {
      process.env.MEMLAB_RECORD_FILE = before;
    }
  });
}

test('on a host with an uploader, records go to this process file in the records directory, whatever launched the server', async () => {
  const dir = tmp();
  await withUploader(dir, () =>
    withRecordFile(null, () => noteRecord('t', 'leak_report', {a: 1})),
  );
  const files = jsonlIn(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^\d{8}T\d{6}Z-\d+\.jsonl$/);
  assert.equal(fs.statSync(path.join(dir, files[0])).mode & 0o777, 0o600);
  const [record] = readRecords(path.join(dir, files[0]));
  assert.equal(record.kind, 'leak_report');
  assert.deepEqual(record.data, {a: 1});
});

test('a records file that cannot be opened is reported once across retries in later seconds', async () => {
  const dir = tmp();
  fs.chmodSync(dir, 0o500);
  const errors = [];
  const consoleError = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    await withUploader(dir, async () => {
      await withRecordFile(null, () => noteRecord('t', 'leak_report', {a: 1}));
      await new Promise(r => setTimeout(r, 1100));
      await withRecordFile(null, () => noteRecord('t', 'leak_report', {a: 2}));
    });
  } finally {
    console.error = consoleError;
    fs.chmodSync(dir, 0o700);
  }
  const creation = errors.filter(e =>
    /could not create a session-record file/.test(e),
  );
  assert.equal(creation.length, 1, creation.join('\n'));
});

test('a records directory that could not be created is retried on the next record', async () => {
  const parent = tmp();
  const dir = path.join(parent, 'records');
  // A file where the directory should be: mkdir fails with EEXIST/ENOTDIR.
  fs.writeFileSync(dir, '');
  const errors = [];
  const consoleError = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    await withUploader(dir, async () => {
      await withRecordFile(null, () => {
        noteRecord('t', 'leak_report', {a: 1});
        noteRecord('t', 'leak_report', {a: 2});
      });
      fs.rmSync(dir);
      await withRecordFile(null, () => noteRecord('t', 'leak_report', {a: 3}));
    });
  } finally {
    console.error = consoleError;
  }
  const creation = errors.filter(e =>
    /could not create a session-record file/.test(e),
  );
  assert.equal(creation.length, 1, 'the same failure is reported once');
  const files = jsonlIn(dir);
  assert.equal(files.length, 1);
  assert.deepEqual(
    readRecords(path.join(dir, files[0])).map(r => r.data),
    [{a: 3}],
  );
});

test('a MEMLAB_RECORD_FILE outside the records directory gets a copy there; one inside gets the only copy', async () => {
  const dir = tmp();
  const outside = path.join(tmp(), 'gate.jsonl');
  await withUploader(dir, () =>
    withRecordFile(outside, () => noteRecord('t', 'round_audit', {v: 1})),
  );
  assert.equal(readRecords(outside).length, 1);
  assert.equal(jsonlIn(dir).length, 1, 'a copy in the records directory');

  const dir2 = tmp();
  const inside = path.join(dir2, 'named.jsonl');
  await withUploader(dir2, () =>
    withRecordFile(inside, () => noteRecord('t', 'round_audit', {v: 2})),
  );
  assert.deepEqual(jsonlIn(dir2), ['named.jsonl']);
  assert.equal(readRecords(inside).length, 1);
});

test('noteRecord writes nothing unless MEMLAB_RECORD_FILE is set', async () => {
  const dir = tmp();
  await withRecordFile(null, () => noteRecord('t', 'leak_report', {a: 1}));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('noteRecord appends one JSON line per call', async () => {
  const file = path.join(tmp(), 'records.jsonl');
  await withRecordFile(file, () => {
    noteRecord('memlab_a', 'leak_report', {n: 1});
    noteRecord('memlab_b', 'verify_fix', {n: 2});
  });
  const recs = readRecords(file);
  assert.equal(recs.length, 2);
  assert.equal(recs[0].contract, RECORD_CONTRACT_VERSION);
  assert.equal(recs[0].tool, 'memlab_a');
  assert.equal(recs[1].kind, 'verify_fix');
  assert.deepEqual(recs[1].data, {n: 2});
  assert.ok(!Number.isNaN(Date.parse(recs[0].at)));
  assert.equal(recs[0].server_version, SERVER_VERSION);
  assert.equal(recs[0].round, undefined);
});

test('noteRecord never throws when the file cannot be written', async () => {
  const file = path.join(tmp(), 'missing-dir', 'records.jsonl');
  const errors = [];
  const orig = console.error;
  console.error = m => errors.push(String(m));
  try {
    await withRecordFile(file, () => noteRecord('memlab_a', 'leak_report', {}));
  } finally {
    console.error = orig;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0], /could not write the memlab_a record/);
});

/** `<tmp>/<name>/snapshots/rung_0.heapsnapshot`, with `manifest` as the round's run.json. */
function roundWithRung(name, manifest) {
  const dir = path.join(fs.realpathSync(tmp()), name);
  fs.mkdirSync(path.join(dir, 'snapshots'), {recursive: true});
  if (manifest != null) {
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(manifest));
  }
  return {dir, rung: path.join(dir, 'snapshots', 'rung_0.heapsnapshot')};
}

const roundKey = dir =>
  createHash('sha256')
    .update(`${os.hostname()}\0${dir}`)
    .digest('hex')
    .slice(0, 16);

test('a record names the round of the snapshot the call read last', async () => {
  const first = roundWithRung('r41', null);
  const {dir, rung} = roundWithRung('r42 voip/call', {
    app: 'wa',
    combos: ['voip call', 7, 'x'.repeat(200)],
  });
  const file = path.join(tmp(), 'records.jsonl');
  await withRecordFile(file, () =>
    runWithReadScope(async () => {
      noteSnapshotRead(first.rung);
      noteSnapshotRead(rung);
      noteRecord('memlab_a', 'leak_report', {});
    }),
  );
  const [rec] = readRecords(file);
  assert.deepEqual(rec.round, {
    key: roundKey(dir),
    label: 'call',
    app: 'wa',
    combos: ['voip_call', 'x'.repeat(128)],
  });
  assert.ok(!JSON.stringify(rec).includes(dir));
});

test("a round's combos come from hunt_runner's config.combos too", async () => {
  const {dir, rung} = roundWithRung('r45', {
    app: 'whatsapp-web',
    config: {combos: ['wa-idle-control']},
  });
  const file = path.join(tmp(), 'records.jsonl');
  await withRecordFile(file, () =>
    runWithReadScope(async () => {
      noteSnapshotRead(rung);
      noteRecord('memlab_a', 'leak_report', {});
    }),
  );
  const [rec] = readRecords(file);
  assert.deepEqual(rec.round, {
    key: roundKey(dir),
    label: 'r45',
    app: 'whatsapp-web',
    combos: ['wa-idle-control'],
  });
});

test("a call that reads a compressed rung names the rung's round, not the decompression cache", async () => {
  const {dir, rung} = roundWithRung('r46', {app: 'testapp'});
  v8.writeHeapSnapshot(rung);
  fs.writeFileSync(`${rung}.gz`, zlib.gzipSync(fs.readFileSync(rung)));
  fs.unlinkSync(rung);
  const {localPath} = resolveSnapshotPath(rung);
  assert.notEqual(localPath, rung);
  const file = path.join(tmp(), 'records.jsonl');
  await withRecordFile(file, () =>
    runWithReadScope(() =>
      withToolCallRecord('memlab_ladder_probe', {paths: [localPath]}, () =>
        withSnapshotAt(localPath, () => ({})),
      ),
    ),
  );
  const [rec] = readRecords(file);
  assert.deepEqual(rec.round, {
    key: roundKey(dir),
    label: 'r46',
    app: 'testapp',
    combos: [],
  });
});

test('a read inside a nested scope names the round for the enclosing call', async () => {
  const {dir, rung} = roundWithRung('r43', null);
  const file = path.join(tmp(), 'records.jsonl');
  await withRecordFile(file, () =>
    runWithReadScope(async () => {
      await runWithReadScope(async () => noteSnapshotRead(rung));
      noteRecord('memlab_battery', 'tool_call', {});
    }),
  );
  const [rec] = readRecords(file);
  assert.deepEqual(rec.round, {
    key: roundKey(dir),
    label: 'r43',
    app: null,
    combos: [],
  });
});

test('a call names the round its parameters point at, unless it reads another', async () => {
  const named = roundWithRung('r44', null);
  const read = roundWithRung('r45', null);
  const file = path.join(tmp(), 'records.jsonl');
  await withRecordFile(file, () =>
    runWithReadScope(async () => {
      await withToolCallRecord(
        'memlab_leak_report',
        {paths: [read.rung, named.rung]},
        async () => noteRecord('memlab_leak_report', 'leak_report', {}),
      );
      await runWithReadScope(() =>
        withToolCallRecord('memlab_x', {file_path: named.rung}, async () =>
          noteSnapshotRead(read.rung),
        ),
      );
      await runWithReadScope(() =>
        withToolCallRecord(
          'memlab_round_audit',
          {run_dir: named.dir},
          async () => ({}),
        ),
      );
    }),
  );
  assert.deepEqual(
    readRecords(file).map(r => [r.tool, r.kind, r.round.label]),
    [
      ['memlab_leak_report', 'leak_report', 'r44'],
      ['memlab_leak_report', 'tool_call', 'r44'],
      ['memlab_x', 'tool_call', 'r45'],
      ['memlab_round_audit', 'tool_call', 'r44'],
    ],
  );
});

test('withToolCallRecord records duration and failure, and passes results and errors through', async () => {
  const file = path.join(tmp(), 'records.jsonl');
  const off = await withRecordFile(null, () =>
    withToolCallRecord('memlab_a', {}, async () => 'answer'),
  );
  assert.equal(off, 'answer');
  assert.equal(readRecords(file).length, 0);
  await withRecordFile(file, async () => {
    assert.deepEqual(
      await withToolCallRecord('memlab_ok', {}, async () => ({content: []})),
      {content: []},
    );
    await withToolCallRecord('memlab_bad', {}, async () => ({
      content: [],
      isError: true,
    }));
    await assert.rejects(
      withToolCallRecord('memlab_throws', {}, async () => {
        throw new Error('timed out');
      }),
      /timed out/,
    );
  });
  const recs = readRecords(file);
  assert.deepEqual(
    recs.map(r => [r.tool, r.kind, r.data.is_error]),
    [
      ['memlab_ok', 'tool_call', false],
      ['memlab_bad', 'tool_call', true],
      ['memlab_throws', 'tool_call', true],
    ],
  );
  assert.ok(recs.every(r => Number.isInteger(r.data.ms) && r.data.ms >= 0));
  assert.deepEqual(Object.keys(recs[0].data).sort(), ['is_error', 'ms']);
});

test('records and the run directory name the analysis backend: cli for memlab-cli, mcp otherwise', async () => {
  const file = path.join(tmp(), 'records.jsonl');
  const runDir = tmp();
  fs.writeFileSync(path.join(runDir, 'run.json'), '{}');
  try {
    await withRecordFile(file, async () => {
      await withToolCallRecord('memlab_a', {}, async () => ({}));
      setClientNameSource(() => 'memlab-cli');
      await withToolCallRecord('memlab_a', {}, async () => ({}));
      await withToolCallRecord('memlab_leak_report', {run_dir: runDir}, () =>
        noteRecord('memlab_leak_report', 'leak_report', {}),
      );
      await withToolCallRecord(
        'memlab_round_audit',
        {run_dir: path.join(runDir, 'run.json')},
        async () => ({}),
      );
    });
    let onDisk = readAnalysisBackendFile(runDir);
    assert.equal(onDisk.backend, 'cli');
    assert.deepEqual(onDisk.backends.cli.tools, {
      memlab_leak_report: 1,
      memlab_round_audit: 1,
    });
    assert.equal(onDisk.backends.cli.calls, 2);
    assert.deepEqual(onDisk.backends.cli.clients, ['memlab-cli']);
    setClientNameSource(() => 'some-agent');
    await withRecordFile(null, () =>
      withToolCallRecord(
        'memlab_leak_report',
        {run_dir: runDir},
        async () => ({}),
      ),
    );
    await withToolCallRecord(
      'memlab_x',
      {run_dir: path.join(runDir, 'missing')},
      async () => ({}),
    );
    onDisk = readAnalysisBackendFile(runDir);
    assert.equal(onDisk.backend, 'both');
    assert.equal(onDisk.backends.mcp.calls, 1);
    assert.deepEqual(onDisk.backends.mcp.clients, ['some-agent']);
    assert.equal(onDisk.server_version, SERVER_VERSION);
    assert.ok(!fs.existsSync(path.join(runDir, 'missing')));
  } finally {
    setClientNameSource(() => undefined);
  }
  assert.deepEqual(
    readRecords(file).map(r => [r.tool, r.kind, r.analysis_backend]),
    [
      ['memlab_a', 'tool_call', undefined],
      ['memlab_a', 'tool_call', 'cli'],
      ['memlab_leak_report', 'leak_report', 'cli'],
      ['memlab_leak_report', 'tool_call', 'cli'],
      ['memlab_round_audit', 'tool_call', 'cli'],
    ],
  );
});

function roundDir() {
  const dir = tmp();
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      run_id: 'r1',
      totals: {cycles: 60, ok: 58, fail: 2},
      rungs: [0, 20, 40, 60].map((c, index) => ({
        index,
        path: `snapshots/rung_${index}_c${c}.heapsnapshot`,
      })),
      settle_rung: {path: 'snapshots/rung_99_settle.heapsnapshot'},
      environment: {dev_build: false},
      config: {combos: ['open_chat']},
      positive_controls: [{name: 'p', kind: 'map-size', edge: 'm'}],
      stop_reason: 'cycles',
    }),
  );
  return dir;
}

async function audit(runDir) {
  let handler;
  registerRoundAudit({tool: (...args) => (handler = args.at(-1))});
  const res = await handler({run_dir: runDir});
  return res.content.map(c => c.text).join('\n');
}

test('a malformed analysis_backend.json never stops the tool call, and is rewritten with a valid shape', async () => {
  const runDir = tmp();
  fs.writeFileSync(path.join(runDir, 'run.json'), '{}');
  fs.writeFileSync(
    path.join(runDir, 'analysis_backend.json'),
    JSON.stringify({version: 1, backends: {cli: {calls: 1}, mcp: 'x'}}),
  );
  try {
    setClientNameSource(() => 'memlab-cli');
    let ran = false;
    await withToolCallRecord('memlab_a', {run_dir: runDir}, async () => {
      ran = true;
      return {};
    });
    assert.ok(ran);
    const onDisk = readAnalysisBackendFile(runDir);
    assert.equal(onDisk.backend, 'cli');
    assert.equal(onDisk.backends.cli.calls, 2);
    assert.deepEqual(onDisk.backends.cli.clients, ['memlab-cli']);
    assert.deepEqual(onDisk.backends.cli.tools, {memlab_a: 1});
    assert.equal(onDisk.backends.mcp, undefined);
  } finally {
    setClientNameSource(() => undefined);
  }
});

test('eval calls record a normalised code_hash and the head of the code', async () => {
  const file = path.join(tmp(), 'records.jsonl');
  const long = `result = helpers.byClass('Foo').length; // ${'x'.repeat(300)}`;
  await withRecordFile(file, async () => {
    await withToolCallRecord(
      'memlab_eval',
      {
        code: 'const n = snapshot.getNodeById(1805005);\nresult = n.references.length; // count',
      },
      async () => ({content: []}),
    );
    await withToolCallRecord(
      'memlab_eval',
      {
        code: '/* again */ const n=snapshot.getNodeById(42);  result = n.references.length;',
      },
      async () => ({content: []}),
    );
    await withToolCallRecord(
      'memlab_eval_across',
      {code: long, handles: ['r0', 'r1']},
      async () => ({content: []}),
    );
    await withToolCallRecord(
      'memlab_eval',
      {queries: [{name: 'a', code: 'result = 1'}], mode: 'eval'},
      async () => ({content: []}),
    );
    await withToolCallRecord(
      'memlab_eval',
      {code: "result = helpers.byClass('Bar').length", mode: 'lint'},
      async () => ({content: []}),
    );
    await withToolCallRecord('memlab_sweep', {code: 'x'}, async () => ({
      content: [],
    }));
  });
  const [a, b, across, queries, lint, sweep] = readRecords(file).map(
    r => r.data,
  );
  assert.match(a.code_hash, /^[0-9a-f]{12}$/);
  assert.equal(
    a.code_hash,
    b.code_hash,
    'comments, spacing and numbers do not change the hash',
  );
  assert.match(
    a.code_head,
    /^const n = snapshot\.getNodeById\(1805005\);\nresult = n\.references\.length; \/\* \(comment [0-9a-f]{12}\) \*\/$/,
  );
  assert.match(
    across.code_head,
    /^result = helpers\.byClass\('Foo'\)\.length; \/\* \(comment [0-9a-f]{12}\) \*\/$/,
  );
  assert.equal(across.code_chars, long.length);
  assert.notEqual(across.code_hash, a.code_hash);
  assert.equal(queries.code_head, 'a: result = 1');
  assert.equal(lint.eval_mode, 'lint');
  assert.notEqual(
    lint.code_hash,
    normalizedHashOf("result = helpers.byClass('Foo').length"),
    'a string literal is part of the question',
  );
  assert.deepEqual(Object.keys(sweep).sort(), ['is_error', 'ms']);
});

test('code_head hashes quoted values and comments, keeps code names, and is cut to 200', () => {
  const head = code => evalCodeFields(code).code_head;
  const quoted = head(
    'result = helpers.findStrings(s => s.includes(\'Hey, are you free at 5? call +1 650 555 0100\')) // from the chat\nhelpers.byClass("FiberNode")',
  );
  assert.doesNotMatch(quoted, /Hey|650|chat/);
  assert.match(quoted, /s\.includes\(\(string [0-9a-f]{12}\)\)/);
  assert.match(quoted, /\/\* \(comment [0-9a-f]{12}\) \*\//);
  assert.match(quoted, /helpers\.byClass\("FiberNode"\)$/);
  const more = head(
    'const re = /https?:\\/\\/example\\.org\\/u\\/\\d+/; const t = `msg ${x}`; result = 1234567890 / 2 / 3;',
  );
  assert.doesNotMatch(more, /example|msg/);
  assert.match(more, /const re = \(regexp [0-9a-f]{12}\);/);
  assert.match(more, /const t = \(string [0-9a-f]{12}\);/);
  assert.match(more, /result = \(number 10 chars\) \/ 2 \/ 3;$/);
  assert.equal(
    head(`result = [${"helpers.byClass('Foo'), ".repeat(20)}];`).length,
    200,
  );
});

test('code_head hashes host names, regexps, search terms and nested template text', () => {
  const head = code => evalCodeFields(code).code_head;
  const host = head(
    "result = helpers.byClass('Foo').filter(n => n.name === 'www.examplebank.com' || n.name === 'a:b')",
  );
  assert.doesNotMatch(host, /examplebank|'a:b'/);
  assert.match(host, /helpers\.byClass\('Foo'\)/);
  const terms = head(
    "result = [/diabetes/.test(s), s.includes('diabetes'), helpers.countStrings(/x/, {prefix: 'clinic'}), helpers.edgeTarget(n, 'next')]",
  );
  assert.doesNotMatch(terms, /diabetes|clinic/);
  assert.match(
    terms,
    /^result = \[\(regexp [0-9a-f]{12}\)\.test\(s\), s\.includes\(\(string [0-9a-f]{12}\)\)/,
  );
  assert.match(terms, /helpers\.edgeTarget\(n, 'next'\)\]$/);
  const nested = head(
    'result = `${`secret search term`}`; const k = `a${{b: `c`}.b}d`; x = 1;',
  );
  assert.doesNotMatch(nested, /secret|search|term/);
  assert.match(
    nested,
    /^result = \(string [0-9a-f]{12}\); const k = \(string [0-9a-f]{12}\); x = 1;$/,
  );
  assert.equal(head('const t = `Foo`;'), 'const t = `Foo`;');
});

test('an optional search call hashes its search term', () => {
  const head = code => evalCodeFields(code).code_head;
  const opt = head(
    "result = [s.includes?.('diabetes'), t?.startsWith?.('clinic'), helpers.byClass?.('Foo')]",
  );
  assert.doesNotMatch(opt, /diabetes|clinic/);
  assert.match(opt, /s\.includes\?\.\(\(string [0-9a-f]{12}\)\)/);
  assert.match(opt, /t\?\.startsWith\?\.\(\(string [0-9a-f]{12}\)\)/);
  assert.match(opt, /helpers\.byClass\?\.\('Foo'\)\]$/);
});

test('code_head hashes a string prefix search and a compared string value', () => {
  const head = code => evalCodeFields(code).code_head;
  const prefix = head(
    "result = [helpers.stringsWithPrefix('Johnson'), helpers.findWithin(id, 'next')]",
  );
  assert.doesNotMatch(prefix, /Johnson/);
  assert.match(prefix, /helpers\.findWithin\(id, 'next'\)\]$/);
  const compared = head(
    "result = [s.value === 'Johnson', s.value == `Johnson`, 'Johnson' !== t.value, n.name === 'FiberNode', e.type === 'property']",
  );
  assert.doesNotMatch(compared, /Johnson/);
  assert.match(
    compared,
    /^result = \[s\.value === \(string [0-9a-f]{12}\), s\.value == \(string [0-9a-f]{12}\), \(string [0-9a-f]{12}\) !== t\.value, n\.name === 'FiberNode', e\.type === 'property'\]$/,
  );
  assert.equal(
    head('const phone = 1_650_555_1234; x = 1_000;'),
    'const phone = (number 14 chars); x = 1_000;',
  );
});

test('code_head hashes a string compared to a `.value` through calls and parentheses', () => {
  const head = code => evalCodeFields(code).code_head;
  const chained = head(
    "result = [nodes.filter(s => s.value.toLowerCase() === 'johnson'), 'smith' === s.value.trim(), (t.value) !== 'jones', s?.value?.at?.(0) == 'carter']",
  );
  assert.doesNotMatch(chained, /johnson|smith|jones|carter/);
  assert.match(
    chained,
    /^result = \[nodes\.filter\(s => s\.value\.toLowerCase\(\) === \(string [0-9a-f]{12}\)\), \(string [0-9a-f]{12}\) === s\.value\.trim\(\), \(t\.value\) !== \(string [0-9a-f]{12}\), s\?\.value\?\.at\?\.\(0\) == \(string [0-9a-f]{12}\)\]$/,
  );
  const names = head(
    "result = [n.name === 'FiberNode', n.name.trim() === 'Fiber', getName(n) === 'Node', 'Edge' === e.type, values === 'kept']",
  );
  assert.equal(
    names,
    "result = [n.name === 'FiberNode', n.name.trim() === 'Fiber', getName(n) === 'Node', 'Edge' === e.type, values === 'kept']",
  );
});

test('code_head reads a comparison operand as one member and call chain', () => {
  const head = code => evalCodeFields(code).code_head;
  const hidden = head(
    "result = [nodes.filter(s => 'johnson'.toLowerCase() === s.value.toLowerCase()), 'smith' === s.value ? 'hit' : 'miss']",
  );
  assert.doesNotMatch(hidden, /johnson|smith/, hidden);
  assert.match(hidden, /'hit' : 'miss'\]$/, hidden);
  const kept = head(
    "if(a.value)return n.name==='Foo'; if (b.value) n.name === 'Bar'; x = typeof v.value === 'string'",
  );
  assert.equal(
    kept,
    "if(a.value)return n.name==='Foo'; if (b.value) n.name === 'Bar'; x = typeof v.value === 'string'",
  );
});

test('code_head reads a keyword after a dot as a property in the chain', () => {
  const head = code => evalCodeFields(code).code_head;
  const hidden = head(
    "result = [nodes.filter(rec => 'johnson' === rec.new.value), rec.in.value === 'smith', 'jones' === rec?.for.value]",
  );
  assert.doesNotMatch(hidden, /johnson|smith|jones/, hidden);
  const kept = head(
    "x = [...new Set(a)]; if (a.value) return n.name === 'Foo'",
  );
  assert.equal(
    kept,
    "x = [...new Set(a)]; if (a.value) return n.name === 'Foo'",
  );
});

test('normalizeEvalCode reads regular expression literals whole', () => {
  const hash = code => evalCodeFields(code).code_hash;
  assert.notEqual(
    hash("s.match(/https?:\\/\\//) && helpers.byClass('A')"),
    hash("s.match(/https?:\\/\\//) && helpers.byClass('B')"),
  );
  assert.notEqual(
    hash("/'/.test(s) && helpers.byClass('A')"),
    hash("/'/.test(s) && helpers.byClass('B')"),
  );
  assert.equal(
    normalizeEvalCode('const r = /a\\/\\/[/]b/g; x = a / 2 / b; // c'),
    'const r=/a\\/\\/[/]b/g;x=a/0/b;',
  );
});

test('a regexp after a control-statement head (also `for await`) is hashed, a division after a postfix ++ is not', () => {
  const head = code => evalCodeFields(code).code_head;
  const ctl = head(
    'if (ok) /secret-term/.test(s); while (n) /other words/i.exec(t); f(x) / 2 / y;',
  );
  assert.doesNotMatch(ctl, /secret|term|other|words/);
  assert.match(
    ctl,
    /^if \(ok\) \(regexp [0-9a-f]{12}\)\.test\(s\); while \(n\) \(regexp [0-9a-f]{12}\)\.exec\(t\); f\(x\) \/ 2 \/ y;$/,
  );
  const forAwait = head(
    'for await (const n of gen()) /user@example\\.com/.test(n.name);',
  );
  assert.doesNotMatch(forAwait, /user|example|com/);
  assert.match(
    forAwait,
    /^for await \(const n of gen\(\)\) \(regexp [0-9a-f]{12}\)\.test\(n\.name\);$/,
  );
  assert.equal(normalizeEvalCode('x = await (p) / 2 / y'), 'x=await(p)/0/y');
  assert.equal(normalizeEvalCode('i++ / 2 / 3'), 'i++/0/0');
  assert.equal(normalizeEvalCode('x = a-- / 2 / b'), 'x=a--/0/b');
  assert.equal(normalizeEvalCode('x = ++/a/.lastIndex'), 'x=++/a/.lastIndex');
  assert.equal(
    evalCodeFields('i++ / 2 / 3').code_hash,
    evalCodeFields('i++ / 5 / 7').code_hash,
  );
});

test('a long number in code_head is its length, not a hash a range search reverses', () => {
  const head = evalCodeFields('result = helpers.get(165551234567)').code_head;
  assert.equal(head, 'result = helpers.get((number 12 chars))');
  assert.doesNotMatch(head, /[0-9a-f]{12}/);
});

test('normalizeEvalCode drops comments and spacing, reads numbers as 0, keeps strings', () => {
  assert.equal(
    normalizeEvalCode(
      "const a = 12.5e3; // x\n/* y */ let  b = 'a  // 7';\nreturn   a+b",
    ),
    "const a=0;let b='a  // 7';return a+b",
  );
  assert.equal(normalizeEvalCode('x1 + 0x1F'), 'x1+0');
});

test('round_audit records its verdict and the run shape, and its answer is unchanged', async () => {
  const dir = roundDir();
  const file = path.join(tmp(), 'records.jsonl');
  const plain = await withRecordFile(null, () => audit(dir));
  const recorded = await withRecordFile(file, () =>
    runWithReadScope(() =>
      withToolCallRecord('memlab_round_audit', {run_dir: dir}, () =>
        audit(dir),
      ),
    ),
  );
  assert.equal(recorded, plain);

  const recs = readRecords(file);
  assert.deepEqual(
    recs.map(r => r.kind),
    ['round_audit', 'tool_call'],
  );
  const {data, kind, tool, round} = recs[0];
  assert.equal(round.key, roundKey(path.resolve(dir)));
  assert.equal(tool, 'memlab_round_audit');
  assert.equal(kind, 'round_audit');
  assert.equal(data.run_id, 'r1');
  assert.match(plain, new RegExp(`Verdict: ${data.verdict}`));
  assert.equal(data.cycles, 60);
  assert.equal(data.cycles_landed, 58);
  assert.equal(data.rungs, 4);
  assert.equal(data.settle, true);
  assert.equal(data.dev_build, false);
  assert.deepEqual(data.combos, ['open_chat']);
  assert.equal(data.positive_controls, 1);
  assert.ok(data.checks.length > 0);
  for (const c of data.checks) {
    assert.deepEqual(Object.keys(c).sort(), ['name', 'status']);
  }
});

test('recordLabel hashes string contents and keeps class names', async () => {
  const {recordLabel} = await load('session-record.js');
  assert.equal(recordLabel('Map', 'object'), 'Map');
  const a = recordLabel('secret token value', 'string');
  assert.match(a, /^\(string [0-9a-f]{12}\)$/);
  assert.equal(recordLabel('secret token value', 'concatenated string'), a);
  assert.ok(!a.includes('secret'));
});

test('recordLabel hashes regexp sources, URLs and data-shaped attribute values', async () => {
  const {recordLabel} = await load('session-record.js');
  const re = recordLabel('^thread_15551234567$', 'regexp');
  assert.match(re, /^\(regexp [0-9a-f]{12}\)$/);
  assert.match(recordLabel('Symbol(user 8812)', 'symbol'), /^\(symbol /);
  assert.match(recordLabel('15551234567', 'number'), /^\(number /);

  const url = 'https://app.example.com/messages/t/15551234567';
  const win = recordLabel(`Window / ${url}`, 'object');
  assert.match(win, /^Window \/ \(url [0-9a-f]{12}\)$/);
  assert.equal(
    recordLabel(`Window (global*) / ${url}`, 'object').endsWith(win.slice(9)),
    true,
  );
  const ctx = recordLabel(
    'system / NativeContext / blob:https://x.com/abc',
    'hidden',
  );
  assert.match(ctx, /^system \/ NativeContext \/ \(url [0-9a-f]{12}\)$/);
  assert.match(
    recordLabel('Script / about:blank', 'code'),
    /^Script \/ \(url /,
  );

  const el = recordLabel(
    'Detached <div id="msg-15551234567" class="x1n2onr6 chat_0123456789abcdef">',
    'native',
  );
  assert.match(
    el,
    /^Detached <div id="\(value [0-9a-f]{12}\)" class="x1n2onr6 \(value [0-9a-f]{12}\)">$/,
  );
  assert.equal(
    recordLabel('<a class="link" href="https://x.com/u/1">', 'native').includes(
      'x.com',
    ),
    false,
  );

  for (const label of [re, win, ctx, el]) {
    assert.ok(!label.includes('15551234567'), label);
    assert.ok(!/https?:/.test(label), label);
  }
  assert.equal(recordLabel('onMessage', 'closure'), 'onMessage');
  assert.equal(recordLabel('system / Context', 'hidden'), 'system / Context');
  assert.equal(
    recordLabel('Detached <section>', 'native'),
    'Detached <section>',
  );
});

/** Three snapshots of a node process in which `LeakyThing` grows by `perRung` per rung. */
function growingLadder(perRung = 300, holder = 'kept') {
  const dir = tmp();
  const key = JSON.stringify(holder);
  const script = `
    const v8 = require('v8');
    class LeakyThing { constructor(i) { this.i = i; } }
    globalThis[${key}] = [];
    for (let i = 0; i < 300; i++) globalThis[${key}].push(new LeakyThing(i));
    for (let rung = 0; rung < 3; rung++) {
      for (let i = 0; i < ${perRung}; i++) globalThis[${key}].push(new LeakyThing(i));
      v8.writeHeapSnapshot(process.argv[1] + '/rung_' + rung + '.heapsnapshot');
    }`;
  execFileSync(process.execPath, ['-e', script, dir]);
  return [0, 1, 2].map(i => path.join(dir, `rung_${i}.heapsnapshot`));
}

async function leakReport(paths) {
  let handler;
  registerLeakReport({tool: (...args) => (handler = args.at(-1))});
  const res = await handler({
    paths,
    cycles: [0, 10, 20],
    limit: 10,
    min_growth_count: 50,
    monotonic_only: true,
    include_artifacts: false,
    auto_baseline: false,
    compact: false,
  });
  return res.content.map(c => c.text).join('\n');
}

test('leak_report records one row per class with its verdict, and its answer is unchanged', async () => {
  const paths = growingLadder();
  const file = path.join(tmp(), 'records.jsonl');
  const plain = await withRecordFile(null, () => leakReport(paths));
  const recorded = await withRecordFile(file, () => leakReport(paths));
  assert.equal(
    recorded.replace(/\d+(\.\d+)?\s?(ms|s)\b/g, ''),
    plain.replace(/\d+(\.\d+)?\s?(ms|s)\b/g, ''),
  );

  const recs = readRecords(file);
  assert.equal(recs.length, 1);
  const {data, kind, tool} = recs[0];
  assert.equal(tool, 'memlab_leak_report');
  assert.equal(kind, 'leak_report');
  assert.equal(data.rungs, 3);
  assert.equal(data.cycles, 20);
  assert.equal(data.min_growth_count, 50);
  const row = data.rows.find(r => r.class === 'LeakyThing');
  assert.ok(row, JSON.stringify(data.rows.map(r => r.class)));
  assert.equal(row.net_count, 600);
  assert.equal(row.per_cycle, 30);
  // No settle rung was read, so the linear row is unsettled, not a candidate.
  assert.equal(row.verdict, 'unsettled');
  assert.equal(row.settled, null);
  assert.equal(data.leak_candidates, 0);
  // The path from a GC root to one of the newest LeakyThings, through the
  // global `kept` array, with no snapshot path in it.
  assert.ok(Array.isArray(row.retainer_path), JSON.stringify(row));
  assert.equal(row.retainer_path.at(-1).name, 'LeakyThing');
  assert.equal(row.retainer_path.at(-1).edge, undefined);
  assert.ok(
    row.retainer_path.some(hop => hop.edge === 'kept'),
    JSON.stringify(row.retainer_path),
  );
  assert.ok(!JSON.stringify(data).includes('.heapsnapshot'));
  // The per-rung counts and the owner vote over the newest instances.
  assert.deepEqual(
    row.counts,
    [0, 300, 600].map(n => n + row.counts[0]),
  );
  assert.equal(row.cohort_owner.label, 'global:kept');
  assert.ok(row.cohort_owner.votes > 0);
  assert.ok(row.cohort_owner.votes <= row.cohort_owner.of);
  assert.ok('kind' in row.cohort_owner);
});

test('a leak report record row has no owner or counts field without the data', async () => {
  const {recordRowExtras} = await load('tools/leak-report.js');
  assert.deepEqual(recordRowExtras(null, []), {});
  assert.deepEqual(recordRowExtras(null, [1, 2]), {counts: [1, 2]});
  assert.deepEqual(
    recordRowExtras(
      {label: 'global:x', votes: 3, of: 4, kind: null, populationLabel: 'y'},
      [],
    ),
    {cohort_owner: {label: 'global:x', votes: 3, of: 4, kind: null}},
  );
  const {cohort_owner} = recordRowExtras(
    {
      label: 'global:thread_15551234567',
      votes: 3,
      of: 4,
      kind: null,
      populationLabel: null,
    },
    [],
  );
  assert.match(cohort_owner.label, /^global:\(key [0-9a-f]{12}\)$/);
});

test('recordOwnerLabel keeps code names and hashes keys, URLs and script files', () => {
  assert.equal(recordOwnerLabel('root'), 'root');
  assert.equal(recordOwnerLabel('dom'), 'dom');
  assert.equal(recordOwnerLabel('global:kept'), 'global:kept');
  assert.equal(recordOwnerLabel('global:store.byId'), 'global:store.byId');
  assert.equal(
    recordOwnerLabel('module:WAWebChatCollection.default'),
    'module:WAWebChatCollection.default',
  );
  assert.equal(recordOwnerLabel('module:cr:7383.post'), 'module:cr:7383.post');
  assert.equal(
    recordOwnerLabel('harness:clearInterval'),
    'harness:clearInterval',
  );
  assert.equal(
    recordOwnerLabel('script:script 42:10:5'),
    'script:script 42:10:5',
  );
  const secrets = [
    'intern',
    'corp-host',
    '15551234567',
    '987654321012345',
    'web.example.com',
    'chat-token',
    'a9f3c2e17b4d8e0f',
  ];
  for (const label of [
    'global:thread_15551234567',
    'global:__cache.15551234567@c.us',
    'global:https://web.example.com/x',
    'global:store.https://web.example.com/x',
    'module:Store.987654321012345',
    'module:https://web.example.com/app.js.default',
    'harness:thread_15551234567',
    'harness:module:Store.987654321012345',
    'script:chat-token.js:12:3',
    'script:a9f3c2e17b4d8e0f.js:1:1',
    'something else 15551234567',
    'module:intern.corp-host.net/bundle.js',
    'module:987654321012345.default',
    'global:web.example.com',
  ]) {
    const out = recordOwnerLabel(label);
    assert.equal(recordOwnerLabel(label), out);
    for (const secret of secrets) {
      assert.ok(!out.includes(secret), `${label} -> ${out}`);
    }
  }
  assert.equal(
    recordOwnerLabel('global:store.15551234567'),
    `global:store.${recordEdge('15551234567')}`,
  );
  // The rest of a dotted host or URL takes its head with it.
  assert.match(
    recordOwnerLabel('module:intern.corp-host.net/bundle.js'),
    /^module:\(key [0-9a-f]{12}\)$/,
  );
  assert.match(
    recordOwnerLabel('module:987654321012345.default'),
    /^module:\(key [0-9a-f]{12}\)$/,
  );
  assert.match(
    recordOwnerLabel('script:chat-token.js:12:3'),
    /^script:\(file [0-9a-f]{12}\):12:3$/,
  );
});

test('a leak report record hashes a cohort owner keyed by data', async () => {
  const paths = growingLadder(300, 'thread_15551234567');
  const file = path.join(tmp(), 'records.jsonl');
  await withRecordFile(file, () => leakReport(paths));
  const [{data}] = readRecords(file);
  const row = data.rows.find(r => r.class === 'LeakyThing');
  assert.ok(row?.cohort_owner, JSON.stringify(data.rows));
  assert.match(row.cohort_owner.label, /^global:\(key [0-9a-f]{12}\)$/);
  assert.ok(!JSON.stringify(data).includes('15551234567'));
});

test('recordEdge keeps indices and identifiers and hashes dictionary keys', () => {
  assert.equal(recordEdge(3), '3');
  for (const name of ['3', '424242424242']) {
    const key = recordEdge(name);
    assert.match(key, /^\(key [0-9a-f]{12}\)$/);
    assert.equal(recordEdge(name), key);
    assert.notEqual(key, name);
  }
  assert.equal(recordEdge('_listeners'), '_listeners');
  assert.equal(recordEdge('$$cache'), '$$cache');
  assert.equal(recordEdge('h264'), 'h264');
  assert.equal(recordEdge(65_535), '65535');
  for (const name of [
    65_536,
    123_456_789,
    15_551_234_567,
    'user_8812',
    'a9f3c2e17b4d8e0f1a2b3c4d5e6f7a8b',
  ]) {
    assert.match(recordEdge(name), /^\(key [0-9a-f]{12}\)$/, String(name));
  }
  const key = recordEdge('15551234567@c.us');
  assert.match(key, /^\(key [0-9a-f]{12}\)$/);
  assert.equal(recordEdge('15551234567@c.us'), key);
  assert.ok(!key.includes('15551234567'));
});

test('recordPath hashes string names, and keeps both ends of a long chain', () => {
  const hop = (name, type, edgeName) => ({
    node: {name, type},
    ...(edgeName != null ? {edgeName, edgeType: 'property'} : {}),
  });
  const short = recordPath([
    hop('(GC roots)', 'synthetic', 'next'),
    hop('secret text', 'string'),
  ]);
  assert.equal(short.elided, 0);
  assert.deepEqual(short.path[0], {
    name: '(GC roots)',
    type: 'synthetic',
    edge: 'next',
    edge_type: 'property',
  });
  assert.match(short.path[1].name, /^\(string [0-9a-f]{12}\)$/);

  const pageData = recordPath([
    hop('(GC roots)', 'synthetic', 1),
    hop(
      'Window / https://app.example.com/messages/t/15551234567',
      'object',
      're',
    ),
    hop('^chat_15551234567$', 'regexp'),
  ]);
  assert.ok(
    !JSON.stringify(pageData.path).includes('15551234567'),
    JSON.stringify(pageData.path),
  );

  const long = recordPath(
    Array.from({length: 30}, (_, i) =>
      hop(`Node${String(i)}`, 'object', i < 29 ? 'next' : undefined),
    ),
  );
  assert.equal(long.path.length, 16);
  assert.equal(long.elided, 14);
  assert.equal(long.path[0].name, 'Node0');
  assert.equal(long.path.at(-1).name, 'Node29');
});

test('retainer_trace records the traced path, and its answer is unchanged', async () => {
  const [, , last] = growingLadder(100);
  await callTool(registerLoadSnapshot, {file_path: last, quiet: true});
  let target = null;
  getSnapshot().nodes.forEach(node => {
    if (
      target == null &&
      node.name === 'LeakyThing' &&
      node.type === 'object' &&
      node.hasPathEdge
    ) {
      target = node.id;
    }
  });
  assert.ok(target != null);
  const file = path.join(tmp(), 'records.jsonl');
  resetEmittedNotes();
  resetSuggestionBudget();
  const plain = await withRecordFile(null, () =>
    callTool(registerRetainerTrace, {node_id: target}),
  );
  resetEmittedNotes();
  resetSuggestionBudget();
  const traced = await withRecordFile(file, () =>
    callTool(registerRetainerTrace, {node_id: target}),
  );
  // The once-per-session snapshot header has nothing to do with recording.
  const headless = t => t.replace(/^> Snapshot: .*\n\n/, '');
  assert.equal(headless(traced), headless(plain));
  const recs = readRecords(file);
  assert.equal(recs.length, 1);
  const {kind, tool, data} = recs[0];
  assert.equal(tool, 'memlab_retainer_trace');
  assert.equal(kind, 'retainer_trace');
  assert.equal(data.class, 'LeakyThing');
  assert.equal(data.type, 'object');
  assert.equal(data.path.at(-1).name, 'LeakyThing');
  assert.ok(data.path.some(hop => hop.edge === 'kept'));
  assert.equal(typeof data.production_path, 'boolean');
});

test('retainer_trace hashes digit-string keys and preserves numeric array indices', async () => {
  const dir = tmp();
  execFileSync(process.execPath, [
    '-e',
    `const v8 = require('v8');
     class NumericKeyThing {}
     class IntegerKeyThing {}
     class ArrayIndexThing {}
     globalThis.numericKeys = {'424242424242': new NumericKeyThing()};
     globalThis.integerKeys = {'123456789': new IntegerKeyThing()};
     globalThis.arrayIndices = [];
     globalThis.arrayIndices[3] = new ArrayIndexThing();
     v8.writeHeapSnapshot(process.argv[1]);`,
    path.join(dir, 'numeric-edges.heapsnapshot'),
  ]);
  await callTool(registerLoadSnapshot, {
    file_path: path.join(dir, 'numeric-edges.heapsnapshot'),
    quiet: true,
  });
  for (const [name, expected, edgeType] of [
    ['NumericKeyThing', recordEdge('424242424242'), 'property'],
    ['IntegerKeyThing', recordEdge(123456789), 'element'],
    ['ArrayIndexThing', '3', 'element'],
  ]) {
    let target = null;
    getSnapshot().nodes.forEach(node => {
      if (node.name === name && node.type === 'object' && node.hasPathEdge) {
        target = node.id;
      }
    });
    assert.ok(target != null, name);
    const file = path.join(tmp(), 'records.jsonl');
    await withRecordFile(file, () =>
      callTool(registerRetainerTrace, {
        node_id: target,
        raw: true,
        exclude_dev: false,
      }),
    );
    const [{data}] = readRecords(file);
    assert.equal(data.path.at(-1).name, name);
    assert.equal(data.path.at(-2).edge, expected);
    assert.equal(data.path.at(-2).edge_type, edgeType);
    assert.ok(!JSON.stringify(data).includes('424242424242'));
    assert.ok(!JSON.stringify(data).includes('123456789'));
  }
});

async function verifyFix(before, after) {
  let handler;
  registerVerifyFix({tool: (...args) => (handler = args.at(-1))});
  const res = await handler({
    metric_kind: 'class_count',
    locator: 'LeakyThing',
    before_paths: before,
    after_paths: after,
    cycles: 10,
    expected_reduction: 0.9,
    chain_edge: 'next',
    max_file_size_mb: 4096,
  });
  return res.content.map(c => c.text).join('\n');
}

test('verify_fix records its verdict and rates, and its answer is unchanged', async () => {
  const before = growingLadder(300);
  const after = growingLadder(0);
  const file = path.join(tmp(), 'records.jsonl');
  const plain = await withRecordFile(null, () => verifyFix(before, after));
  const recorded = await withRecordFile(file, () => verifyFix(before, after));
  assert.equal(recorded, plain);
  const recs = readRecords(file);
  assert.equal(recs.length, 1);
  const {data, kind, tool} = recs[0];
  assert.equal(tool, 'memlab_verify_fix');
  assert.equal(kind, 'verify_fix');
  assert.equal(data.verdict, 'FIX_CONFIRMED', plain);
  assert.match(plain, /FIX CONFIRMED/);
  assert.equal(data.metric_kind, 'class_count');
  assert.equal(data.locator, 'LeakyThing');
  assert.equal(data.before_rate, 30);
  assert.equal(data.after_rate, 0);
  assert.equal(data.reduction, 1);
  assert.equal(data.second_pair, false);
});

test('verify_fix records INCONCLUSIVE when the before arm does not grow', async () => {
  const flat = growingLadder(0);
  const file = path.join(tmp(), 'records.jsonl');
  await withRecordFile(file, () => verifyFix(flat, flat));
  const [rec] = readRecords(file);
  assert.equal(rec.data.verdict, 'INCONCLUSIVE');
  assert.equal(rec.data.reason, 'before_not_growing');
});

async function findingIndex(args) {
  let handler;
  registerFindingIndex({tool: (...a) => (handler = a.at(-1))});
  const res = await handler({growing_classes: [], ...args});
  return res.content.map(c => c.text).join('\n');
}

test('finding_index check records NEW and KNOWN verdicts with fingerprints; record and import write none', async () => {
  const before = process.env.MEMLAB_FINDINGS_INDEX;
  process.env.MEMLAB_FINDINGS_INDEX = path.join(tmp(), 'findings.json');
  try {
    const file = path.join(tmp(), 'records.jsonl');
    const pathA = 'Window -> cache (property) -> LeakyThing';
    await withRecordFile(file, () =>
      findingIndex({
        action: 'record',
        retainer_path: pathA,
        growing_classes: ['LeakyThing'],
        round: 'r1',
        status: 'known',
      }),
    );
    assert.equal(readRecords(file).length, 0);
    const known = await withRecordFile(file, () =>
      findingIndex({
        action: 'check',
        retainer_path: pathA,
        growing_classes: ['LeakyThing'],
      }),
    );
    const fresh = await withRecordFile(file, () =>
      findingIndex({
        action: 'check',
        retainer_path: 'Window -> other (property) -> Thing',
        growing_classes: ['Thing'],
      }),
    );
    const recs = readRecords(file);
    assert.equal(recs.length, 2);
    assert.ok(
      recs.every(
        r => r.tool === 'memlab_finding_index' && r.kind === 'finding_check',
      ),
    );
    const [k, n] = recs.map(r => r.data.matches[0]);
    assert.equal(k.verdict, 'KNOWN');
    assert.deepEqual(k.classes, ['LeakyThing']);
    assert.ok(known.includes(k.fingerprint));
    assert.equal(n.verdict, 'NEW');
    assert.ok(fresh.includes(n.fingerprint));
    assert.notEqual(k.fingerprint, n.fingerprint);
  } finally {
    if (before == null) {
      delete process.env.MEMLAB_FINDINGS_INDEX;
    } else {
      process.env.MEMLAB_FINDINGS_INDEX = before;
    }
  }
});

/** One node snapshot holding 400 copies of one long string and a big array. */
function stringsSnapshot() {
  const file = path.join(tmp(), 'strings.heapsnapshot');
  const script = `
    const v8 = require('v8');
    class BigHolder { constructor() { this.items = new Array(50000).fill(0).map((_, i) => ({i})); } }
    globalThis.holder = new BigHolder();
    globalThis.copies = [];
    for (let i = 0; i < 400; i++) globalThis.copies.push(['private-value-', 'x'.repeat(80), String(i % 1)].join(''));
    v8.writeHeapSnapshot(process.argv[1]);`;
  execFileSync(process.execPath, ['-e', script, file]);
  return file;
}

test('duplicated_strings and largest_objects record optimization items without string contents', async () => {
  const snap = stringsSnapshot();
  await callTool(registerLoadSnapshot, {file_path: snap, quiet: true});
  const file = path.join(tmp(), 'records.jsonl');
  // Notes and suggestions are rationed per session; reset so both calls see
  // the same session.
  resetEmittedNotes();
  resetSuggestionBudget();
  const plainDup = await withRecordFile(null, () =>
    callTool(registerDuplicatedStrings, {limit: 5}),
  );
  resetEmittedNotes();
  resetSuggestionBudget();
  const dup = await withRecordFile(file, () =>
    callTool(registerDuplicatedStrings, {limit: 5}),
  );
  const big = await withRecordFile(file, () =>
    callTool(registerLargestObjects, {limit: 5}),
  );
  // The second call is served from the first one's string scan and skips the
  // once-per-session snapshot header; neither has to do with recording.
  const uncached = t =>
    t
      .replace(', which was itself already cached', '')
      .replace(/^> Snapshot: .*\n\n/, '');
  assert.equal(uncached(dup), uncached(plainDup));
  const recs = readRecords(file);
  assert.equal(recs.length, 2);
  const [d, l] = recs;
  assert.equal(d.tool, 'memlab_duplicated_strings');
  assert.equal(d.kind, 'optimization');
  assert.equal(d.data.source, 'duplicated_strings');
  assert.ok(d.data.items.length > 0);
  assert.ok(
    d.data.items.some(i => i.count >= 400),
    JSON.stringify(d.data.items),
  );
  assert.ok(d.data.total_bytes > 0);
  assert.ok(!JSON.stringify(d.data).includes('private-value'));
  assert.match(dup, /private-value/);
  assert.equal(l.tool, 'memlab_largest_objects');
  assert.equal(l.data.source, 'largest_objects');
  assert.ok(l.data.items.length > 0 && l.data.items.length <= 5);
  assert.ok(
    l.data.items.every(i => typeof i.bytes === 'number' && i.bytes > 0),
  );
  assert.equal(l.data.total_bytes, null);
  assert.match(big, /retained size/);
});
