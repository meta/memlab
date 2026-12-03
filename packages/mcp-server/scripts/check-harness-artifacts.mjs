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
 * Unit tests for harness-wrapper and dev-module classification
 * (harness-marks.ts, dev-edges.ts `devModuleNodes`, tools/dev-artifacts.ts
 * `collectDevRoots`, heap-families.ts path labels, heap-budget.ts and its
 * `helpers.isArtifact`): the
 * measurement harness's injected timer wrappers and a devtools module found
 * only by its registry record count as Dev/automation-retained, while the app
 * function a wrapper passes through to stays app memory.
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
if (!fs.existsSync(path.join(dist, 'harness-marks.js'))) {
  console.error(
    'check-harness-artifacts: dist/harness-marks.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {harnessWrappers, asHarnessWrapper} = await load('harness-marks.js');
const {collectDevRoots, computeReachableWithoutDevRoots, hasDevSignal} =
  await load('tools/dev-artifacts.js');
const {devModuleNodes} = await load('dev-edges.js');
const {cachedPathLabeler, ownerLabelKind} = await load('heap-families.js');
const {computeHeapBudget, artifactFamilyOf} = await load('heap-budget.js');
const {runEval} = await load('tools/eval.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const {registerRetentionWindows} = await load('tools/retention-windows.js');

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

class AppTimerRegistryFixture extends Set {}
class DevMetricsFixture extends Map {}
class AppStoreFixture extends Map {}

/**
 * The page under test: the app wraps `setTimeout` with its own registry, the
 * harness wraps that (marked, as the leak-hunt sampler does) and wraps
 * `clearTimeout` unmarked from an evaluated snippet (the `{self, key, orig}`
 * shape). Two module records sit in an array registry, so their names are on
 * the records only: a devtools interop and an app store.
 */
function installPage() {
  const saved = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  (() => {
    const timers = new AppTimerRegistryFixture();
    const orig = globalThis.setTimeout;
    globalThis.setTimeout = function appSetTimeoutFixture(fn, ms) {
      const id = orig(fn, ms);
      timers.add({id});
      return id;
    };
  })();
  const wrap = (owner, name, key, self) => {
    const orig = owner[name];
    const f = function (...a) {
      try {
        key(this, a);
      } catch {}
      return orig.apply(self || this, a);
    };
    Object.defineProperty(f, '__memlabHarness', {value: true});
    Object.defineProperty(f, '__memlabOrig', {value: orig});
    owner[name] = f;
  };
  wrap(
    globalThis,
    'setTimeout',
    function harnessKeyFixture() {
      return 'timer.set';
    },
    globalThis,
  );
  // An unmarked wrapper with no script URL, as another harness would inject.
  (0, eval)(
    "(() => { const wrap = (owner, name, key, self) => { const orig = owner[name]; owner[name] = function (...a) { key(this, a); return orig.apply(self || this, a); }; }; wrap(globalThis, 'clearTimeout', () => 'timer.clear', globalThis); })()",
  );
  globalThis.__memlabWork = {c: {'timer.set': 1}};

  const record = (id, factory) => {
    const m = {exports: {}};
    factory(m);
    return {id, factory, exports: m.exports, defaultExport: m.exports};
  };
  globalThis.__fixtureModules = [
    record(
      'BrowserToolsFixtureInterop',
      [
        function (m) {
          const metrics = new DevMetricsFixture();
          for (let i = 0; i < 50; i++) metrics.set(i, {i, pad: 'x'.repeat(64)});
          m.exports.create = function () {
            return metrics;
          };
        },
      ][0],
    ),
    record(
      'AppFixtureStore',
      [
        function (m) {
          const store = new AppStoreFixture();
          store.set('k', {v: 1});
          m.exports.get = function () {
            return store;
          };
        },
      ][0],
    ),
  ];
  return () => {
    globalThis.setTimeout = saved.setTimeout;
    globalThis.clearTimeout = saved.clearTimeout;
    delete globalThis.__memlabWork;
    delete globalThis.__fixtureModules;
  };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-artifacts-'));
const restore = installPage();
const file = v8.writeHeapSnapshot(path.join(dir, 'page.heapsnapshot'));
restore();

function byClass(snap, name) {
  const out = [];
  snap.nodes.forEach(n => {
    if (n.name === name && n.type === 'object') out.push(n);
  });
  return out;
}

function closureNamed(snap, name) {
  let hit = null;
  snap.nodes.forEach(n => {
    if (n.type === 'closure' && n.name === name) hit = n;
  });
  return hit;
}

test('marked and shape-matched harness wrappers are found', async () => {
  await withSnapshotAt(file, snap => {
    const ws = [...harnessWrappers(snap).values()];
    const marked = ws.filter(w => w.by === 'marker');
    const shaped = ws.filter(w => w.by === 'shape');
    assert.ok(marked.length >= 1, 'the marked setTimeout wrapper');
    assert.ok(shaped.length >= 1, 'the unmarked {self, key, orig} wrapper');
    assert.equal(marked[0].orig?.name, 'appSetTimeoutFixture');
    // An ordinary app closure is not a wrapper.
    assert.equal(
      asHarnessWrapper(closureNamed(snap, 'appSetTimeoutFixture')),
      null,
    );
  });
});

test('wrapper scope is dev-only; the wrapped app function is not', async () => {
  await withSnapshotAt(file, snap => {
    const roots = collectDevRoots(snap);
    const cats = [...roots.categoryById.values()];
    assert.ok(cats.filter(c => c === 'harness').length >= 3);
    const reached = computeReachableWithoutDevRoots(snap, roots);
    const key = closureNamed(snap, 'harnessKeyFixture');
    assert.equal(reached[key.nodeIndex], 0, 'harness key fn is dev-only');
    const [timers] = byClass(snap, 'AppTimerRegistryFixture');
    assert.equal(reached[timers.nodeIndex], 1, 'app registry stays app');
    const app = closureNamed(snap, 'appSetTimeoutFixture');
    assert.equal(reached[app.nodeIndex], 1, 'wrapped app fn stays app');

    const off = computeReachableWithoutDevRoots(
      snap,
      collectDevRoots(snap, {harness: false}),
    );
    assert.equal(off[key.nodeIndex], 1, 'harness: false counts it as app');
  });
});

test('a devtools module found only by its record id is dev-only', async () => {
  await withSnapshotAt(file, snap => {
    const roots = collectDevRoots(snap, {harness: false});
    assert.ok(devModuleNodes(snap).size > 0);
    assert.ok(hasDevSignal(snap, roots));
    const reached = computeReachableWithoutDevRoots(snap, roots);
    const [dev] = byClass(snap, 'DevMetricsFixture');
    const [app] = byClass(snap, 'AppStoreFixture');
    assert.equal(reached[dev.nodeIndex], 0);
    assert.equal(reached[app.nodeIndex], 1);
    const budget = computeHeapBudget(snap);
    const asApp = computeHeapBudget(snap, {harness: false});
    assert.ok(budget.devOnly > asApp.devOnly, 'harness bytes are dev-only');
    assert.ok(asApp.devOnly > 0, 'the dev module is dev-only either way');
  });
});

test('path labels pass through wrappers and name harness state', async () => {
  await withSnapshotAt(file, snap => {
    const labeler = cachedPathLabeler(snap);
    const [timers] = byClass(snap, 'AppTimerRegistryFixture');
    const label = labeler.labelOf(timers);
    assert.ok(!label.includes('.orig'), label);
    assert.ok(!label.startsWith('harness:'), label);
    assert.equal(ownerLabelKind(label), null);
    const keyLabel = labeler.labelOf(closureNamed(snap, 'harnessKeyFixture'));
    assert.match(keyLabel, /^harness:/);
    assert.equal(ownerLabelKind(keyLabel), 'harness');
    assert.equal(
      ownerLabelKind('module:BrowserToolsFixtureInterop.create'),
      'dev',
    );
    assert.equal(ownerLabelKind('module:AppFixtureStore.get'), null);
  });
});

test('retention_windows does not list the global timer APIs', async () => {
  const run = handlerOf(registerRetentionWindows);
  await withSnapshotAt(file, async () => {
    const text = textOf(await run({limit: 200}));
    assert.ok(!/\| (setTimeout|clearTimeout) \|/.test(text), text);
  });
});

test('helpers.isArtifact names the family the budget files a node under', async () => {
  await withSnapshotAt(file, async snap => {
    const id = n => n.id;
    const [dev] = byClass(snap, 'DevMetricsFixture');
    const [store] = byClass(snap, 'AppStoreFixture');
    const [timers] = byClass(snap, 'AppTimerRegistryFixture');
    const key = closureNamed(snap, 'harnessKeyFixture');
    const app = closureNamed(snap, 'appSetTimeoutFixture');
    assert.equal(artifactFamilyOf(snap, dev), 'devEdge');
    assert.equal(artifactFamilyOf(snap, key), 'harness');
    assert.equal(artifactFamilyOf(snap, store), null);
    assert.equal(artifactFamilyOf(snap, timers), null);
    assert.equal(artifactFamilyOf(snap, app), null);
    assert.equal(
      artifactFamilyOf(snap, key, {harness: false}),
      null,
      'harness_as_app counts the wrapper state as app',
    );
    let value;
    const r = await runEval({
      code: `result = [${[dev, key, store, app].map(id).join(', ')}].map(x => helpers.isArtifact(x)).concat(helpers.isArtifact({id: ${key.id}}), helpers.isArtifact(1e12));`,
      onResult: x => {
        value = x;
      },
    });
    assert.ok(value != null, r.content?.[0]?.text?.slice(0, 600));
    assert.deepEqual(JSON.parse(JSON.stringify(value)), [
      'devEdge',
      'harness',
      null,
      null,
      'harness',
      null,
    ]);
  });
});
