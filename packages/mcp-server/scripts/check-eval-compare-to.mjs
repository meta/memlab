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
 * `memlab_eval({compare_to})` (tools/eval.ts): the code sees the active
 * snapshot as `a` and the other as `b`, and `h.match(nodeOfA)` finds the
 * corresponding node of `b` by the `memlab_match_object` scoring, or null
 * when no candidate stands out.
 *
 *   npm run build-pkg && node scripts/check-eval-compare-to.mjs
 *
 * Runs against the BUILT dist/, on real heap snapshots of this process.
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
  console.error(
    'check-eval-compare-to: dist/tools/eval.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const hs = await load('heap-state.js');
const {registerEval} = await load('tools/eval.js');
const {registerMatchObject} = await load('tools/match-object.js');
const heapAnalysis = (await import('@memlab/heap-analysis')).default;
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;
const {z} = await import('zod');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-compare-to-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class UniqueHolderFixture {
  constructor() {
    this.items = [];
    this.label = 'unique';
  }
}
class TwinFixture {
  constructor() {
    this.value = 1;
  }
}
const holder = new UniqueHolderFixture();
// Each twin is an `Object.t`: same class, shape and retainer.
globalThis.__compareFixture = {
  holder,
  twins: [{t: new TwinFixture()}, {t: new TwinFixture()}],
};
const fileA = v8.writeHeapSnapshot(path.join(dir, 'a.heapsnapshot'));
holder.items.push({n: 1}, {n: 2});
const fileB = v8.writeHeapSnapshot(path.join(dir, 'b.heapsnapshot'));
delete globalThis.__compareFixture;

function handlerOf(register) {
  let shape;
  let handler;
  register({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  return async args => {
    const res = await handler(z.object(shape).parse(args), {});
    return {
      text: res.content.map(c => c.text).join('\n'),
      isError: res.isError === true,
    };
  };
}
const evalTool = handlerOf(registerEval);

async function makeResident(file) {
  const snap = await heapAnalysis.getFullHeapFromFile(file);
  return hs.setSnapshot(
    snap,
    file,
    {
      fileName: path.basename(file),
      nodeCount: snap.nodes.length,
      edgeCount: snap.edges.length,
      totalSize: 0,
      env: 'node',
    },
    {replace: false},
  ).handle;
}

const handleA = await makeResident(fileA);
hs.setCurrentSnapshot(handleA);

/** The JSON value printed before the first blank line after the header. */
function printed(text) {
  const body = text.replace(/^> Snapshot:[^\n]*\n\n/, '');
  return JSON.parse(body.split('\n\n')[0]);
}

test('a and b are the two snapshots, and h.match finds the counterpart', async () => {
  const r = await evalTool({
    code:
      "const src = h.nodesByClass('UniqueHolderFixture')[0]; const m = h.match(src); " +
      "const items = n => n.references.find(e => e.name_or_index === 'items').toNode; " +
      'result = {same: a === snapshot, name: m.name, inB: b.getNodeById(m.id).name, ' +
      'itemsA: items(src).references.filter(e => e.type === "element").length, ' +
      'itemsB: items(m).references.filter(e => e.type === "element").length, ' +
      'retainedOwn: m.retainedSize > src.retainedSize};',
    compare_to: fileB,
  });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(
    printed(r.text),
    {
      same: true,
      name: 'UniqueHolderFixture',
      inB: 'UniqueHolderFixture',
      itemsA: 0,
      itemsB: 2,
      retainedOwn: true,
    },
    r.text,
  );
  assert.equal(hs.getCurrentHandle(), handleA, 'the active snapshot is kept');
});

test('several equally good candidates match nothing', async () => {
  const r = await evalTool({
    code: "result = h.match(h.nodesByClass('TwinFixture')[0]);",
    compare_to: fileB,
  });
  assert.equal(r.isError, false, r.text);
  assert.equal(printed(r.text), null, r.text);
});

test('a node of b handed to a helper is refused', async () => {
  const r = await evalTool({
    code: "const m = h.match(h.byClass('UniqueHolderFixture')[0]); result = h.retained(m);",
    compare_to: fileB,
  });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /belongs to `b`, and helpers read `a`/, r.text);
});

test('a node of b kept in ctx is refused by a later eval without compare_to', async () => {
  const kept = await evalTool({
    code: "ctx.fromB = h.match(h.byClass('UniqueHolderFixture')[0]); result = ctx.fromB != null;",
    compare_to: fileB,
  });
  assert.equal(kept.isError, false, kept.text);
  const later = await evalTool({code: 'result = h.retained(ctx.fromB);'});
  assert.equal(later.isError, true, later.text);
  assert.match(later.text, /belongs to another snapshot/, later.text);
  const size = await evalTool({code: 'result = ctx.fromB.retainedSize;'});
  assert.equal(size.isError, true, size.text);
  assert.match(size.text, /belongs to another snapshot/, size.text);
  await evalTool({code: 'delete ctx.fromB; result = 1;'});
});

test('retained sizes of a light-loaded b are refused, not read as 0', async () => {
  const snap = await heapAnalysis.getFullHeapFromFile(fileB);
  const light = hs.setSnapshot(
    snap,
    fileB,
    {
      fileName: 'b-light',
      nodeCount: snap.nodes.length,
      edgeCount: snap.edges.length,
      totalSize: 0,
      env: 'node',
      light: true,
    },
    {replace: false},
  ).handle;
  hs.setCurrentSnapshot(handleA);
  const r = await evalTool({
    code: "result = h.match(h.byClass('UniqueHolderFixture')[0]).retainedSize;",
    compare_to: light,
  });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /`b` was loaded LIGHT/, r.text);
  assert.equal(hs.getCurrentHandle(), handleA);
});

test('without compare_to, h.match says what it needs', async () => {
  const r = await evalTool({code: 'result = h.match(1);'});
  assert.equal(r.isError, true, r.text);
  assert.match(
    r.text,
    /helpers\.match needs a second snapshot: pass `compare_to`/,
  );
  const noB = await evalTool({code: 'result = typeof b;'});
  assert.equal(printed(noB.text), 'undefined', noB.text);
});

test('compare_to naming the active snapshot, or with async, is refused', async () => {
  const self = await evalTool({code: 'result = 1;', compare_to: handleA});
  assert.equal(self.isError, true, self.text);
  assert.match(self.text, /is the active snapshot itself/);
  const bg = await evalTool({
    code: 'result = 1;',
    compare_to: fileB,
    async: true,
  });
  assert.equal(bg.isError, true, bg.text);
  assert.match(bg.text, /drop `async`/);
});

test('memlab_match_object ranks with the same scoring', async () => {
  const handleB = await makeResident(fileB);
  hs.setCurrentSnapshot(handleA);
  const src = await evalTool({
    code: "result = h.nodesByClass('UniqueHolderFixture')[0].id;",
  });
  const r = await handlerOf(registerMatchObject)({
    node_id: printed(src.text),
    target_handle: handleB,
  });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /searched \*\*1\*\* same-class node\(s\)/, r.text);
  assert.match(r.text, /\| @\d+ +\| +1\.00 \| +100% \| yes +\|/, r.text);
});
