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
 * `helpers.walk(nodeOrId, path)` and `helpers.edgeTarget(id, name,
 * {strict: true})` (tools/eval.ts): a path walk never throws on a missing hop
 * and says where it stopped and what was there; strict `edgeTarget` throws
 * with the edges the node has; the one-pass predicate `walk` still works.
 *
 *   npm run build-pkg && node scripts/check-eval-walk-path.mjs
 *
 * Runs against the BUILT dist/, on a real heap snapshot of this process.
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
    'check-eval-walk-path: dist/tools/eval.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {helperHelp, isWalkRoute, runEval, walkHops} =
  await load('tools/eval.js');
const {evalErrorHint} = await load('eval-hints.js');
const {accessMechanisms} = await load('tools/ladder-probe.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-walk-path-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class WalkPathTimerFixture {
  constructor() {
    this.context = {
      s: {table: new Map([['a', 1]])},
      list: [{cb: {}}, {cb: {}}],
    };
  }
}
globalThis.__walkPathFixture = new WalkPathTimerFixture();
const file = v8.writeHeapSnapshot(path.join(dir, 'walk.heapsnapshot'));
delete globalThis.__walkPathFixture;

/** Run `code` on the snapshot; the result as plain data, or the error text. */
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
  const text = r.content.map(c => c.text).join('\n');
  return {
    value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)),
    text,
  };
}

const start = "const id = helpers.byClass('WalkPathTimerFixture')[0];";

test('walkHops / isWalkRoute: dotted text, [n] and arrays', () => {
  assert.deepEqual(
    walkHops('context.list[1].cb').map(h => h.text),
    ['context', 'list', '[1]', 'cb'],
  );
  assert.deepEqual(
    walkHops(['context', 'list', 0, 'cb']).map(h => [h.text, h.element]),
    [
      ['context', false],
      ['list', false],
      ['[0]', true],
      ['cb', false],
    ],
  );
  assert.equal(isWalkRoute('a.b'), true);
  assert.equal(isWalkRoute(['a', 0]), true);
  assert.equal(isWalkRoute({collect: true}), false);
  assert.equal(isWalkRoute([{name: 'x'}]), false);
  assert.equal(isWalkRoute(undefined), false);
});

test('a full path reaches the node', async () => {
  const {value, text} = await evalOn(
    `${start} const w = helpers.walk(id, 'context.s.table'); result = {found: w.found, name: w.node.name, same: w.id === w.at, stoppedAt: w.stoppedAt, viaArray: helpers.walk(id, ['context', 'list', 1, 'cb']).found, element: helpers.walk(id, 'context.list[0].cb').stoppedAt};`,
  );
  assert.deepEqual(
    value,
    {
      found: true,
      name: 'Map',
      same: true,
      stoppedAt: 'context.s.table',
      viaArray: true,
      element: 'context.list[0].cb',
    },
    text,
  );
});

test('a missing hop returns where it stopped and the edges there, without throwing', async () => {
  const {value, text} = await evalOn(
    `${start} const w = helpers.walk(id, 'context.s.nope.deeper'); result = {found: w.found, id: w.id, stoppedAt: w.stoppedAt, missing: w.missingEdge, hasTable: w.available.includes('table'), atIsNode: typeof w.at === 'number', noStart: helpers.walk(-5, 'a').stoppedAt, outOfRange: helpers.walk(id, 'context.list[9]').available.some(n => n.startsWith('[0..'))};`,
  );
  assert.deepEqual(
    value,
    {
      found: false,
      id: null,
      stoppedAt: 'context.s',
      missing: 'nope',
      hasTable: true,
      atIsNode: true,
      noStart: '(start)',
      outOfRange: true,
    },
    text,
  );
});

test('edgeTarget {strict: true} throws with the available edges; without it, null', async () => {
  const lax = await evalOn(`${start} result = helpers.edgeTarget(id, 'nope');`);
  assert.equal(lax.value, null, lax.text);
  const strict = await evalOn(
    `${start} const ctx = helpers.edgeTarget(id, 'context', {strict: true}); result = helpers.edgeTarget(ctx, 'nope', {strict: true});`,
  );
  assert.match(
    strict.text,
    /helpers\.edgeTarget: @\d+ \(Object\) has no edge "nope"\. Its edges: .*\bs\b.*\blist\b/,
    strict.text,
  );
});

test('the one-pass predicate walk is unchanged', async () => {
  const {value, text} = await evalOn(
    "result = helpers.walk({fixtures: n => n.type === 'object' && n.name === 'WalkPathTimerFixture'});",
  );
  assert.deepEqual(value, {fixtures: 1}, text);
  const bad = await evalOn('result = helpers.walk(123);');
  assert.match(bad.text, /helpers\.walk\(id, path\) needs the path/);
});

test('the null TypeError hint points at walk and strict edgeTarget', () => {
  const hint = evalErrorHint(
    "TypeError: Cannot read properties of null (reading 'references')",
  );
  assert.match(hint, /helpers\.walk\(id, "a\.b\.c"\)/);
  assert.match(hint, /\{strict: true\}/);
});

test('help lists both forms', () => {
  assert.match(
    helperHelp('walk'),
    /walk\(nodeOrId, "clearInterval\.context\.s\.table"\)/,
  );
  assert.match(helperHelp('edgeTarget'), /strict: true/);
});

test('strict edgeTarget returns an edge to a synthetic root instead of null', async () => {
  const {value, text} = await evalOn(
    "const lax = helpers.edgeTarget(1, '1'); const strict = helpers.edgeTarget(1, '1', {strict: true}); result = {lax, strictId: strict?.id ?? null, walked: helpers.walk(1, '1').id};",
  );
  assert.deepEqual(value, {lax: null, strictId: 3, walked: 3}, text);
});

test('only a path walk is an edge-name lookup; a predicate walk is a raw walk', () => {
  const kinds = code => [...accessMechanisms(code)].sort();
  assert.deepEqual(kinds("helpers.walk(id, 'a.b.c')"), ['edge-name']);
  assert.deepEqual(kinds("helpers.walk(helpers.byClass('X')[0], ['a', 0])"), [
    'class',
    'edge-name',
  ]);
  assert.deepEqual(kinds('helpers.walk({x: n => n.self_size > 9})'), [
    'raw-walk',
  ]);
  assert.deepEqual(kinds('helpers.walk(preds, {collect: true})'), ['raw-walk']);
  assert.deepEqual(kinds('helpers.walk(makePreds(), {collect: true})'), [
    'raw-walk',
  ]);
  assert.deepEqual(kinds("helpers.walk({names: ['a', 'b']})"), ['raw-walk']);
  // A nested call in the first argument does not flip a path walk.
  assert.deepEqual(
    kinds("helpers.walk(nodes.find((n) => n.id === 5), 'a.b')"),
    ['edge-name'],
  );
  assert.deepEqual(kinds("helpers.walk(helpers.byClass(name('X'))[0], 'a')"), [
    'class',
    'edge-name',
  ]);
  assert.deepEqual(kinds("helpers.walk(f(g(', ')), {collect: true})"), [
    'raw-walk',
  ]);
});
