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
 * The battery digest lifts no heading with nothing under it: a table header
 * lifted without any of its rows, or a heading with no line under it, is
 * dropped, and a tool left with nothing gets no `### <stem>` section
 * (tools/analysis-battery.ts `digestFor`, `withoutEmptyHeadings`).
 *
 *   npm run build-pkg && node scripts/check-battery-digest-empty.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const {digestFor, withoutEmptyHeadings} = await import(
  pathToFileURL(path.join(here, '..', 'dist', 'tools', 'analysis-battery.js'))
    .href
);

test('a table header lifted without its rows is dropped', () => {
  // The rows start with a backtick, which the pattern does not lift.
  const text = [
    '## React update queues',
    '',
    '| Component | Queues | Records |',
    '|---|---:|---:|',
    '| `Composer` | 3 | 120 |',
  ].join('\n');
  assert.deepEqual(digestFor('memlab_react_update_queues', text), []);
});

test('a table with rows keeps its header', () => {
  const text = [
    '**Breadth vs length:** records rose.',
    '',
    '| Component | Queues | Records |',
    '|---|---:|---:|',
    '| Composer | 3 | 120 |',
  ].join('\n');
  assert.deepEqual(digestFor('memlab_react_update_queues', text), [
    '**Breadth vs length:** records rose.',
    '| Component | Queues | Records |',
    '| Composer | 3 | 120 |',
  ]);
});

test('a lifted header with no rows is dropped when the next table follows it', () => {
  // Table A's rows start with a backtick and are not lifted, so its header
  // lands right above table B's header in the lifted lines.
  const text = [
    '| Component | Queues | Records |',
    '|---|---:|---:|',
    '| `Composer` | 3 | 120 |',
    '',
    '| Hook | Queues |',
    '|---|---:|',
    '| useState | 2 |',
  ].join('\n');
  assert.deepEqual(digestFor('memlab_react_update_queues', text), [
    '| Hook | Queues |',
    '| useState | 2 |',
  ]);
  assert.deepEqual(
    withoutEmptyHeadings(['| a |', '| b |', '| b1 |'], new Set([0, 1])),
    ['| b |', '| b1 |'],
  );
});

test('a header whose rows were all cut by digest_rows leaves the count', () => {
  const text = [
    '| Component | Queues |',
    '|---|---:|',
    '| A | 1 |',
    '| B | 2 |',
  ].join('\n');
  // The header counts against the budget too: with 1 row, the header is
  // lifted and both data rows are cut.
  assert.deepEqual(digestFor('memlab_react_update_queues', text, 1), [
    '_… 2 more row(s) in `memlab_react_update_queues.txt` (`digest_rows`)._',
  ]);
});

test('a heading with nothing under it is dropped, with its empty parents', () => {
  assert.deepEqual(
    withoutEmptyHeadings(
      ['## A', '### a1', '### a2', 'text', '## B', '### b1', '## C'],
      new Set(),
    ),
    ['## A', '### a2', 'text'],
  );
  assert.deepEqual(
    withoutEmptyHeadings(['## T', '| h |', '|---|'], new Set([1])),
    [],
  );
});
