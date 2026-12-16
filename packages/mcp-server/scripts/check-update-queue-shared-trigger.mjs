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
 * `memlab_react_update_queues` over a ladder groups the linearly growing
 * no-op rows whose per-cycle rates are equal as "probably one trigger", and
 * leaves a row at another rate out of the group.
 *
 *   npm run build-pkg && node scripts/check-update-queue-shared-trigger.mjs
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
  console.error(
    'check-update-queue-shared-trigger: dist/ is missing; build first.',
  );
  process.exit(1);
}
const {registerReactUpdateQueues, sharedTriggerGroups} = await import(
  pathToFileURL(path.join(dist, 'tools/react-update-queues.js')).href
);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-queue-shared-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

/** A queue with `n` no-op records, its dispatch held as `holder[setter]`. */
function queueOf(setter, n) {
  const state = {s: setter};
  const dispatch = function dispatchAction() {};
  let head = null;
  for (let i = 0; i < n; i++) {
    head = {
      action: state,
      lane: 'DefaultLane',
      hasEagerState: false,
      next: head,
    };
  }
  return {
    holder: {[setter]: dispatch},
    queue: {pending: head, lanes: 0, dispatch, lastRenderedState: state},
  };
}

const files = [0, 1, 2, 3].map(i => {
  globalThis.__sharedTriggerFixture = [
    queueOf('setTranslated', i * 20),
    queueOf('setScrolled', i * 20),
    queueOf('setOther', i * 30),
  ];
  return v8.writeHeapSnapshot(path.join(dir, `rung_0${i}.heapsnapshot`));
});
delete globalThis.__sharedTriggerFixture;
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    rungs: files.map((p, i) => ({index: i, path: p, cycles: i * 10})),
  }),
);

test('sharedTriggerGroups: equal positive rates, two or more rows', () => {
  assert.deepEqual(
    sharedTriggerGroups([
      {name: 'A', rate: '2.000'},
      {name: 'B', rate: '2.000'},
      {name: 'C', rate: '3.000'},
      {name: 'D', rate: '—'},
      {name: 'E', rate: '—'},
      {name: 'F', rate: '0.000'},
      {name: 'G', rate: '0.000'},
    ]),
    [{rate: '2.000', names: ['A', 'B']}],
  );
});

test('equal-rate no-op rows are grouped as one probable trigger', async () => {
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
  const section = text.split('### Probably one trigger (1 group(s))\n\n')[1];
  assert.ok(section, text);
  const line = section.split('\n')[0];
  assert.match(
    line,
    /^- \*\*2 components at exactly 2\.\d{3} records\/cycle, every update a no-op:\*\* /,
    text,
  );
  assert.match(line, /setTranslated/);
  assert.match(line, /setScrolled/);
  assert.doesNotMatch(line, /setOther/);
});
