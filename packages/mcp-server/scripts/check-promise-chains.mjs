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
 * Unit tests for `memlab_pending_promises({group_by: "chain"})`
 * (promise-chains.ts `promiseChains`, tools/pending-promises.ts): pending
 * promises linked through a reaction's derived promise or a thenable
 * resolution collapse into one chain with its depth, and a chain that
 * deepens every rung and survives settle is flagged.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/. The rungs are real heap snapshots of this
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
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'promise-chains.js'))) {
  console.error(
    'check-promise-chains: dist/promise-chains.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {promiseChains} = await load('promise-chains.js');
const {registerPendingPromises, chainRows} = await load(
  'tools/pending-promises.js',
);
const {withSnapshotAt} = await load('snapshot-borrow.js');

const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

/** The tool's handler, with its schema's defaults applied as the SDK does. */
function handlerOf(register) {
  let handler;
  let shape;
  register({
    tool: (_name, _description, schema, cb) => {
      shape = schema;
      handler = cb;
    },
  });
  return args => handler(z.object(shape).parse(args));
}

const textOf = r => r.content.map(c => c.text ?? '').join('\n');

function retryStepFixture() {}

/**
 * A `.then` chain of `depth` pending promises on a never-settling head (each
 * link one reaction), and a promise resolved with another pending promise
 * (linked through the resolving functions).
 */
async function writeRung(file, depth) {
  const head = new Promise(() => {});
  let root = head;
  for (let i = 1; i < depth; i++) root = root.then(retryStepFixture);
  const inner = new Promise(() => {});
  const outer = new Promise(resolve => resolve(inner));
  // The thenable job that links `inner` to `outer` runs as a task.
  await new Promise(r => setImmediate(r));
  globalThis.__fixtureLoop = {head, root, inner, outer};
  const out = v8.writeHeapSnapshot(file);
  delete globalThis.__fixtureLoop;
  return out;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'promise-chains-'));
fs.mkdirSync(path.join(dir, 'snapshots'));
const rungs = [];
for (const [i, depth] of [5, 15, 25].entries()) {
  rungs.push({
    index: i,
    path: await writeRung(
      path.join(dir, 'snapshots', `rung_0${i}_c${i * 10}.heapsnapshot`),
      depth,
    ),
    cycles: i * 10,
  });
}
const settle = await writeRung(
  path.join(dir, 'snapshots', 'rung_99_settle.heapsnapshot'),
  25,
);
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    rungs,
    totals: {cycles: 20},
    settle_rung: {path: settle, after_rung_index: 2},
  }),
);

test('a .then chain and a thenable resolution are chains with their depth', async () => {
  await withSnapshotAt(rungs[1].path, snap => {
    const chains = promiseChains(snap);
    const depths = chains.map(c => c.depth);
    assert.ok(depths.includes(15), `depths ${depths}`);
    assert.ok(depths.includes(2), `depths ${depths}`);
    const loop = chains.find(c => c.depth === 15);
    assert.equal(loop.promises, 15);
    assert.equal(loop.reactions, 14);
    const rows = [...chainRows(snap).values()];
    const row = rows.find(r => r.depth === 15);
    assert.match(row.owner, /__fixtureLoop/);
    assert.match(row.creator, /retryStepFixture/);
    assert.ok(row.retained > 0);
  });
});

test('group_by chain flags a chain that deepens and survives settle', async () => {
  const run = handlerOf(registerPendingPromises);
  const text = textOf(await run({run_dir: dir, group_by: 'chain'}));
  assert.match(text, /chain\(s\) grow every cycle and survive settle/);
  assert.match(text, /depth 5 → 15 → 25 → 25 at settle/);
  const row = text.split('\n').find(l => l.includes('retryStepFixture'));
  assert.ok(row, text);
  assert.match(row, /\|\s*HELD\s*\|/);
});

test('group_by chain on the loaded snapshot lists the deepest chain first', async () => {
  const run = handlerOf(registerPendingPromises);
  await withSnapshotAt(rungs[2].path, async () => {
    const text = textOf(await run({group_by: 'chain', top: 3}));
    assert.match(text, /## Pending promise chains/);
    const first = text.split('\n').find(l => l.startsWith('| `'));
    assert.match(first, /retryStepFixture[^|]*\|\s*25\s*\|/);
  });
});
