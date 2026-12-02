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
 * Unit tests for `memlab_finding_note` and the scrubber its prose goes
 * through before it is recorded.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import {test} from 'node:test';
import os from 'os';
import path from 'path';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'finding-note.js'))) {
  console.error(
    'check-finding-note: dist/tools/finding-note.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {scrubNote} = await load('note-scrub.js');
const {registerFindingNote} = await load('tools/finding-note.js');
const {resetRecordFilesForTests} = await load('session-record.js');
const {runWithReadScope} = await load('read-scope.js');
const {z} = await import('zod');

const vectors = JSON.parse(
  fs.readFileSync(path.join(here, '..', 'src', 'note-scrub-vectors.json'), {
    encoding: 'utf8',
  }),
);

async function callNote(input) {
  let reg;
  registerFindingNote({tool: (...args) => (reg = args)});
  const res = await reg.at(-1)(z.object(reg[2]).parse(input));
  return {
    text: res.content.map(c => c.text).join('\n'),
    isError: res.isError === true,
  };
}

const tmp = () =>
  fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'finding-note-')));

// No uploader: only MEMLAB_RECORD_FILE turns recording on in these tests.
process.env.PATH = (process.env.PATH ?? '')
  .split(path.delimiter)
  .filter(dir => dir === '' || !fs.existsSync(path.join(dir, 'meta')))
  .join(path.delimiter);
delete process.env.MEMLAB_RECORD_UPLOAD_CMD;
delete process.env.MEMLAB_RECORD_FILE;
process.env.MEMLAB_RECORDS_DIR = tmp();

async function withRecordFile(file, fn) {
  process.env.MEMLAB_RECORD_FILE = file;
  resetRecordFilesForTests();
  try {
    return await fn();
  } finally {
    delete process.env.MEMLAB_RECORD_FILE;
    resetRecordFilesForTests();
  }
}

const readRecords = file =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l))
    : [];

function round(name) {
  const dir = path.join(tmp(), name);
  fs.mkdirSync(path.join(dir, 'snapshots'), {recursive: true});
  return dir;
}

test('the scrubber agrees with every shared vector', () => {
  assert.ok(vectors.cases.length > 0);
  for (const c of vectors.cases) {
    assert.equal(scrubNote(c.in).text, c.out, c.name);
  }
});

test('the scrubber counts what it hashed and cuts long text', () => {
  const quoted = scrubNote('a "b c" and someone@example.com');
  assert.equal(quoted.scrubbed, 2);
  assert.equal(quoted.truncated, false);
  const long = scrubNote('word '.repeat(100), 40);
  assert.equal(long.truncated, true);
  assert.ok(long.text.length <= 40);
  assert.ok(long.text.endsWith('…'));
});

test('a URL is hashed whole, not again by the rules after it', () => {
  const out = scrubNote(
    'see https://example.com/u/100012345678/x?token=0123456789abcdef0123',
  );
  assert.equal(out.scrubbed, 1);
  assert.match(out.text, /^see \(url [0-9a-f]{12}\)$/);
});

test('a note without any prose, or with a bad fix reference, is refused', async () => {
  const dir = round('r1');
  const cases = [
    [{run_dir: dir, fingerprint: 'A:object'}, /Nothing to record/],
    [{run_dir: dir, fingerprint: 'A:object', explanation: '  '}, /Nothing/],
    [
      {run_dir: path.join(dir, 'nope'), fingerprint: 'A', explanation: 'x'},
      /not a directory/,
    ],
    [
      {run_dir: dir, fingerprint: 'A', explanation: 'x', fix_diff: 'D1 D2'},
      /diff number/,
    ],
    [
      {
        run_dir: dir,
        fingerprint: 'A',
        explanation: 'x',
        fix_diff: 'user_88123',
      },
      /diff number/,
    ],
    [
      {run_dir: dir, fingerprint: 'A', fix_rationale: 'because'},
      /give the fix as `fix_diff`/,
    ],
  ];
  const file = path.join(tmp(), 'records.jsonl');
  await withRecordFile(file, async () => {
    for (const [input, message] of cases) {
      const res = await callNote(input);
      assert.equal(res.isError, true, JSON.stringify(input));
      assert.match(res.text, message);
    }
  });
  assert.deepEqual(readRecords(file), []);
});

test('with recording off nothing is written and the reply says so', async () => {
  const res = await callNote({
    run_dir: round('r2'),
    fingerprint: 'A:object',
    explanation: 'held by _listeners',
  });
  assert.equal(res.isError, false);
  assert.match(res.text, /Recording is off/);
});

test('a note is recorded scrubbed, against the round of its run_dir', async () => {
  const dir = round('r44');
  const file = path.join(tmp(), 'records.jsonl');
  const res = await withRecordFile(file, () =>
    runWithReadScope(() =>
      callNote({
        run_dir: dir,
        fingerprint: 'ChatListItem:object',
        explanation: 'Held by _listeners while "secret draft" stays open.',
        root_cause: 'The listener added in mount is never removed.',
        fix_diff: 'D135004827',
        fix_rationale: 'It removes the listener on unmount.',
      }),
    ),
  );
  assert.equal(res.isError, false);
  assert.match(res.text, /Recorded the note on `ChatListItem:object`/);
  assert.match(res.text, /1 quoted value/);
  const recs = readRecords(file);
  assert.equal(recs.length, 1);
  const [rec] = recs;
  assert.equal(rec.tool, 'memlab_finding_note');
  assert.equal(rec.kind, 'finding_note');
  assert.equal(rec.round.label, 'r44');
  assert.deepEqual(Object.keys(rec.data).sort(), [
    'explanation',
    'fingerprint',
    'fix_diff',
    'fix_rationale',
    'root_cause',
    'scrubbed',
  ]);
  assert.equal(rec.data.fingerprint, 'ChatListItem:object');
  assert.match(
    rec.data.explanation,
    /^Held by _listeners while \(string [0-9a-f]{12}\) stays open\.$/,
  );
  assert.doesNotMatch(JSON.stringify(rec), /secret draft/);
  assert.equal(rec.data.fix_diff, 'D135004827');
  assert.equal(rec.data.scrubbed, 1);
});
