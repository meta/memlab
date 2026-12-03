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
 * Unit tests for `memlab_round_audit` printing the app preset's gating
 * caveats (dead, absent, inert or unserved props) once per sweep
 * (tools/round-audit.ts, caveat-id.ts `isPresetGatingCaveat` /
 * `splitRepeatedCaveats`): the first round of a sweep prints them in full,
 * later rounds name them by id in one line, and a round caveat still prints.
 *
 *   npm run build-pkg && node scripts/check-gating-caveats-once.mjs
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
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'round-audit.js'))) {
  console.error('check-gating-caveats-once: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerRoundAudit} = await load('tools/round-audit.js');
const {isPresetGatingCaveat, caveatId} = await load('caveat-id.js');

let handler;
registerRoundAudit({
  tool: (_n, _d, _s, cb) => {
    handler = cb;
  },
});
const textOf = r => r.content.map(c => c.text ?? '').join('\n');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gating-caveats-'));
process.env.MEMLAB_STATE_DIR = path.join(root, 'state');

const dead = p =>
  `DEAD PROP: ${p} is defined in the gating registry but no served code reads it, so setting it changes nothing. Drop it from the preset, and do not credit it for any mitigation.`;
const gating = [dead('web_prop_a'), dead('web_prop_b'), dead('web_prop_c')];

function round(name, caveats, sweep = 'sweep') {
  const dir = path.join(root, sweep, name);
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      run_id: name,
      rungs: [0, 1, 2, 3, 4].map(i => ({
        index: i,
        path: `/nonexistent/rung_${i}.heapsnapshot`,
      })),
      steps: {open: {attempted: 10, landed: 10, rate: 1}},
      gating_summary: {declared: 1, verified: 1, absent: 0},
      totals: {cycles: 50, ok: 50},
      caveats,
    }),
  );
  return dir;
}

test('isPresetGatingCaveat', () => {
  assert.ok(isPresetGatingCaveat(gating[0]));
  assert.ok(
    isPresetGatingCaveat(
      '3 gating prop(s) found dead or absent on this build by r12 were not set: a, b, c (`dead_props.py show --app x`)',
    ),
  );
  assert.ok(
    isPresetGatingCaveat(
      "3 ABProp(s) absent from this build's registry (a, b, c): setting them changes nothing",
    ),
  );
  assert.ok(
    isPresetGatingCaveat(
      '3 gating prop(s) read back correctly but do NOT appear in the served JavaScript',
    ),
  );
  assert.ok(
    !isPresetGatingCaveat('open-x: smoke landed only on the warm retry'),
  );
});

test('first round prints them in full; later rounds once, by id', async () => {
  const r1 = round('r1', [...gating, 'round one caveat']);
  const r2 = round('r2', [...gating, 'round two caveat']);
  const t1 = textOf(await handler({run_dir: r1}));
  for (const c of gating) assert.ok(t1.includes(c), t1);
  assert.doesNotMatch(t1, /shown once per sweep/);

  const t2 = textOf(await handler({run_dir: r2}));
  assert.doesNotMatch(t2, /DEAD PROP: web_prop/, t2);
  assert.match(
    t2,
    new RegExp(
      `_3 of the recorded caveats are the app preset's gating caveats .*shown once per sweep, first in \`r1\`: ${gating.map(c => `#${caveatId(c)}`).join(', ')}`,
    ),
  );
  assert.match(t2, /round two caveat/);
  // Re-auditing the first round shows them again.
  assert.ok(textOf(await handler({run_dir: r1})).includes(gating[0]));
});

test('each repeated id is attributed to the round it was first shown in', async () => {
  const r1 = round('r1', [gating[0]], 'sweep-c');
  const r4 = round('r4', [gating[0], gating[1]], 'sweep-c');
  const r6 = round('r6', [gating[0], gating[1]], 'sweep-c');
  await handler({run_dir: r1});
  await handler({run_dir: r4});
  const t6 = textOf(await handler({run_dir: r6}));
  assert.ok(
    t6.includes(
      `first in \`r1\`: #${caveatId(gating[0])}; \`r4\`: #${caveatId(gating[1])}`,
    ),
    t6,
  );
});

test('a standing gating caveat shown first is printed in full', async () => {
  const r1 = round('r1', [...gating], 'sweep-b');
  const r2 = round('r2', [...gating], 'sweep-b');
  // r2 first: its gating caveats are standing (unchanged since r1).
  const t2 = textOf(await handler({run_dir: r2}));
  for (const c of gating) assert.ok(t2.includes(c), t2);
  const t1 = textOf(await handler({run_dir: r1}));
  assert.match(t1, /shown once per sweep, first in `r2`/, t1);
});
