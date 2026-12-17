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
 * `memlab_react_update_queues` over a ladder calls flat breadth with rising
 * records "the leak shape" only when the records climb: a few percent up end
 * to end and off a line (105 → 110, r² 0.5) is a level, not a leak.
 *
 *   npm run build-pkg && node scripts/check-update-queue-verdict.mjs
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
const {registerReactUpdateQueues} = await import(
  pathToFileURL(path.join(dist, 'tools/react-update-queues.js')).href
);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'update-queue-verdict-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

const keep = s => s;

/** One queue with `n` pending records, its dispatch held as `setLevel`. */
function queueOf(n) {
  const dispatch = function dispatchAction() {};
  let head = null;
  for (let i = 0; i < n; i++) {
    head = {
      action: keep,
      lane: 'DefaultLane',
      hasEagerState: false,
      eagerState: null,
      next: head,
    };
  }
  return {
    holder: {setLevel: dispatch},
    queue: {pending: head, lanes: 0, dispatch, lastRenderedState: {level: 1}},
  };
}

function ladder(name, counts, cycles) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  const files = counts.map((n, i) => {
    globalThis.__queueVerdictFixture = queueOf(n);
    return v8.writeHeapSnapshot(path.join(dir, `rung_0${i}.heapsnapshot`));
  });
  delete globalThis.__queueVerdictFixture;
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs: files.map((p, i) => ({index: i, path: p, cycles: cycles[i]})),
    }),
  );
  return dir;
}

let handler;
let schema;
registerReactUpdateQueues({
  tool: (_name, _description, shape, cb) => {
    schema = z.object(shape);
    handler = cb;
  },
});
const verdictOf = async dir => {
  const res = await handler(schema.parse({run_dir: dir}), {});
  const text = res.content.map(c => c.text ?? '').join('\n');
  return text.split('\n').find(l => l.startsWith('**Verdict')) ?? text;
};

test('a level that wanders a few percent is not the leak shape', async () => {
  const dir = ladder('level', [105, 110, 104, 110], [0, 60, 120, 200]);
  const verdict = await verdictOf(dir);
  assert.match(verdict, /records only wandered 10[56] → 11[01] /, verdict);
  assert.match(verdict, /not the leak shape/);
  assert.doesNotMatch(verdict, /what to file/);
});

test('records climbing in one queue are still the leak shape', async () => {
  const dir = ladder('climb', [100, 130, 160, 190], [0, 10, 20, 30]);
  assert.match(await verdictOf(dir), /This is the leak shape/);
});
