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
 * Unit tests for the per-snapshot memos tools share: `cachedDevReach` (dev
 * roots and production reachability, used by the leak report, the artifact
 * budget and the delta tools), `helpers.owner` in eval, and `ownerLabel`.
 * Each is computed once per parsed snapshot and starts empty for a re-parse.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/. The snapshot is a real heap snapshot of this
 * process.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'dev-artifacts.js'))) {
  console.error('check-snapshot-memos: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {cachedDevReach} = await load('tools/dev-artifacts.js');
const {computeHeapBudget} = await load('heap-budget.js');
const {ownerLabel} = await load('tools/async-census.js');
const {runEval} = await load('tools/eval.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const {clearAllSnapshots} = await load('heap-state.js');
const {
  buildSnapshotIndex,
  classMapOf,
  normalizeClassName,
  readSidecar,
  readSidecarAsync,
  sidecarPathFor,
  writeSidecar,
} = await load('snapshot-index.js');

const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

class MemoOwnerFixture {
  constructor() {
    this.items = new Map();
    for (let i = 0; i < 20; i++) this.items.set(i, {i});
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-memos-'));
globalThis.__memoOwnerFixture = new MemoOwnerFixture();
const file = v8.writeHeapSnapshot(path.join(dir, 'memo.heapsnapshot'));
delete globalThis.__memoOwnerFixture;

const fixtureNode = snap => {
  let found = null;
  snap.nodes.forEach(n => {
    if (found == null && n.type === 'object' && n.name === 'MemoOwnerFixture') {
      found = n;
    }
  });
  assert.ok(found, 'fixture node');
  return found;
};

test('dev reachability is computed once per snapshot and options', async () => {
  let first;
  await withSnapshotAt(file, snap => {
    first = cachedDevReach(snap);
    assert.equal(cachedDevReach(snap), first);
    assert.equal(cachedDevReach(snap, {harness: true}), first);
    assert.notEqual(cachedDevReach(snap, {harness: false}), first);
    const a = computeHeapBudget(snap);
    const b = computeHeapBudget(snap);
    assert.equal(a.total, b.total);
    assert.equal(a.app, b.app);
    assert.ok(a.total > 0);
  });
  // A second parse of the same file is a new snapshot object: no stale reuse.
  clearAllSnapshots();
  await withSnapshotAt(file, snap => {
    assert.notEqual(cachedDevReach(snap), first);
  });
});

test('helpers.owner is memoized and hands out copies', async () => {
  await withSnapshotAt(file, async snap => {
    const fixture = fixtureNode(snap);
    // The Map's dominator is the fixture instance, a named owner.
    const id = fixture.references.find(e => e.name_or_index === 'items').toNode
      .id;
    let value;
    const out = await runEval({
      code: `const a = helpers.owner(${id}); a.name = 'changed';
        const b = helpers.owner(${id});
        const c = helpers.owner(${id}, {maxHops: 1});
        result = {a: a.name, b: b.name, same: a.id === b.id, c: c && c.hops};`,
      onResult: v => {
        value = v;
      },
    });
    assert.ok(value, JSON.stringify(out).slice(0, 600));
    assert.equal(value.a, 'changed');
    assert.equal(value.b, 'MemoOwnerFixture');
    assert.equal(value.same, true);
    assert.ok(value.c == null || value.c <= 1);
  });
});

test('ownerLabel is memoized per snapshot', async () => {
  await withSnapshotAt(file, snap => {
    const node = fixtureNode(snap);
    const label = ownerLabel(snap, node);
    assert.match(label, /__memoOwnerFixture/);
    assert.equal(ownerLabel(snap, node), label);
  });
});

test('a parsed sidecar is reused until either file changes', async () => {
  await withSnapshotAt(file, snap => {
    const written = writeSidecar(
      file,
      buildSnapshotIndex(snap, file, normalizeClassName),
    );
    assert.equal(written, null);
  });
  const a = readSidecar(file);
  assert.ok(a);
  assert.equal(await readSidecarAsync(file), a);
  assert.equal(classMapOf(a), classMapOf(a));
  // A rewrite (as after a re-index) is read again, not served from memory.
  const side = sidecarPathFor(file);
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(side, later, later);
  const b = readSidecar(file);
  assert.ok(b);
  assert.notEqual(b, a);
  fs.writeFileSync(side, 'not a sidecar');
  assert.equal(readSidecar(file), null);
});
