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
 * Unit tests for `dev_roots` (tools/dev-artifacts.ts `collectDevRoots`,
 * heap-budget.ts, `memlab_artifact_budget`, `memlab_dev_artifacts`,
 * run-manifest.ts): an app's own dev-only auditor, kept on an ordinary object
 * that no built-in family recognises, is Dev/automation-retained once its
 * class is declared, and stays App otherwise.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/. The snapshots are real heap snapshots of this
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
if (!fs.existsSync(path.join(dist, 'tools', 'artifact-budget.js'))) {
  console.error(
    'check-dev-roots: dist/tools/artifact-budget.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {collectDevRoots, computeReachableWithoutDevRoots, registerDevArtifacts} =
  await load('tools/dev-artifacts.js');
const {computeHeapBudget} = await load('heap-budget.js');
const {registerArtifactBudget} = await load('tools/artifact-budget.js');
const {loadRunManifest} = await load('run-manifest.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');

const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

function handlerOf(register) {
  let handler;
  register({
    tool: (_name, _description, _schema, cb) => {
      handler = cb;
    },
  });
  return handler;
}

const textOf = r => r.content.map(c => c.text ?? '').join('\n');

/**
 * A dev-only accessibility auditor, as a dev build runs one: it remembers
 * every element that passed a rule in a private Map and never forgets it, and
 * the page reaches it only through a bound event listener. The WeakRef stands
 * in for the dev tool's own optimized code, which embeds the Map weakly.
 */
class AuditorFixture {
  #passes = new Map();
  record(i) {
    this.#passes.set({element: i}, {rule: 'x'.repeat(256) + i});
  }
  handleEvent() {}
  weakPasses() {
    return new WeakRef(this.#passes);
  }
}
class AppCacheFixture extends Map {}

function installPage(passes) {
  const auditor = new AuditorFixture();
  for (let i = 0; i < passes; i++) auditor.record(i);
  globalThis.__fixtureListeners = [auditor.handleEvent.bind(auditor)];
  globalThis.__fixtureWeakPasses = auditor.weakPasses();
  const cache = new AppCacheFixture();
  for (let i = 0; i < 200; i++) cache.set(i, {v: 'y'.repeat(256) + i});
  globalThis.__fixtureAppCache = cache;
  return () => {
    delete globalThis.__fixtureListeners;
    delete globalThis.__fixtureWeakPasses;
    delete globalThis.__fixtureAppCache;
  };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-roots-'));
async function capture(name, passes) {
  const restore = installPage(passes);
  // A new WeakRef holds its target strongly until the job ends.
  await new Promise(resolve => setTimeout(resolve, 0));
  const file = v8.writeHeapSnapshot(path.join(dir, name));
  restore();
  return file;
}
const baseline = await capture('baseline.heapsnapshot', 10);
const target = await capture('target.heapsnapshot', 4000);
const DECLARED = ['^AuditorFixture$'];

function byClass(snap, name) {
  const out = [];
  snap.nodes.forEach(n => {
    if (n.name === name && n.type === 'object') out.push(n);
  });
  return out;
}

test('a declared class is a dev root; what it alone holds is dev-only', async () => {
  await withSnapshotAt(target, snap => {
    const [auditor] = byClass(snap, 'AuditorFixture');
    const [cache] = byClass(snap, 'AppCacheFixture');
    const plain = collectDevRoots(snap, {harness: false});
    assert.ok(!plain.byId.has(auditor.id), 'not a dev root by default');

    const roots = collectDevRoots(snap, {harness: false, devRoots: DECLARED});
    assert.match(
      roots.byId.get(auditor.id),
      /AuditorFixture \(declared dev root\)/,
    );
    const reached = computeReachableWithoutDevRoots(snap, roots);
    const passes = auditor.references.find(e =>
      String(e.name_or_index).includes('passes'),
    ).toNode;
    // Reached only through the root and a weak edge: dev-only.
    assert.equal(reached[passes.nodeIndex], 0, 'the passes Map is dev-only');
    assert.equal(reached[cache.nodeIndex], 1, 'the app cache stays app');

    const asApp = computeHeapBudget(snap, {harness: false});
    const declared = computeHeapBudget(snap, {
      harness: false,
      devRoots: DECLARED,
    });
    const moved = declared.devOnly - asApp.devOnly;
    assert.ok(
      moved >= passes.retainedSize * 0.9,
      `${moved} of ${passes.retainedSize} moved to dev-only`,
    );
    // Nearly all of it out of App (a few bytes were code).
    assert.ok(asApp.app - declared.app >= moved * 0.99, 'and out of app');
  });
});

test('artifact_budget: the auditor is out of app_delta with dev_roots', async () => {
  const run = handlerOf(registerArtifactBudget);
  const appDelta = text => {
    const m = /\*\*app_delta: ([+-][\d.]+ [KMG]?B)\*\*/.exec(text);
    assert.ok(m, text.slice(0, 800));
    return m[1];
  };
  const toBytes = s => {
    const [n, unit] = s.slice(1).split(' ');
    const mult = {B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3}[unit];
    return (s[0] === '-' ? -1 : 1) * Number(n) * mult;
  };
  const without = textOf(await run({target, baseline, harness_as_app: true}));
  const withRoots = textOf(
    await run({target, baseline, harness_as_app: true, dev_roots: DECLARED}),
  );
  // 4,000 passes of ~300 B each read as app growth until they are declared.
  assert.ok(toBytes(appDelta(without)) > 1024 * 1024, appDelta(without));
  assert.ok(
    toBytes(appDelta(withRoots)) < toBytes(appDelta(without)) - 1024 * 1024,
    `${appDelta(withRoots)} vs ${appDelta(without)}`,
  );
  assert.match(withRoots, /dev\/extension global or declared dev root/);
});

test('a dev_roots pattern that is not a regex is refused', async () => {
  const budget = handlerOf(registerArtifactBudget);
  const r = await budget({target, dev_roots: ['(']});
  assert.ok(r.isError);
  assert.match(textOf(r), /dev_roots: "\(" is not a valid regex/);
  const dev = handlerOf(registerDevArtifacts);
  const d = await dev({limit: 5, dev_roots: ['[']});
  assert.ok(d.isError);
  assert.match(textOf(d), /dev_roots: "\[" is not a valid regex/);
});

test('run.json dev_roots reaches the manifest', () => {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-roots-run-'));
  const rungs = [
    {index: 0, path: baseline, cycles: 0, post_gc_heap_mb: 1},
    {index: 1, path: target, cycles: 10, post_gc_heap_mb: 2},
  ];
  fs.writeFileSync(
    path.join(run, 'run.json'),
    JSON.stringify({
      manifest_version: 1,
      rungs,
      dev_roots: ['^AuditorFixture$', 7],
    }),
  );
  assert.deepEqual(loadRunManifest(run).devRoots, ['^AuditorFixture$']);
  fs.writeFileSync(
    path.join(run, 'run.json'),
    JSON.stringify({manifest_version: 1, rungs}),
  );
  assert.deepEqual(loadRunManifest(run).devRoots, []);
});
