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
 * Unit tests for the leak report's "growth that lands on a whole number per
 * unit of content" rows (tools/leak-report.ts `contentRatioExclusion`,
 * `integerRatios`): a class held by dev/automation roots, wholly or beyond
 * the ratio's tolerance, gives no row.
 *
 *   npm run build-pkg && node scripts/check-content-ratio.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'leak-report.js'))) {
  console.error('check-content-ratio: dist/ is missing; build first.');
  process.exit(1);
}
const {
  contentCountsEnd,
  contentRatioExclusion,
  contentRatioLines,
  integerRatios,
} = await import(
  pathToFileURL(path.join(dist, 'tools', 'leak-report.js')).href
);

const content = {messages: 100, chats: 7};

test('a class held mostly through dev roots, or through a dev module, gives no ratio', () => {
  // 1,000 net = 10 per message, but 91% of the class is Fast Refresh state.
  assert.deepEqual(integerRatios(1000, content), [{key: 'messages', per: 10}]);
  assert.equal(
    contentRatioExclusion(1000, {total: 1100, devOnly: 1000}, true),
    'dev',
  );
  assert.equal(
    contentRatioExclusion(500, {total: 600, devOnly: 0}, true, true),
    'dev',
  );
});

test('more dev-root-only instances than the 2% tolerance: left out, not subtracted', () => {
  // 890 net with 97 dev-only: 793 would be 13 per 61 chats, a ratio the
  // subtraction itself makes.
  assert.equal(
    contentRatioExclusion(890, {total: 9000, devOnly: 97}, true),
    'partly-dev',
  );
  assert.equal(
    contentRatioExclusion(1000, {total: 9000, devOnly: 20}, true),
    null,
  );
  assert.equal(
    contentRatioExclusion(1000, {total: 9000, devOnly: 21}, true),
    'partly-dev',
  );
});

test('no evidence or no dev roots found keeps the row', () => {
  assert.equal(contentRatioExclusion(500, undefined, true), null);
  assert.equal(
    contentRatioExclusion(500, {total: 500, devOnly: 0}, false),
    null,
  );
  assert.equal(
    contentRatioExclusion(500, {total: 500, devOnly: 0}, true),
    null,
  );
});

test('an exclusion is disclosed even when no ratio is left', () => {
  const note = '_Ratios leave out 1 growing class(es) held by dev/automation._';
  assert.deepEqual(contentRatioLines([], note), ['', note]);
  assert.deepEqual(contentRatioLines([], null), []);
  const withHits = contentRatioLines(
    ['- `A` grew by **2 per messages**.'],
    note,
  );
  assert.ok(withHits.includes(note));
  assert.match(withHits[1], /whole number per unit/);
});

test('no clean result is claimed for the classes left out', () => {
  assert.equal(contentCountsEnd(2, 1), '._');
  assert.match(contentCountsEnd(0, 0), /^; no growing class grew/);
  assert.match(contentCountsEnd(0, 3), /outside those left out below/);
});
