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
 * Unit tests for the leak report's idle control lookup
 * (tools/leak-report.ts `findIdleSibling`): only a sibling round that has
 * finished (its `round.done`, not FAILED) is the floor.
 *
 *   npm run build-pkg && node scripts/check-idle-sibling.mjs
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
const built = path.join(here, '..', 'dist', 'tools', 'leak-report.js');
if (!fs.existsSync(built)) {
  console.error('check-idle-sibling: dist/ is missing; build first.');
  process.exit(1);
}
const {findIdleSibling} = await import(pathToFileURL(built).href);

const sweep = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-sibling-'));
after(() => fs.rmSync(sweep, {recursive: true, force: true}));

function round(name, done) {
  const dir = path.join(sweep, name);
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'run.json'), '{}');
  if (done != null) {
    fs.writeFileSync(path.join(dir, 'round.done'), JSON.stringify(done));
  }
  return dir;
}

test('an idle round still running is not the floor; once done it is', () => {
  const r2 = round('r2-editor', {status: 'DONE'});
  const idle = round('r3-editor-idle', null);
  assert.equal(findIdleSibling(r2), null);
  fs.writeFileSync(
    path.join(idle, 'round.done'),
    JSON.stringify({rc: 0, status: 'DONE'}),
  );
  assert.equal(findIdleSibling(r2), idle);
});

test('a failed idle round is not the floor', () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-sibling-failed-'));
  try {
    fs.mkdirSync(path.join(other, 'r1'));
    const idle = path.join(other, 'r1-idle');
    fs.mkdirSync(idle);
    fs.writeFileSync(path.join(idle, 'run.json'), '{}');
    fs.writeFileSync(
      path.join(idle, 'round.done'),
      JSON.stringify({rc: 1, status: 'FAILED'}),
    );
    assert.equal(findIdleSibling(path.join(other, 'r1')), null);
  } finally {
    fs.rmSync(other, {recursive: true, force: true});
  }
});

test('a finished idle round next to one still running is ambiguous', () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-sibling-two-'));
  try {
    fs.mkdirSync(path.join(other, 'r2-editor'));
    for (const [name, done] of [
      ['r1-editor-idle', true],
      ['r3-editor-idle', false],
    ]) {
      const idle = path.join(other, name);
      fs.mkdirSync(idle);
      fs.writeFileSync(path.join(idle, 'run.json'), '{}');
      if (done) {
        fs.writeFileSync(
          path.join(idle, 'round.done'),
          JSON.stringify({rc: 0, status: 'DONE'}),
        );
      }
    }
    assert.equal(findIdleSibling(path.join(other, 'r2-editor')), null);
  } finally {
    fs.rmSync(other, {recursive: true, force: true});
  }
});
