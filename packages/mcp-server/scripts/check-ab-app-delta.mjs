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
 * An A/B round's app_delta names every arm whose artifact budget has one,
 * the OFF-again arm of an OFF → ON → OFF round included, even when it is the
 * only arm that has one (tools/analysis-battery.ts `abAppDeltaLine`,
 * tools/round-digest.ts `roundAppDelta`).
 *
 *   npm run build-pkg && node scripts/check-ab-app-delta.mjs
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
const load = rel =>
  import(pathToFileURL(path.join(here, '..', 'dist', rel)).href);
const {abAppDeltaLine} = await load('tools/analysis-battery.js');
const {roundAppDelta} = await load('tools/round-digest.js');

test('the battery headline names each arm, n/a for one with none', () => {
  assert.equal(
    abAppDeltaLine('**app_delta: +4 MB.**', '**app_delta: +40 MB.**'),
    '**app_delta: OFF +4 MB; ON +40 MB**',
  );
  assert.equal(
    abAppDeltaLine(null, null, '**app_delta: +3 MB.**'),
    '**app_delta: OFF n/a; ON n/a; OFF again +3 MB**',
  );
  assert.equal(
    abAppDeltaLine('**app_delta: +4 MB.**', null, null),
    '**app_delta: OFF +4 MB; ON n/a; OFF again n/a**',
  );
  assert.equal(abAppDeltaLine(null, null, null), null);
  assert.equal(abAppDeltaLine(null, null), null);
});

test('the round digest reads the OFF-again budget when it is the only one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-ab-app-delta-'));
  const analysis = path.join(dir, 'analysis');
  fs.mkdirSync(analysis);
  fs.writeFileSync(
    path.join(analysis, 'memlab_artifact_budget.txt'),
    '**app_delta: +9 MB**\n',
  );
  assert.equal(roundAppDelta(dir), '+9 MB');
  fs.writeFileSync(
    path.join(analysis, 'memlab_artifact_budget.off2.txt'),
    '**app_delta: +3 MB**\n',
  );
  assert.equal(roundAppDelta(dir), 'off n/a, on n/a, off again +3 MB');
  fs.writeFileSync(
    path.join(analysis, 'memlab_artifact_budget.on.txt'),
    '**app_delta: +40 MB**\n',
  );
  assert.equal(roundAppDelta(dir), 'off n/a, on +40 MB, off again +3 MB');
});
