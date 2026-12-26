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
 * The battery runs an A/B round's per-arm ladder steps arm by arm
 * (tools/analysis-battery.ts `perArmPlan`, `armMajor`), so the rungs one arm's
 * first step parsed are reused by its other steps: measured here by counting
 * the rung parses of the same steps on an OFF → ON → OFF round of real heap
 * snapshots, in that order and tool by tool.
 *
 *   npm run build-pkg && node scripts/check-battery-rung-reuse.mjs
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
import v8 from 'v8';
import {z} from 'zod';

// Room for one arm's rungs, not for the round's.
process.env.MEMLAB_RETAIN_RUNGS = '3';
process.env.MEMLAB_SESSION_RUNGS = '0';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {abSegments, perArmPlan} = await load('tools/analysis-battery.js');
const {loadRunManifest} = await load('run-manifest.js');
const {runWithRungRetention} = await load('snapshot-borrow.js');
const {installAnalysisGuardrail} = await load('guardrail.js');
const {registerReactUpdateQueues} = await load('tools/react-update-queues.js');
const {registerDetachedDom} = await load('tools/detached-dom.js');
const {registerEventRegistry} = await load('tools/event-registry.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'battery-rung-reuse-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

class RungReuseFixture {}
const held = [];
const snapshots = Array.from({length: 9}, (_, i) => {
  for (let k = 0; k < 20 * (i % 3); k++) held.push(new RungReuseFixture());
  globalThis.__rungReuseFixture = held;
  return v8.writeHeapSnapshot(path.join(tmp, `src_${i}.heapsnapshot`));
});
delete globalThis.__rungReuseFixture;

/** A fresh copy of the ABA round: no rung of it parsed or cached yet. */
function abaRound(name) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, 'snapshots'), {recursive: true});
  const rungs = snapshots.map((src, index) => {
    const file = path.join(dir, 'snapshots', `rung_0${index}.heapsnapshot`);
    fs.copyFileSync(src, file);
    return {index, path: file, cycles: 10 * index};
  });
  const arm = (value, first) => ({
    prop: 'fix_gate',
    value,
    rungs: [first, first + 1, first + 2],
  });
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs,
      totals: {cycles: 80},
      ladder_splits_after_rung: [2, 5],
      ab: {off: arm(false, 0), on: arm(true, 3), off2: arm(false, 6)},
    }),
  );
  return dir;
}

const registered = new Map();
const server = {
  server: {setRequestHandler: () => undefined},
  tool: (...a) => {
    registered.set(a[0], {shape: a[2], handler: a[a.length - 1]});
    return {};
  },
};
installAnalysisGuardrail(server);
registerReactUpdateQueues(server);
registerDetachedDom(server);
registerEventRegistry(server);

// Battery ladder steps that walk every rung of the arm in the graph (the
// leak report reads the rungs' sidecars instead), in the battery's order.
const LADDER_TOOLS = [
  'memlab_react_update_queues',
  'memlab_detached_dom',
  'memlab_event_registry',
];

/** The per-arm ladder steps of the battery's plan for `dir`. */
function ladderSteps(dir) {
  const ab = abSegments(dir, loadRunManifest(dir));
  return perArmPlan(
    LADDER_TOOLS.map(tool => ({tool, args: {run_dir: dir}})),
    ab,
    dir,
    null,
  ).filter(st => LADDER_TOOLS.includes(st.tool));
}

/** Rung parses of `steps`, run in order in one retention scope. */
async function parsesOf(steps) {
  const {stats} = await runWithRungRetention(async () => {
    for (const st of steps) {
      const {shape, handler} = registered.get(st.tool);
      const res = await handler(z.object(shape).parse(st.args), {});
      assert.ok(!res.isError, JSON.stringify(res.content).slice(0, 400));
    }
  });
  return stats.parses;
}

test('the per-arm ladder steps run arm by arm, the digest still tool by tool', () => {
  const steps = ladderSteps(abaRound('order'));
  assert.deepEqual(
    steps.map(st => st.stem),
    ['off', 'on', 'off2'].flatMap(arm => LADDER_TOOLS.map(t => `${t}.${arm}`)),
  );
  assert.deepEqual(
    [...steps].sort((a, b) => a.digestOrder - b.digestOrder).map(st => st.stem),
    LADDER_TOOLS.flatMap(t => ['off', 'on', 'off2'].map(arm => `${t}.${arm}`)),
  );
});

test('arm by arm, each rung is parsed once; tool by tool, once per tool', async () => {
  const armMajor = await parsesOf(ladderSteps(abaRound('arm-major')));
  const toolMajor = await parsesOf(
    ladderSteps(abaRound('tool-major')).sort(
      (a, b) => a.digestOrder - b.digestOrder,
    ),
  );
  console.log(`rung parses: arm by arm ${armMajor}, tool by tool ${toolMajor}`);
  // 9 rungs, each parsed once.
  assert.equal(armMajor, 9);
  // Each tool walks each arm again after the other arms evicted it.
  assert.equal(toolMajor, 27);
});
