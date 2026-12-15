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
 * `ctx` in `memlab_eval` (tools/eval.ts `evalCtx`): one object per loaded
 * snapshot whose values stay live from one call to the next, separate per
 * snapshot, and dropped when the snapshot is unloaded.
 *
 *   npm run build-pkg && node scripts/check-eval-ctx.mjs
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
  console.error('check-eval-ctx: dist/tools/eval.js is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {runEval} = await load('tools/eval.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const hs = await load('heap-state.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-ctx-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class CtxFixture {}
globalThis.__ctxFixture = [new CtxFixture(), new CtxFixture()];
const a = v8.writeHeapSnapshot(path.join(dir, 'a.heapsnapshot'));
globalThis.__ctxFixture.push(new CtxFixture());
const b = v8.writeHeapSnapshot(path.join(dir, 'b.heapsnapshot'));
delete globalThis.__ctxFixture;

async function evalOn(file, code) {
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

const build =
  "ctx.byId = new Map(h.nodesByClass('CtxFixture').map(n => [n.id, n])); ctx.builds = (ctx.builds || 0) + 1;";

test('a Map built in one call is read back, live, in the next', async () => {
  const first = await evalOn(a, `${build} result = ctx.byId.size;`);
  assert.equal(first.value, 2, first.text);
  const second = await evalOn(
    a,
    'const [n] = ctx.byId.values(); result = {size: ctx.byId.size, live: n.references.length > 0, same: ctx === helpers.ctx, builds: ctx.builds};',
  );
  assert.deepEqual(
    second.value,
    {size: 2, live: true, same: true, builds: 1},
    second.text,
  );
});

test('a call that only fills ctx passes the lint', async () => {
  const r = await evalOn(a, 'ctx.flag = 1;');
  assert.equal(r.isError, false, r.text);
  assert.doesNotMatch(r.text, /Nothing sets `result`/, r.text);
});

test('a .ctx member of some other object is not an output', async () => {
  const r = await evalOn(
    a,
    'const o = {ctx: {count: 1}}; const total = o.ctx.count;',
  );
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /Nothing sets `result`/, r.text);
});

test('each snapshot has its own ctx', async () => {
  const other = await evalOn(b, 'result = ctx.byId === undefined;');
  assert.equal(other.value, true, other.text);
  const built = await evalOn(b, `${build} result = ctx.byId.size;`);
  assert.equal(built.value, 3, built.text);
  const back = await evalOn(a, 'result = ctx.byId.size;');
  assert.equal(back.value, 2, back.text);
});

test('unloading the snapshot drops its ctx', async () => {
  hs.clearAllSnapshots();
  const r = await evalOn(a, 'result = Object.keys(ctx).length;');
  assert.equal(r.value, 0, r.text);
});
