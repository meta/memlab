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
 * `memlab_verdict_table` matches a known family on a row's owner path as well
 * as on its key, so a capped buffer whose entries are minified classes (named
 * nothing a family can key on) is ruled out by the buffer that holds them.
 *
 *   npm run build-pkg && node scripts/check-verdict-family-owner.mjs
 *
 * Runs against the BUILT dist/. The rungs are real heap snapshots of this
 * process.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {computeVerdictTable} = await load('tools/verdict-table.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verdict-family-owner-'));

// `Qz` stands for a minified class; only its holder is named.
class Qz {}
globalThis.__fixtureErrorLog = {cappedHistoryFixture: []};
const rungs = [0, 1, 2, 3].map(i => {
  for (let k = 0; k < 40; k++) {
    globalThis.__fixtureErrorLog.cappedHistoryFixture.push(new Qz());
  }
  return v8.writeHeapSnapshot(
    path.join(dir, `rung_0${i}_c${i * 10}.heapsnapshot`),
  );
});
const settle = v8.writeHeapSnapshot(
  path.join(dir, 'rung_99_settle.heapsnapshot'),
);
delete globalThis.__fixtureErrorLog;

const families = path.join(dir, 'families.test.json');
fs.writeFileSync(
  families,
  JSON.stringify({
    families: [
      {
        id: 'capped-history',
        label: 'capped error history',
        keys: ['\\bcappedHistoryFixture\\b'],
        kind: 'bounded_window',
        verdict: 'bounded (the buffer keeps the last 50 entries)',
      },
    ],
  }),
);

test('a row is ruled out by a family keyed on its owner path', async () => {
  const t = await computeVerdictTable({
    paths: [...rungs, settle],
    families,
    top: 20,
  });
  const row = t.rows.find(r => r.kind === 'class' && r.key === 'Qz');
  assert.ok(row, t.rows.map(r => `${r.kind}:${r.key}`).join(', '));
  assert.match(row.owner, /cappedHistoryFixture/);
  assert.equal(row.family?.id, 'capped-history');
  assert.equal(row.candidate, false);
  assert.equal(row.gate.pass, false);
  // Without the families file the same row is a candidate.
  const bare = await computeVerdictTable({paths: [...rungs, settle], top: 20});
  const plain = bare.rows.find(r => r.kind === 'class' && r.key === 'Qz');
  assert.equal(plain.family, null);
  assert.equal(plain.candidate, true);
  fs.rmSync(dir, {recursive: true, force: true});
});
