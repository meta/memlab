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
  assert.match(
    text,
    /chain\(s\) grow every cycle in depth or length and survive settle/,
  );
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

test('the root is the end of the longest path, not of the first link', async () => {
  // head -> fork (a sink, registered first) and head -> b -> c -> end.
  const head = new Promise(() => {});
  const fork = head.then(retryStepFixture);
  const end = head
    .then(retryStepFixture)
    .then(retryStepFixture)
    .then(retryStepFixture);
  globalThis.__fixtureFork = {head, fork, end};
  const file = v8.writeHeapSnapshot(path.join(dir, 'fork.heapsnapshot'));
  delete globalThis.__fixtureFork;
  await withSnapshotAt(file, snap => {
    let holder = null;
    snap.nodes.forEach(n => {
      if (
        n.type === 'object' &&
        n.references.some(e => e.name_or_index === 'fork') &&
        n.references.some(e => e.name_or_index === 'end')
      ) {
        holder = n;
      }
    });
    assert.ok(holder != null);
    const idOf = name =>
      holder.references.find(e => e.name_or_index === name).toNode.id;
    const chain = promiseChains(snap).find(c => c.head.id === idOf('head'));
    assert.ok(chain != null);
    assert.equal(chain.depth, 4);
    assert.equal(chain.promises, 5);
    assert.equal(chain.root.id, idOf('end'));
  });
});

/**
 * A fake snapshot of pending promises: `links` maps a promise to the
 * promises its reactions settle, in reaction order; ids follow `names`.
 */
function fakeChains(names, links) {
  const nodes = [];
  const byName = new Map();
  const node = (name, type, label) => {
    const n = {
      id: nodes.length * 2 + 1,
      nodeIndex: nodes.length,
      name,
      type,
      label,
      references: [],
    };
    nodes.push(n);
    return n;
  };
  for (const name of names) byName.set(name, node('Promise', 'object', name));
  const edge = (from, to) =>
    from.references.push({toNode: to, name_or_index: 'x', type: 'internal'});
  for (const [from, tos] of Object.entries(links)) {
    let prev = byName.get(from);
    for (const to of tos) {
      const r = node('system / PromiseReaction', 'hidden');
      edge(prev, r);
      edge(r, byName.get(to));
      prev = r;
    }
  }
  return {
    snap: {
      nodes: {forEach: cb => nodes.forEach(cb)},
      getNodeById: id => nodes.find(n => n.id === id) ?? null,
    },
    label: n => n.label,
  };
}

test('behind a cycle, the root is still the end of a depth-long path', () => {
  // head -> a -> t1 -> t2 -> t3, a <-> b, and head -> y -> z -> s2. `a` sits
  // on a cycle, so its depth is never final and head's depth (4) comes from
  // y; a walk by the deepest link stepped into `a` and ended at t3, five
  // promises down.
  const {snap, label} = fakeChains(
    ['head', 'a', 'b', 't1', 't2', 't3', 'y', 'z', 's2'],
    {
      head: ['a', 'y'],
      a: ['b', 't1'],
      b: ['a'],
      t1: ['t2'],
      t2: ['t3'],
      y: ['z'],
      z: ['s2'],
    },
  );
  const [chain] = promiseChains(snap);
  assert.equal(label(chain.head), 'head');
  assert.equal(chain.depth, 4);
  assert.equal(label(chain.root), 's2');
});
