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
 * The round digest on a split or A/B round: the in-page rung metrics are
 * fitted per ladder segment (a fit across a reload mixed two pages: a page
 * time origin read +9535/cycle), and an A/B battery's per-arm leak reports
 * give the dev-only share line instead of "finished without a leak report".
 *
 *   npm run build-pkg && node scripts/check-digest-split-ab.mjs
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
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {rungMetricsSection} = await load('rung-metrics.js');
const {devShareLineOfRound} = await load('dev-modules.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-split-ab-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

function round(name, splits) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  const origin = [100, 100, 100, 9000, 9000, 9000];
  const cycles = [0, 10, 20, 20, 30, 40];
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs: origin.map((v, index) => ({
        index,
        cycles: cycles[index],
        metrics: {page_time_origin: v},
      })),
      ladder_splits_after_rung: splits,
    }),
  );
  return dir;
}

test('rung metrics are fitted per ladder segment', () => {
  const text = rungMetricsSection(round('split', [2])).join('\n');
  assert.match(text, /seg 1 \+0\.000 \(r² [\d.]+\); seg 2 \+0\.000/, text);
  assert.match(text, /splits into 2 segments/);
  const whole = rungMetricsSection(round('whole', [])).join('\n');
  assert.doesNotMatch(whole, /seg 1|splits into/);
  assert.match(whole, /\| \+\d+\.\d{3} \(r²/);
});

test('an A/B battery gives each arm its dev-only share line', () => {
  const dir = round('ab', [2]);
  fs.mkdirSync(path.join(dir, 'analysis'));
  assert.equal(devShareLineOfRound(dir), null);
  for (const [arm, pct] of [
    ['off', 28],
    ['on', 19],
  ]) {
    fs.writeFileSync(
      path.join(dir, 'analysis', `memlab_leak_report.${arm}.txt`),
      `# Leak report\n\n**Dev-only share of growth: 1 MB (${pct}%)** of growth.\n`,
    );
  }
  const line = devShareLineOfRound(dir);
  assert.match(line, /^OFF arm: \*\*Dev-only share of growth: 1 MB \(28%\)/);
  assert.match(line, /ON arm: \*\*Dev-only share of growth: 1 MB \(19%\)/);
  fs.writeFileSync(
    path.join(dir, 'analysis', 'memlab_leak_report.txt'),
    '**Dev-only share of growth: 2 MB (5%)** whole.\n',
  );
  assert.match(devShareLineOfRound(dir), /^\*\*Dev-only share of growth: 2 MB/);
});
