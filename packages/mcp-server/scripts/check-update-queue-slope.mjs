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
 * `memlab_react_update_queues` over a ladder: an update whose precomputed
 * eager state is the current state is a no-op even when its action is an
 * updater function, and components are ranked by least-squares slope, so a
 * one-rung spike does not outrank steady growth.
 *
 *   npm run build-pkg && node scripts/check-update-queue-slope.mjs
 *
 * Runs against the BUILT dist/, on heap snapshots of this process.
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

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools/react-update-queues.js'))) {
  console.error('check-update-queue-slope: dist/ is missing; build first.');
  process.exit(1);
}
const {registerReactUpdateQueues} = await import(
  pathToFileURL(path.join(dist, 'tools/react-update-queues.js')).href
);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-queue-slope-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

const keep = s => s;

/**
 * A queue with `n` pending records, its dispatch held as `holder[setter]`.
 * Each record's action is an updater; its eager state is `eager`.
 */
function queueOf(setter, n, state, eager) {
  const dispatch = function dispatchAction() {};
  let head = null;
  for (let i = 0; i < n; i++) {
    head = {
      action: keep,
      lane: 'DefaultLane',
      hasEagerState: true,
      eagerState: eager,
      next: head,
    };
  }
  return {
    holder: {[setter]: dispatch},
    queue: {pending: head, lanes: 0, dispatch, lastRenderedState: state},
  };
}

const steadyState = {steady: true};
const files = [0, 1, 2, 3].map(i => {
  globalThis.__queueSlopeFixture = [
    // 30 more per rung: an updater returning the state it was given.
    queueOf('setSteady', i * 30, steadyState, steadyState),
    // Nothing, then 95 at the last rung: the larger endpoint delta.
    queueOf('setSpike', i === 3 ? 95 : 0, {spike: 1}, {spike: 2}),
  ];
  return v8.writeHeapSnapshot(path.join(dir, `rung_0${i}.heapsnapshot`));
});
delete globalThis.__queueSlopeFixture;
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    rungs: files.map((p, i) => ({index: i, path: p, cycles: i * 10})),
  }),
);

test('steady growth outranks a last-rung spike, and an eager no-op is named', async () => {
  let schema;
  let handler;
  registerReactUpdateQueues({
    tool: (_name, _description, shape, cb) => {
      schema = z.object(shape);
      handler = cb;
    },
  });
  const result = await handler(schema.parse({run_dir: dir}), {});
  const text = result.content.map(c => c.text ?? '').join('\n');
  assert.match(text, /LSQ slope\/cycle \(r²\)/, text);
  const rows = text
    .split('\n')
    .filter(l => /^\| \(no fiber\) set(Steady|Spike)/.test(l));
  assert.equal(rows.length, 2, text);
  assert.match(rows[0], /setSteady/, 'ranked first by slope');
  assert.match(rows[0], /\| +3\.0\d\d \(1\.00\) \|/);
  assert.match(rows[1], /setSpike/);
  assert.match(rows[1], /\| +2\.8\d\d \(0\.60\) \|/);
  // The eager state is the rendered state: a no-op although the action is
  // an updater function, not the state itself.
  assert.match(rows[0], /\*\*no-op\*\*/);
  assert.match(rows[1], /changes value/);
  assert.match(
    text,
    /### No-op `setState` sites that grow linearly \(1\)\n\n- `setSteady\(/,
  );
});
