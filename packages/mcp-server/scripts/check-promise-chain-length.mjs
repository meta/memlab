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
 * Reaction-chain length in `memlab_pending_promises` (promise-chains.ts
 * `reactionChain` / `reactionChainRoots`, tools/pending-promises.ts).
 *
 *   npm run build-pkg && node scripts/check-promise-chain-length.mjs
 *
 * Runs against the BUILT dist/. The rungs are real heap snapshots of this
 * process. A retry loop's root promise holds ONE reaction; its handler keeps
 * the next attempt's pending promise in scope, and each failed attempt parks
 * another step behind it. The chain reads 33 at c0, 2,232 through the fault
 * window (c30, c40), and 56 at settle: a single loop still pending, 23 over
 * the baseline. A count of the root's own reactions reads 1 | 1 | 1.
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
if (!fs.existsSync(path.join(dist, 'promise-chains.js'))) {
  console.error(
    'check-promise-chain-length: dist/promise-chains.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {reactionChain, reactionChainRoots} = await load('promise-chains.js');
const {
  chainGrowth,
  registerPendingPromises,
  settleChainFlags,
  chainBaselineIndex,
  withChain,
} = await load('tools/pending-promises.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'promise-chain-length-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

/** One parked attempt: its handler keeps the next attempt's promise in scope. */
function parkAttemptFixture(next) {
  const step = function retryAttemptFixture() {
    return next;
  };
  step.cut = () => {
    next = null;
  };
  return step;
}

/** The loop's own step, a different function from the parked attempts. */
function loopStepFixture(next) {
  return function then_$0() {
    return next;
  };
}

const loopRoot = new Promise(() => {});
const attempts = [new Promise(() => {})];
const steps = [];
loopRoot.then(loopStepFixture(attempts[0]));
globalThis.__chainLengthFixture = {loopRoot, steps};

/** Park attempts until the root's reaction chain is `n` long. */
function parkUntil(n) {
  // The root's own reaction plus one per parked attempt.
  while (attempts.length < n) {
    const next = new Promise(() => {});
    const step = parkAttemptFixture(next);
    attempts[attempts.length - 1].then(step);
    steps.push(step);
    attempts.push(next);
  }
}

const rungs = [];
parkUntil(33);
rungs.push(v8.writeHeapSnapshot(path.join(dir, 'rung_00_c0.heapsnapshot')));
parkUntil(2232);
rungs.push(v8.writeHeapSnapshot(path.join(dir, 'rung_01_c30.heapsnapshot')));
rungs.push(v8.writeHeapSnapshot(path.join(dir, 'rung_02_c40.heapsnapshot')));
// Recovery: the loop stops waiting on all but the first 55 parked attempts.
steps[54].cut();
steps.length = 0;
attempts.length = 0;
const settle = v8.writeHeapSnapshot(
  path.join(dir, 'rung_99_settle.heapsnapshot'),
);
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    rungs: rungs.map((p, i) => ({
      index: i,
      path: p,
      cycles: [0, 30, 40][i],
    })),
    settle_rung: {path: settle, after_rung_index: 2},
    faults: {kinds: ['offline'], window: [25, 40]},
  }),
);

const chainAt = file =>
  withSnapshotAt(file, snap => {
    const root = snap.getNodeById(rootId);
    return reactionChain([root]).reactions;
  });
let rootId;

test('the root holds one reaction, its chain is 33 → 2,232 → 56', async () => {
  rootId = await withSnapshotAt(rungs[0], snap => {
    const roots = reactionChainRoots(snap);
    const r = roots.find(x => x.chain === 33);
    assert.ok(r != null, JSON.stringify(roots.slice(0, 3).map(x => x.chain)));
    assert.equal(r.reactions, 1);
    return r.node.id;
  });
  assert.equal(await chainAt(rungs[1]), 2232);
  assert.equal(await chainAt(settle), 56);
});

test('the promise ladder prints the chain beside the 1 reaction', async () => {
  const run = handlerOf(registerPendingPromises);
  const text = textOf(await run({run_dir: dir, top: 3}));
  const line = text.split('\n').find(l => l.startsWith(`| @${rootId} `));
  assert.ok(line != null, text.slice(0, 2500));
  assert.doesNotMatch(line, /\| 1 +\| 1 +\| 1 +\|/);
  assert.match(line, /1 \(chain 33\)/);
  assert.match(line, /1 \(chain 2,232\)/);
  assert.match(line, /1 \(chain 56\)/);
  assert.match(
    text,
    /still pending at settle with a reaction chain above c0\*\* — a loop left waiting after the fault window c25–c40/,
  );
  assert.match(
    text,
    /chain 33 → 2,232 → 2,232 → 56 at settle \(\+23 over c0; the row itself reads 1\); a single pending loop at settle/,
  );
});

test('the creator ladder carries the chain of its root too', async () => {
  const run = handlerOf(registerPendingPromises);
  const text = textOf(await run({run_dir: dir, group_by: 'creator', top: 5}));
  const line = text.split('\n').find(l => l.startsWith('| then_$0 '));
  assert.ok(line != null, text.slice(0, 2500));
  assert.match(
    line,
    /\| 1 \(chain 33\) +\| 1 \(chain 2,232\) +\| 1 \(chain 2,232\) +\| 1 \(chain 56\) +\|/,
  );
  // The parked attempts' own row drains at settle by the 10% rule; the
  // chain flag still names the 23 left over the baseline.
  assert.match(text, /retryAttemptFixture[^|]*\|[^\n]*DRAINED/);
  assert.match(
    text,
    /`then_\$0 [^`]*`: chain 33 → 2,232 → 2,232 → 56 at settle \(\+23 over c0; the row itself reads 1\); a single pending loop at settle/,
  );
});

test('the chain view counts a chain that grows in length at a flat depth', async () => {
  const run = handlerOf(registerPendingPromises);
  const text = textOf(await run({run_dir: dir, group_by: 'chain', top: 5}));
  assert.doesNotMatch(text, /_No chain grows across the ladder\._/, text);
  // 33 → 2,232 → 2,232, back to 56 at settle: grew, then drained.
  assert.match(
    text,
    /No chain grows in depth or length across the ladder and survives settle/,
    text.slice(0, 3000),
  );
  assert.match(
    text,
    /\*\*\d+ chain\(s\) grew while driven but DRAINED at settle\*\*/,
  );
});

test('a chain drains at settle only when every measure that grew drained', () => {
  const xs = [0, 10, 20];
  // Depth 2 → 4 → 6, back to 2 at settle; length 6 → 102 → 225, still 225.
  assert.deepEqual(chainGrowth(xs, [2, 4, 6], 2, [6, 102, 225], 225), {
    grows: true,
    drained: false,
    byDepth: false,
  });
  // Both back at settle: drained.
  assert.deepEqual(chainGrowth(xs, [2, 4, 6], 2, [6, 102, 225], 6), {
    grows: true,
    drained: true,
    byDepth: false,
  });
  // Depth held, length drained: held, named by depth.
  assert.deepEqual(chainGrowth(xs, [2, 4, 6], 6, [6, 102, 225], 6), {
    grows: true,
    drained: false,
    byDepth: true,
  });
  // Only the length grows, at a flat depth.
  assert.deepEqual(chainGrowth(xs, [2, 2, 2], 2, [6, 102, 225], 225), {
    grows: true,
    drained: false,
    byDepth: false,
  });
  // Nothing grows; without a settle rung nothing drained.
  assert.equal(chainGrowth(xs, [3, 3, 3], 3, [6, 6, 6], 6).grows, false);
  assert.equal(
    chainGrowth(xs, [2, 4, 6], null, [6, 6, 6], null).drained,
    false,
  );
});

test('the baseline is the last rung before the fault window', () => {
  assert.equal(chainBaselineIndex([0, 25, 40], [25, 40]), 1);
  assert.equal(chainBaselineIndex([0, 10, 40], [25, 40]), 1);
  assert.equal(chainBaselineIndex([0, 25, 40], null), 0);
  assert.deepEqual(
    settleChainFlags(
      [
        {
          label: 'x',
          series: [5, 9],
          settle: 5,
          settlePending: 1,
          settleShown: 1,
        },
      ],
      0,
      'c0',
      null,
    ),
    [],
  );
  // A row whose own count already shows the chain is not flagged.
  assert.deepEqual(
    settleChainFlags(
      [
        {
          label: 'y',
          series: [2, 93],
          settle: 93,
          settlePending: 1,
          settleShown: 93,
        },
      ],
      0,
      'c0',
      null,
    ),
    [],
  );
});

test('a chain at the walk cap reads as a floor and is still flagged at settle', () => {
  assert.equal(withChain(1, 200_000, true), '1 (chain ≥200,000)');
  assert.equal(withChain(1, 6), '1 (chain 6)');
  const lines = settleChainFlags(
    [
      {
        label: 'stuck',
        series: [200_000, 200_000],
        settle: 200_000,
        settlePending: 1,
        settleShown: 1,
        settleCapped: true,
      },
    ],
    0,
    'c0',
    null,
  ).join('\n');
  assert.match(lines, /1 root\(s\) still pending at settle/, lines);
  assert.match(
    lines,
    /≥200,000 at settle \(at the walk cap, so not comparable with c0;/,
  );
  // A baseline far below the cap: the floor still proves the growth.
  const below = settleChainFlags(
    [
      {
        label: 'grew',
        series: [10, 12],
        settle: 200_000,
        settlePending: 1,
        settleShown: 1,
        settleCapped: true,
      },
    ],
    0,
    'c0',
    null,
  ).join('\n');
  assert.match(
    below,
    /≥200,000 at settle \(at least \+199,990 over c0, the walk stopped at its cap;/,
    below,
  );
  assert.doesNotMatch(below, /not comparable/);
});
