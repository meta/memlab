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
 * A run.json `served_revisions` entry's build is its `client_revision` (what
 * a CDN-served tier ran) when it has one, else its `rev` (the checkout's).
 * The arm-setup check, the finding index's `cover` and hypothesis_sweep read
 * it that way.
 *
 *   npm run build-pkg && node scripts/check-served-revision.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'run-manifest.js'))) {
  console.error('check-served-revision: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {servedRevisionOf} = await load('run-manifest.js');
const {readArmSetup} = await load('arm-setup.js');
const {coverFromRun} = await load('tools/finding-index.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'served-revision-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

test('client_revision is the build when present, else rev', () => {
  assert.equal(
    servedRevisionOf({
      rev: 'abc123',
      client_revision: 1012345678,
      push_phase: 'C3',
    }),
    '1012345678',
  );
  assert.equal(
    servedRevisionOf({rev: 'abc123', client_revision: ''}),
    'abc123',
  );
  assert.equal(servedRevisionOf({rev: 'abc123'}), 'abc123');
  assert.equal(servedRevisionOf({}), null);
  assert.equal(servedRevisionOf(null), null);
});

test('a CDN tier that moved mid-round is two builds, though the checkout did not', () => {
  const rungs = [0, 1, 2].map(i => ({
    index: i,
    path: path.join(dir, `rung_0${i}_c${i * 10}.heapsnapshot`),
    cycles: i * 10,
  }));
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      app: 'example-app',
      rungs,
      config: {combos: ['open']},
      served_revisions: [
        {
          at: 'bring-up',
          rev: 'abc123',
          client_revision: 1001,
          push_phase: 'C3',
        },
        {at: 'rung 2', rev: 'abc123', client_revision: 1002, push_phase: 'C3'},
      ],
    }),
  );
  const setup = readArmSetup(rungs.map(r => r.path));
  assert.ok(
    setup.issues.some(i =>
      /served checkout changed between its rungs \(1001 → 1002\)/.test(i),
    ),
    setup.issues.join('\n'),
  );
  assert.equal(coverFromRun(dir).served_revision, '1002');
});

test('an entry without a client_revision does not read as a build change', () => {
  const round = fs.mkdtempSync(path.join(dir, 'mixed-'));
  const rungs = [0, 1, 2].map(i => ({
    index: i,
    path: path.join(round, `rung_0${i}_c${i * 10}.heapsnapshot`),
    cycles: i * 10,
  }));
  fs.writeFileSync(
    path.join(round, 'run.json'),
    JSON.stringify({
      app: 'example-app',
      rungs,
      config: {combos: ['open']},
      served_revisions: [
        {at: 'bring-up', rev: 'abc123'},
        {at: 'rung 2', rev: 'abc123', client_revision: 1002, push_phase: 'C3'},
      ],
    }),
  );
  const setup = readArmSetup(rungs.map(r => r.path));
  assert.ok(
    !setup.issues.some(i => /served checkout changed/.test(i)),
    setup.issues.join('\n'),
  );
  // An entry with only a client revision does not mix into the revs either.
  const run = JSON.parse(fs.readFileSync(path.join(round, 'run.json'), 'utf8'));
  run.served_revisions = [
    {at: 'bring-up', rev: 'abc123'},
    {at: 'rung 2', client_revision: 1002},
  ];
  fs.writeFileSync(path.join(round, 'run.json'), JSON.stringify(run));
  const clientOnly = readArmSetup(rungs.map(r => r.path));
  assert.ok(
    !clientOnly.issues.some(i => /served checkout changed/.test(i)),
    clientOnly.issues.join('\n'),
  );
  // The tier moving between the entries that name it is still a change.
  run.served_revisions = [
    {at: 'bring-up', rev: 'abc123'},
    {at: 'rung 1', rev: 'abc123', client_revision: 1002},
    {at: 'rung 2', rev: 'abc123', client_revision: 1003},
  ];
  fs.writeFileSync(path.join(round, 'run.json'), JSON.stringify(run));
  const moved = readArmSetup(rungs.map(r => r.path));
  assert.ok(
    moved.issues.some(i =>
      /served checkout changed between its rungs \(1002 → 1003\)/.test(i),
    ),
    moved.issues.join('\n'),
  );
});
