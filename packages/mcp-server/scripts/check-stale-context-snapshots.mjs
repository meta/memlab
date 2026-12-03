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
 * Unit tests for `memlab_stale_context_snapshots`
 * (tools/stale-context-snapshots.ts): a context consumer fiber whose
 * `dependencies.firstContext.memoizedValue` is not what its nearest provider
 * supplies now is reported, with the bytes only that snapshot retains; a
 * consumer that read the current value, and one with no provider that read
 * the default, are not.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/. The snapshot is a real heap snapshot of this
 * process holding a fiber tree in React's field layout.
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
if (!fs.existsSync(path.join(dist, 'tools', 'stale-context-snapshots.js'))) {
  console.error(
    'check-stale-context-snapshots: dist/tools/stale-context-snapshots.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {scanStaleContexts, registerStaleContextSnapshots} = await load(
  'tools/stale-context-snapshots.js',
);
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

class OldMenusFixture extends Map {}
class CurrentMenusFixture extends Map {}

/**
 * A context value in its own scope: closures of one function share a
 * context, so building both values in one scope would let the current value's
 * closure keep the old Map alive.
 */
function menuValue(MapClass, n) {
  const openMenus = new MapClass();
  for (let i = 0; i < n; i++) openMenus.set(i, {pad: `${i}`.repeat(64)});
  return {openMenus, close: () => openMenus.clear()};
}

function fiber(fields) {
  return {
    tag: 0,
    key: null,
    elementType: null,
    type: null,
    stateNode: null,
    return: null,
    child: null,
    sibling: null,
    memoizedProps: {},
    memoizedState: null,
    dependencies: null,
    alternate: null,
    ...fields,
  };
}

/**
 * Root -> provider(MenuFixtureContext, value: current) -> two consumers:
 * StaleMenuFixture read an older value (only it holds the old Map and its
 * closure), FreshMenuFixture read the current one. A third consumer of a
 * context with no provider read the default.
 */
function buildTree() {
  const def = {openMenus: null};
  const context = {
    $$typeof: Symbol.for('react.context'),
    _currentValue: def,
    _currentValue2: def,
    Provider: null,
    Consumer: null,
    displayName: 'MenuFixtureContext',
  };
  const other = {
    $$typeof: Symbol.for('react.context'),
    _currentValue: {theme: 'x'},
    _currentValue2: null,
    Provider: null,
    Consumer: null,
    displayName: 'ThemeFixtureContext',
  };
  const oldValue = menuValue(OldMenusFixture, 40);
  const current = menuValue(CurrentMenusFixture, 0);
  const StaleMenuFixture = function StaleMenuFixture() {};
  const FreshMenuFixture = function FreshMenuFixture() {};
  const ThemedFixture = function ThemedFixture() {};
  const root = fiber({tag: 3, elementType: null});
  const provider = fiber({
    tag: 10,
    type: context,
    elementType: context,
    memoizedProps: {value: current, children: null},
    return: root,
  });
  const stale = fiber({
    elementType: StaleMenuFixture,
    type: StaleMenuFixture,
    return: provider,
    dependencies: {
      lanes: 0,
      firstContext: {context, memoizedValue: oldValue, next: null},
    },
  });
  const fresh = fiber({
    elementType: FreshMenuFixture,
    type: FreshMenuFixture,
    return: provider,
    dependencies: {
      lanes: 0,
      firstContext: {context, memoizedValue: current, next: null},
    },
  });
  const themed = fiber({
    elementType: ThemedFixture,
    type: ThemedFixture,
    return: root,
    dependencies: {
      lanes: 0,
      firstContext: {
        context: other,
        memoizedValue: other._currentValue,
        next: null,
      },
    },
  });
  root.child = provider;
  provider.child = stale;
  stale.sibling = fresh;
  provider.sibling = themed;
  return {containerInfo: {}, current: root, pendingLanes: 0};
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-context-'));
globalThis.__fixtureFiberRoot = buildTree();
const file = v8.writeHeapSnapshot(path.join(dir, 'tree.heapsnapshot'));
delete globalThis.__fixtureFiberRoot;

test('only the consumer holding an old provider value is stale', async () => {
  await withSnapshotAt(file, snap => {
    const scan = scanStaleContexts(snap);
    const names = scan.hits.map(
      h =>
        h.fiber.references.find(e => e.name_or_index === 'elementType')?.toNode
          .name,
    );
    assert.deepEqual(names, ['StaleMenuFixture']);
    const [hit] = scan.hits;
    assert.equal(hit.fromProvider, true);
    assert.equal(hit.mounted, true);
    assert.ok(hit.onlyBytes > 40 * 64, `onlyBytes ${hit.onlyBytes}`);
    assert.ok(scan.consumers >= 3);
  });
});

test('the tool groups by context and consumer with the retained bytes', async () => {
  const run = handlerOf(registerStaleContextSnapshots);
  await withSnapshotAt(file, async () => {
    const text = textOf(await run({limit: 10, min_bytes: 0}));
    assert.match(text, /\*\*1 read\(s\) hold a value other than/);
    const row = text.split('\n').find(l => l.includes('MenuFixtureContext'));
    assert.ok(row, text);
    assert.match(row, /StaleMenuFixture/);
    assert.match(row, /\|\s*1 \(1\)\s*\|/);
    assert.doesNotMatch(text, /FreshMenuFixture|ThemedFixture/);
    const hidden = textOf(await run({limit: 10, min_bytes: 10_000_000}));
    assert.match(hidden, /No stale context snapshot above the threshold/);
  });
});

/**
 * The provider's alternate still holds the value from before its last change
 * (React 19 shape), a `<Ctx.Consumer>` fiber sits between a provider and a
 * stale consumer, and a React 18 tree types its provider with
 * `context.Provider` and its consumer fiber with the context itself.
 */
function buildAltTree() {
  const context = {
    $$typeof: Symbol.for('react.context'),
    _currentValue: null,
    _currentValue2: null,
    Provider: null,
    Consumer: null,
    displayName: 'AltFixtureContext',
  };
  context.Provider = context;
  const consumerType = {
    $$typeof: Symbol.for('react.consumer'),
    _context: context,
  };
  context.Consumer = consumerType;
  const legacy = {
    $$typeof: Symbol.for('react.context'),
    _currentValue: null,
    _currentValue2: null,
    Provider: null,
    Consumer: null,
    displayName: 'LegacyFixtureContext',
  };
  legacy.Provider = {$$typeof: Symbol.for('react.provider'), _context: legacy};
  legacy.Consumer = legacy;
  const oldValue = menuValue(OldMenusFixture, 30);
  const current = menuValue(CurrentMenusFixture, 0);
  const oldLegacy = menuValue(OldMenusFixture, 20);
  const currentLegacy = menuValue(CurrentMenusFixture, 0);
  const components = {
    AltStaleFixture: function AltStaleFixture() {},
    BelowConsumerFixture: function BelowConsumerFixture() {},
    AltFreshFixture: function AltFreshFixture() {},
    LegacyStaleFixture: function LegacyStaleFixture() {},
    LegacyFreshFixture: function LegacyFreshFixture() {},
  };
  const named = name => ({
    type: components[name],
    elementType: components[name],
  });
  const reads = (ctx, value) => ({
    lanes: 0,
    firstContext: {context: ctx, memoizedValue: value, next: null},
  });
  const root = fiber({tag: 3});
  const provider = fiber({
    tag: 10,
    type: context,
    elementType: context,
    memoizedProps: {value: current, children: null},
    return: root,
  });
  provider.alternate = fiber({
    tag: 10,
    type: context,
    elementType: context,
    memoizedProps: {value: oldValue, children: null},
    return: root,
    alternate: provider,
  });
  const altStale = fiber({
    ...named('AltStaleFixture'),
    return: provider,
    dependencies: reads(context, oldValue),
  });
  const consumer = fiber({
    tag: 9,
    type: consumerType,
    elementType: consumerType,
    memoizedProps: {children: () => null},
    return: provider,
  });
  const below = fiber({
    ...named('BelowConsumerFixture'),
    return: consumer,
    dependencies: reads(context, oldValue),
  });
  const altFresh = fiber({
    ...named('AltFreshFixture'),
    return: consumer,
    dependencies: reads(context, current),
  });
  const legacyProvider = fiber({
    tag: 10,
    type: legacy.Provider,
    elementType: legacy.Provider,
    memoizedProps: {value: currentLegacy, children: null},
    return: root,
  });
  const legacyConsumer = fiber({
    tag: 9,
    type: legacy,
    elementType: legacy,
    memoizedProps: {children: () => null},
    return: legacyProvider,
  });
  const legacyStale = fiber({
    ...named('LegacyStaleFixture'),
    return: legacyConsumer,
    dependencies: reads(legacy, oldLegacy),
  });
  const legacyFresh = fiber({
    ...named('LegacyFreshFixture'),
    return: legacyConsumer,
    dependencies: reads(legacy, currentLegacy),
  });
  root.child = provider;
  provider.child = altStale;
  altStale.sibling = consumer;
  consumer.child = below;
  below.sibling = altFresh;
  provider.sibling = legacyProvider;
  legacyProvider.child = legacyConsumer;
  legacyConsumer.child = legacyStale;
  legacyStale.sibling = legacyFresh;
  return {containerInfo: {}, current: root, pendingLanes: 0};
}

globalThis.__fixtureFiberRoot = buildAltTree();
const altFile = v8.writeHeapSnapshot(path.join(dir, 'alt.heapsnapshot'));
delete globalThis.__fixtureFiberRoot;

const hitNames = scan =>
  scan.hits
    .map(
      h =>
        h.fiber.references.find(e => e.name_or_index === 'elementType')?.toNode
          .name,
    )
    .sort();

test("the provider's alternate and a Consumer fiber do not hide a stale read", async () => {
  await withSnapshotAt(altFile, snap => {
    const scan = scanStaleContexts(snap);
    assert.deepEqual(hitNames(scan), [
      'AltStaleFixture',
      'BelowConsumerFixture',
      'LegacyStaleFixture',
    ]);
    assert.ok(scan.hits.every(h => h.fromProvider));
    assert.equal(scan.unreadable, 0);
  });
});

test('snapshot reads the named file, not the active snapshot', async () => {
  const run = handlerOf(registerStaleContextSnapshots);
  await withSnapshotAt(file, async () => {
    const text = textOf(
      await run({snapshot: altFile, limit: 10, min_bytes: 0}),
    );
    assert.match(text, /\*\*3 read\(s\) hold a value other than/);
    assert.match(text, /AltStaleFixture/);
    assert.doesNotMatch(text, /StaleMenuFixture/);
  });
});
