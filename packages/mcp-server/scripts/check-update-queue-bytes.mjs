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
 * `memlab_react_update_queues` prints each component's pending bytes (self
 * size of its pending update records, and per record) and the owning
 * fiber's compact retainer path, in single-snapshot and ladder mode.
 *
 *   npm run build-pkg && node scripts/check-update-queue-bytes.mjs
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
  console.error('check-update-queue-bytes: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerReactUpdateQueues, clipFiberPath} = await load(
  'tools/react-update-queues.js',
);
const {withSnapshotAt} = await load('snapshot-borrow.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-queue-bytes-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

function basicStateReducer(s, a) {
  return typeof a === 'function' ? a(s) : a;
}
function dispatchSetState() {}
function UqBytesFixtureRow() {}

/** A mounted fiber (a plain object) whose one useState holds `n` updates. */
function fiberWith(n) {
  const state = {open: false};
  const fiber = {
    tag: 0,
    elementType: UqBytesFixtureRow,
    type: UqBytesFixtureRow,
    stateNode: null,
    return: null,
    child: null,
    memoizedProps: {},
    pendingProps: {},
    memoizedState: null,
  };
  let first = null;
  let last = null;
  for (let i = 0; i < n; i++) {
    const rec = {
      lane: 'DefaultLane',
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
    dispatch: null,
    lastRenderedReducer: basicStateReducer,
    lastRenderedState: state,
  };
  queue.dispatch = dispatchSetState.bind(null, fiber, queue);
  fiber.memoizedState = {
    memoizedState: state,
    baseState: state,
    baseQueue: null,
    queue,
    next: null,
  };
  return fiber;
}

const files = [0, 1, 2].map(i => {
  globalThis.__uqBytesFixture = {mounted: [fiberWith(i * 10)]};
  return v8.writeHeapSnapshot(path.join(dir, `rung_0${i}.heapsnapshot`));
});
delete globalThis.__uqBytesFixture;
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    rungs: files.map((p, i) => ({index: i, path: p, cycles: i * 10})),
  }),
);

function tool() {
  let schema;
  let handler;
  registerReactUpdateQueues({
    tool: (_name, _description, shape, cb) => {
      schema = z.object(shape);
      handler = cb;
    },
  });
  return async args => {
    const r = await handler(schema.parse(args), {});
    return r.content.map(c => c.text ?? '').join('\n');
  };
}

const BYTES_CELL = /\| +([\d.]+) (B|KB) \((\d+) B\/record\) +\|/;

/** The cell's total is its per-record cost times `records`, to its rounding. */
function assertBytesCell(row, records) {
  const m = row.match(BYTES_CELL);
  assert.ok(m, row);
  const perRecord = Number(m[3]);
  assert.ok(perRecord > 0, row);
  const total = Number(m[1]) * (m[2] === 'KB' ? 1024 : 1);
  assert.ok(Math.abs(total - perRecord * records) <= 0.05 * total, row);
}

test('single snapshot: pending bytes per component and the fiber retainer path', async () => {
  const call = tool();
  const text = await withSnapshotAt(files[2], () => call({}));
  const row = text.split('\n').find(l => l.startsWith('| UqBytesFixtureRow'));
  assert.ok(row, text);
  assert.match(text, /\| +Pending bytes \|/);
  assertBytesCell(row, 20);
  assert.match(
    text,
    /### Owning fiber retainer path \(longest queue per component\)\n\n- \*\*UqBytesFixtureRow\*\* fiber @(\d+): `root → [^`]*__uqBytesFixture[^`]*@\1`/,
    text,
  );
});

test('ladder: last-rung pending bytes and the growing fiber retainer path', async () => {
  const call = tool();
  const text = await call({run_dir: dir});
  assert.match(text, /\| +Pending bytes \(last rung\) \|/, text);
  const row = text.split('\n').find(l => l.startsWith('| UqBytesFixtureRow'));
  assert.ok(row, text);
  assertBytesCell(row, 20);
  assert.match(
    text,
    /### Owning fiber retainer path \(longest queue, last rung\)\n\n- \*\*UqBytesFixtureRow\*\* fiber @(\d+): `root → [^`]*__uqBytesFixture[^`]*@\1`/,
    text,
  );
});

test('a long fiber path keeps its holder and fiber end', () => {
  const hops = Array.from({length: 40}, (_, i) => `Owner${i}.child`);
  const line = `root → ${hops.join(' → ')} → Holder.queue → FiberNode @42`;
  const clipped = clipFiberPath(line);
  assert.ok(clipped.length <= 240, String(clipped.length));
  assert.ok(clipped.startsWith('root → … → '), clipped);
  assert.ok(clipped.endsWith(' → Holder.queue → FiberNode @42'), clipped);
  assert.equal(clipFiberPath('root → a → b @1'), 'root → a → b @1');
});
