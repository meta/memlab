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
 * `memlab_eval`'s `helpers.fibersOf(componentName)` finds fibers by shape,
 * so it finds them when they are plain `Object` (a development build), and
 * `helpers.hookQueueChain(fiber, hookIndex)` returns one hook's pending
 * chain length and the self bytes of its records.
 *
 *   npm run build-pkg && node scripts/check-eval-react-helpers.mjs
 *
 * Runs against the BUILT dist/, on a heap snapshot of this process.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'eval.js'))) {
  console.error('check-eval-react-helpers: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {runEval} = await load('tools/eval.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-react-helpers-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

function basicStateReducer(s, a) {
  return typeof a === 'function' ? a(s) : a;
}
function ReactHelperFixtureRow() {}
function ReactHelperFixtureOther() {}

/** A fiber as a plain object: hook 0 is an effect, hook 1 holds `n` updates. */
function fiberOf(type, n) {
  const state = {open: false};
  let first = null;
  let last = null;
  for (let i = 0; i < n; i++) {
    const rec = {
      lane: 2,
      action: state,
      hasEagerState: true,
      eagerState: state,
      next: null,
    };
    if (first == null) first = rec;
    else last.next = rec;
    last = rec;
  }
  if (last != null) last.next = first;
  const queue = {
    pending: last,
    lanes: 0,
    dispatch: function dispatchSetState() {},
    lastRenderedReducer: basicStateReducer,
    lastRenderedState: state,
  };
  const stateHook = {
    memoizedState: state,
    baseState: state,
    baseQueue: null,
    queue,
    next: null,
  };
  const effectHook = {
    memoizedState: {tag: 1},
    baseState: null,
    baseQueue: null,
    queue: null,
    next: stateHook,
  };
  return {
    tag: 0,
    elementType: type,
    type,
    stateNode: null,
    return: null,
    child: null,
    memoizedProps: {},
    pendingProps: {},
    memoizedState: effectHook,
  };
}
globalThis.__reactHelperFixture = [
  fiberOf(ReactHelperFixtureRow, 7),
  fiberOf(ReactHelperFixtureRow, 3),
  fiberOf(ReactHelperFixtureOther, 0),
];
const file = v8.writeHeapSnapshot(path.join(dir, 'fibers.heapsnapshot'));
delete globalThis.__reactHelperFixture;

async function evalOn(code) {
  let value;
  const r = await withSnapshotAt(file, () =>
    runEval({
      code,
      onResult: x => {
        value = x;
      },
    }),
  );
  return {
    value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)),
    text: r.content.map(c => c.text).join('\n'),
    isError: r.isError === true,
  };
}

test('fibersOf finds plain-Object fibers by shape', async () => {
  const {value, text, isError} = await evalOn(
    "const ids = helpers.fibersOf('ReactHelperFixtureRow'); " +
      'result = {n: ids.length, names: ids.map(id => helpers.node(id).name), ' +
      "byClass: helpers.byClass('FiberNode').length, other: helpers.fibersOf('ReactHelperFixtureOther').length, " +
      "none: helpers.fibersOf('NoSuchComponent').length, capped: helpers.fibersOf('ReactHelperFixtureRow', {limit: 1}).length};",
  );
  assert.equal(isError, false, text);
  assert.deepEqual(value, {
    n: 2,
    names: ['Object', 'Object'],
    byClass: 0,
    other: 1,
    none: 0,
    capped: 1,
  });
});

test('hookQueueChain gives the pending chain length and its bytes', async () => {
  const {value, text, isError} = await evalOn(
    "const rows = helpers.fibersOf('ReactHelperFixtureRow').map(f => helpers.hookQueueChain(f, 1)); " +
      'const effect = helpers.hookQueueChain(helpers.fibersOf("ReactHelperFixtureRow")[0], 0); ' +
      'const recBytes = helpers.node(helpers.edgeTarget(helpers.edgeTarget(rows[0].queue, "pending"), "next")).self_size; ' +
      'result = {rows: rows.map(r => ({length: r.length, terminated: r.terminated, kind: r.kind, ordinal: r.statefulOrdinal, perRecord: r.bytes / r.length})), recBytes, ' +
      'effect: {length: effect.length, queue: effect.queue, kind: effect.kind}, missing: helpers.hookQueueChain(rows[0].fiber, 9), capped: helpers.hookQueueChain(rows[0].fiber, 1, {maxChain: 4})};',
  );
  assert.equal(isError, false, text);
  const lengths = value.rows.map(r => r.length).sort((a, b) => a - b);
  assert.deepEqual(lengths, [3, 7]);
  for (const r of value.rows) {
    assert.equal(r.terminated, 'cycle');
    assert.equal(r.kind, 'state');
    assert.equal(r.ordinal, 1);
    assert.equal(r.perRecord, value.recBytes);
  }
  assert.ok(value.recBytes > 0);
  assert.deepEqual(value.effect, {length: 0, queue: null, kind: 'other'});
  assert.equal(value.missing, null);
  assert.equal(value.capped.terminated, 'cap');
  assert.equal(value.capped.length, 4);
});
