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
 * `memlab_retry_loops` (tools/retry-loops.ts): pending promise loops (a root
 * whose handler is named like a loop or keeps an attempt counter, with the
 * chain of parked steps behind it) and self-rescheduling timers, per rung and
 * at settle; plain pending promises and one-shot timers are not loops.
 *
 *   npm run build-pkg && node scripts/check-retry-loops.mjs
 *
 * Runs against the BUILT dist/, on real V8 heap snapshots of this process
 * taken with numeric values.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';
import vm from 'vm';

v8.setFlagsFromString('--heap-snapshot-string-limit=1000000');

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'retry-loops.js'))) {
  console.error('check-retry-loops: dist/tools/retry-loops.js is missing.');
  process.exit(1);
}
const {loopTable, namedLikeLoop, registerRetryLoops} = await import(
  pathToFileURL(path.join(dist, 'tools', 'retry-loops.js')).href
);
const {z} = await import('zod');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-loops-'));
const timers = [];
after(() => {
  for (const t of timers) clearTimeout(t);
  fs.rmSync(dir, {recursive: true, force: true});
});

// A poll loop: one root, a parked step per turn.
const pollRoot = new Promise(() => {});
let pollTail = pollRoot;
// A loop that counts its attempts in its handler's scope.
function makeCountedLoop() {
  let attempts = 0;
  let resolveIt;
  const root = new Promise(r => {
    resolveIt = r;
  });
  const step = function handleResult() {
    attempts++;
  };
  root.then(step);
  return {
    root,
    bump: () => {
      attempts += 2;
    },
    settle: () => resolveIt(),
  };
}
const counted = makeCountedLoop();
// Not loops: a plain pending promise and a one-shot timer.
const plain = new Promise(() => {}).then(function plainHandlerFixture() {});
const apolloRoot = new Promise(() => {});
const apollo = {
  root: apolloRoot,
  tail: apolloRoot.then(function apolloResultFixture() {}),
};
timers.push(setTimeout(function oneShotFixture() {}, 1e8));
function capturedOneShotFixture() {
  return capturedOneShotFixture;
}
timers.push(setTimeout(capturedOneShotFixture, 1e8));
function commentedOneShotFixture() {
  // setTimeout(commentedOneShotFixture, 1e8);
  return 'setTimeout(commentedOneShotFixture, 1e8)';
}
timers.push(setTimeout(commentedOneShotFixture, 1e8));
// A timer that reschedules itself.
function tickFixture() {
  timers.push(setTimeout(tickFixture, 1e8));
}
tickFixture();
// The same, named like a loop.
function scheduleRetryFixture() {
  timers.push(setTimeout(scheduleRetryFixture, 1e8));
}
scheduleRetryFixture();
// A one-shot callback another closure also captures.
const onDoneFixture = () => {};
timers.push(setTimeout(onDoneFixture, 1e8));
const clickFixture = () => onDoneFixture();
// A tick loop in a sloppy-mode script (not a valid module), and one whose
// script source is over the parse cap (so it is read from its scope alone).
globalThis.__retryLoopsTimers = timers;
vm.runInThisContext(
  `(function () {
  var legacyOctal = 010;
  function sloppyTickFixture() {
    with ({}) {}
    __retryLoopsTimers.push(setTimeout(sloppyTickFixture, 1e8));
  }
  sloppyTickFixture();
})();`,
  {filename: 'retry-loops-sloppy-fixture.js'},
);
vm.runInThisContext(
  `(function () {
  function bigTickFixture() {
    __retryLoopsTimers.push(setTimeout(bigTickFixture, 1e8));
  }
  bigTickFixture();
})();
/* ${'x'.repeat(1_100_000)} */`,
  {filename: 'retry-loops-big-fixture.js'},
);
globalThis.__retryLoopsFixture = {
  pollRoot,
  counted,
  plain,
  apollo,
  clickFixture,
};

const rungs = [];
for (let i = 0; i < 3; i++) {
  if (i > 0) {
    for (let k = 0; k < 4; k++) {
      pollTail = pollTail.then(function pollRetryStepFixture() {});
    }
    counted.bump();
  }
  globalThis.__retryLoopsTail = pollTail;
  rungs.push(
    v8.writeHeapSnapshot(path.join(dir, `rung_0${i}_c${i * 10}.heapsnapshot`), {
      exposeNumericValues: true,
    }),
  );
}
counted.settle();
const settleOnlyRoot = new Promise(() => {});
globalThis.__settleOnlyLoop = {
  root: settleOnlyRoot,
  tail: settleOnlyRoot.then(function retryAtSettleFixture() {}),
};
await new Promise(r => setImmediate(r));
const settle = v8.writeHeapSnapshot(
  path.join(dir, 'rung_99_settle.heapsnapshot'),
  {exposeNumericValues: true},
);

let shape;
let handler;
registerRetryLoops({
  tool: (...a) => {
    shape = a[2];
    handler = a.at(-1);
  },
});
const call = async args => {
  const res = await handler(z.object(shape).parse(args), {});
  return {
    text: res.content.map(c => c.text).join('\n'),
    rows: res.structuredContent?.rows ?? [],
  };
};

test('a poll loop and a self-rescheduling timer are found per rung; plain ones are not', async () => {
  const {text, rows} = await call({paths: [...rungs, settle]});
  const poll = rows.find(r => r.fn === 'pollRetryStepFixture');
  assert.ok(poll != null, text);
  assert.equal(poll.kind, 'promise');
  assert.ok(poll.chain[2] > poll.chain[0], text);
  assert.equal(poll.pending_at_settle, true, text);
  const tick = rows.find(r => r.fn === 'tickFixture');
  assert.ok(tick != null, text);
  assert.equal(tick.kind, 'timer');
  assert.match(tick.why, /reschedules itself/);
  assert.equal(tick.confirmed, true);
  assert.equal(tick.pending_at_settle, true, text);
  assert.match(text, /\| pending \(unconfirmed\) \|/);
  const named = rows.find(r => r.fn === 'scheduleRetryFixture');
  assert.ok(named != null, text);
  assert.equal(named.confirmed, true);
  assert.match(named.why, /named like a loop, and its source reschedules it/);
  assert.equal(
    rows.some(r =>
      /plainHandlerFixture|apolloResultFixture|oneShotFixture|capturedOneShotFixture|commentedOneShotFixture/.test(
        r.fn,
      ),
    ),
    false,
    text,
  );
  assert.equal(
    rows.filter(r => r.fn === 'pollRetryStepFixture').length,
    1,
    text,
  );
  assert.match(
    text,
    /## Retry loops \(3 rungs \+ settle\): \d+ loop\(s\), \d+ unconfirmed, \d+ confirmed loop\(s\) pending at settle/,
  );
});

test('a one-shot callback its scope also holds reads as unconfirmed, not a loop', async () => {
  const {text, rows} = await call({paths: [...rungs, settle]});
  const done = rows.find(r => r.fn === 'onDoneFixture');
  assert.ok(done != null, text);
  assert.equal(done.confirmed, false);
  assert.doesNotMatch(done.why, /reschedules itself/);
});

test('a sloppy-mode script is parsed as a script; an unreadable source falls back to the scope', async () => {
  const {text, rows} = await call({paths: [...rungs, settle]});
  const sloppy = rows.find(r => r.fn.startsWith('sloppyTickFixture'));
  assert.ok(sloppy != null, text);
  assert.equal(sloppy.confirmed, true);
  assert.match(sloppy.why, /reschedules itself/);
  const big = rows.find(r => r.fn.startsWith('bigTickFixture'));
  assert.ok(big != null, text);
  assert.equal(big.confirmed, false);
  assert.match(big.why, /unconfirmed: its source could not be read/);
  assert.equal(big.pending_at_settle, true);
});

test('loop names are whole words, in any case', () => {
  for (const name of [
    'scheduleRetry',
    'withBackoff',
    'scheduleReconnect',
    'sendHeartbeat',
    'keepAlive',
    'keep_alive',
    'pollForUpdates',
    'retry2',
    'PromiseRetryLoop',
  ]) {
    assert.equal(namedLikeLoop(name, 'function'), true, name);
  }
  for (const name of [
    'retryableFetch',
    'onRetried',
    'RetryerImpl',
    'onReconnected',
    'reconnects',
    'runLoops',
    'scheduleRetries',
    'backOffs',
    'heartBeats',
    'onHeartBeating',
    'keepAlives',
  ]) {
    assert.equal(namedLikeLoop(name, 'function'), true, name);
  }
  for (const name of [
    'ApolloLink_request',
    'then_$0',
    'loopback',
    'reTry',
    'retrieveItems',
    'onRetrieval',
    'retroTheme',
    'keepAliveness',
    'goBack',
    'heartRate',
  ]) {
    assert.equal(namedLikeLoop(name, 'function'), false, name);
  }
  assert.equal(namedLikeLoop('ChatPollsSendPollVote', 'module'), false);
  assert.equal(namedLikeLoop('PromiseRetryLoop', 'module'), true);
  assert.equal(namedLikeLoop('SocketPolling', 'module'), true);
});

test('settle-only loops are listed, and the header counts every loop', () => {
  const hit = (key, chain, confirmed = true) => ({
    kind: 'promise',
    key,
    fn: key,
    owner: 'Window',
    why: 'w',
    chain,
    confirmed,
    counters: [],
    exampleId: 1,
  });
  const rung = (label, hits) => ({
    label,
    loops: new Map(hits.map(h => [h.key, h])),
    numbers: false,
  });
  const settleOnly = loopTable(
    [],
    rung('settle', [hit('a', 3), hit('b', 5)]),
    30,
  );
  assert.equal(settleOnly.rows.length, 2);
  assert.deepEqual(
    settleOnly.rows.map(r => r.key),
    ['b', 'a'],
  );
  assert.equal(settleOnly.total, 2);
  assert.equal(settleOnly.pendingAtSettle, 2);
  const late = loopTable(
    [rung('r0', [hit('a', 1)]), rung('r1', [hit('a', 2)])],
    rung('settle', [hit('a', 2), hit('s', 1)]),
    30,
  );
  assert.deepEqual(late.rows.map(r => r.key).sort(), ['a', 's']);
  const many = loopTable(
    [
      rung(
        'r0',
        Array.from({length: 45}, (_, i) => hit(`k${i}`, i)),
      ),
    ],
    null,
    30,
  );
  assert.equal(many.rows.length, 30);
  assert.equal(many.total, 45);
  // A loop first seen at settle is not the first row `top` cuts.
  const settleNew = loopTable(
    [
      rung(
        'r0',
        Array.from({length: 45}, (_, i) => hit(`k${i}`, i)),
      ),
    ],
    rung('settle', [hit('k44', 2, false), hit('s', 10)]),
    30,
  );
  assert.equal(settleNew.rows.length, 30);
  assert.equal(settleNew.pendingAtSettle, 1);
  assert.deepEqual(
    settleNew.rows.slice(0, 3).map(r => r.key),
    ['s', 'k44', 'k43'],
  );
  assert.equal(settleNew.rows[0].pending_at_settle, true);
});

test('an attempt counter in the handler scope is read, and a settled loop is gone at settle', async () => {
  const {text, rows} = await call({paths: [...rungs, settle]});
  const c = rows.find(r => r.fn === 'handleResult');
  assert.ok(c != null, text);
  assert.match(c.why, /retry counter/);
  assert.deepEqual(c.counters, [{name: 'attempts', value: 4}], text);
  assert.equal(c.pending_at_settle, false, text);
  assert.match(text, /attempts = 4/);
});

test('one snapshot without a ladder', async () => {
  const {rows} = await call({snapshot: rungs[2]});
  assert.ok(rows.some(r => r.fn === 'pollRetryStepFixture'));
  assert.ok(rows.every(r => r.settle_chain === null));
});

test('a loop first seen at settle is retained with missing driven values', async () => {
  const {text, rows} = await call({paths: [...rungs, settle]});
  const late = rows.find(r => r.fn === 'retryAtSettleFixture');
  assert.ok(late != null, text);
  assert.deepEqual(late.chain, [null, null, null]);
  assert.equal(late.pending_at_settle, true);
  assert.ok(late.settle_chain > 0);
});

test('header totals include loops hidden by top', async () => {
  const full = await call({paths: [...rungs, settle]});
  const shown = await call({paths: [...rungs, settle], top: 1});
  const unconfirmed = full.rows.filter(r => !r.confirmed).length;
  const pending = full.rows.filter(
    r => r.pending_at_settle && r.confirmed,
  ).length;
  assert.equal(shown.rows.length, 1);
  assert.ok(
    shown.text.includes(
      `${full.rows.length} loop(s) (top 1), ${unconfirmed} unconfirmed, ${pending} confirmed loop(s) pending at settle`,
    ),
    shown.text,
  );
});

test('settle-only table keys and full counts survive truncation', () => {
  const hits = Array.from({length: 45}, (_, i) => ({
    key: `timer · fixture${i} · owner`,
    kind: 'timer',
    fn: `fixture${i}`,
    owner: 'owner',
    why: 'fixture',
    chain: 1,
    confirmed: true,
    counters: [],
    exampleId: i + 10,
  }));
  const empty = {label: 'driven', loops: new Map(), numbers: false};
  const onlySettle = {
    label: 'settle',
    loops: new Map(hits.map(h => [h.key, h])),
    numbers: false,
  };
  const table = loopTable([empty], onlySettle, 30);
  assert.equal(table.total, 45);
  assert.equal(table.pendingAtSettle, 45);
  assert.equal(table.rows.length, 30);
  assert.ok(table.rows.every(r => r.chain[0] === null));
  assert.ok(table.rows.every(r => r.pending_at_settle));
});
