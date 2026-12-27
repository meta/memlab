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
 * Unit tests for `answer_head` / `answer_head_id` on `tool_call` records: one
 * id per refusal or warning, whatever values it names, and no answer text.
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
if (!fs.existsSync(path.join(dist, 'session-record.js'))) {
  console.error(
    'check-answer-head: dist/session-record.js is missing; build first.',
  );
  process.exit(1);
}
const {answerHeadFields, resetRecordFilesForTests, withToolCallRecord} =
  await import(pathToFileURL(path.join(dist, 'session-record.js')).href);

const answer = (text, isError = false) => ({
  content: [{type: 'text', text}],
  ...(isError ? {isError: true} : {}),
});

test('an answer that opens with a warning gets an id; a plain one gets none', () => {
  const fields = answerHeadFields(
    answer('\n⚠ `segment` is required: run.json splits after rung 3.\nmore'),
    false,
  );
  assert.equal(fields.answer_head, 'warning');
  assert.match(fields.answer_head_id, /^[0-9a-f]{12}$/);
  assert.deepEqual(
    answerHeadFields(answer('3 rungs, 2 growing classes'), false),
    {},
  );
  assert.deepEqual(answerHeadFields({}, false), {});
  assert.deepEqual(answerHeadFields(null, false), {});
});

test('one refusal keeps one id whatever values it names', () => {
  const a = answerHeadFields(
    answer(
      '⚠ "rung_03.heapsnapshot" in /tmp/r12/snapshots has 1,234 MB; cap 1200',
    ),
    false,
  );
  const b = answerHeadFields(
    answer(
      "⚠ 'rung_07.heapsnapshot' in ~/runs/r9/snapshots has 88 MB; cap 900",
    ),
    false,
  );
  assert.equal(a.answer_head_id, b.answer_head_id);
  const other = answerHeadFields(answer('⚠ `segment` is required'), false);
  assert.notEqual(a.answer_head_id, other.answer_head_id);
});

test('an error answer is an error head, whatever its first line', () => {
  const fields = answerHeadFields(
    answer('Unknown parameter `rundir`.', true),
    true,
  );
  assert.equal(fields.answer_head, 'error');
  assert.match(fields.answer_head_id, /^[0-9a-f]{12}$/);
});

test('the tool_call record carries the head and no answer text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-head-'));
  const file = path.join(dir, 'records.jsonl');
  const saved = process.env.MEMLAB_RECORD_FILE;
  try {
    process.env.MEMLAB_RECORD_FILE = file;
    resetRecordFilesForTests();
    await withToolCallRecord('memlab_test', {}, async () =>
      answer('⚠ needs `segment`: the ladder splits after rung 4'),
    );
    await withToolCallRecord('memlab_test', {}, async () => answer('fine'));
    const [warned, plain] = fs
      .readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.equal(warned.data.answer_head, 'warning');
    assert.ok(!JSON.stringify(warned).includes('ladder splits'));
    assert.equal(plain.data.answer_head, undefined);
  } finally {
    if (saved == null) delete process.env.MEMLAB_RECORD_FILE;
    else process.env.MEMLAB_RECORD_FILE = saved;
    resetRecordFilesForTests();
  }
});
