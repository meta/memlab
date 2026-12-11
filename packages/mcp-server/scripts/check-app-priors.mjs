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
 * Unit tests for MEMLAB_NO_APP_PRIORS (app-priors.ts, dev-modules.ts).
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'app-priors.js'))) {
  console.error('check-app-priors: dist/ is missing; build first.');
  process.exit(1);
}
const {appPriorsEnabled, appPriorsNote} = await import(
  pathToFileURL(path.join(dist, 'app-priors.js')).href
);
const {classifyModuleName, debugShortcutReason, moduleProvenanceOf} =
  await import(pathToFileURL(path.join(dist, 'dev-modules.js')).href);

test('on by default; MEMLAB_NO_APP_PRIORS=1 turns them off', () => {
  delete process.env.MEMLAB_NO_APP_PRIORS;
  assert.equal(appPriorsEnabled(), true);
  assert.equal(appPriorsNote(), null);
  process.env.MEMLAB_NO_APP_PRIORS = '1';
  assert.equal(appPriorsEnabled(), false);
  assert.match(appPriorsNote(), /App priors are OFF/);
  delete process.env.MEMLAB_NO_APP_PRIORS;
});

test('app module patterns come from the environment, only with the priors on', () => {
  delete process.env.MEMLAB_NO_APP_PRIORS;
  delete process.env.MEMLAB_APP_DEV_MODULE_PATTERN;
  delete process.env.MEMLAB_APP_GATED_MODULE_PATTERN;
  // No app's module names are built in.
  assert.equal(classifyModuleName('AppDevToolsPanel').dev, false);
  assert.notEqual(classifyModuleName('AppAuditorInst').gated, true);
  process.env.MEMLAB_APP_DEV_MODULE_PATTERN = '^AppDevTools';
  process.env.MEMLAB_APP_GATED_MODULE_PATTERN = '^AppAuditor';
  assert.equal(classifyModuleName('AppDevToolsPanel').dev, true);
  assert.match(
    classifyModuleName('AppDevToolsPanel').why,
    /MEMLAB_APP_DEV_MODULE_PATTERN/,
  );
  assert.equal(classifyModuleName('AppAuditorInst').gated, true);
  process.env.MEMLAB_NO_APP_PRIORS = '1';
  assert.equal(classifyModuleName('AppDevToolsPanel').dev, false);
  assert.notEqual(classifyModuleName('AppAuditorInst').gated, true);
  // Generic rules still apply.
  assert.equal(classifyModuleName('ReactDevToolsBackend').dev, true);
  assert.equal(classifyModuleName('SomeDebugConsole').gated, true);
  // A malformed pattern is ignored.
  delete process.env.MEMLAB_NO_APP_PRIORS;
  process.env.MEMLAB_APP_DEV_MODULE_PATTERN = '(';
  assert.equal(classifyModuleName('AppDevToolsPanel').dev, false);
  delete process.env.MEMLAB_APP_DEV_MODULE_PATTERN;
  delete process.env.MEMLAB_APP_GATED_MODULE_PATTERN;
});

/** A fake node with `refs` ([edge name, target, edge type]) and a path edge. */
function fakeNode(name, type, refs = [], pathEdge = null) {
  const references = refs.map(([n, to, t]) => ({
    name_or_index: n,
    toNode: to,
    type: t ?? 'property',
  }));
  return {
    id: 10,
    name,
    type,
    references,
    edge_count: references.length,
    forEachReference: cb => {
      for (const e of references) if (cb(e)?.stop) return;
    },
    pathEdge,
    hasPathEdge: pathEdge != null,
  };
}

test("a debug overlay's shortcut layer is flag-gated, not production", () => {
  const cb = fakeNode('onKey', 'closure');
  const registry = fakeNode('KeyboardShortcuts', 'object');
  const layer = fakeNode(
    'Object',
    'object',
    ['d', 'e', 'f', 'm', 'p', 'LEFT', 'RIGHT'].map(k => [k, cb]),
    {name_or_index: '_tokenLayers', fromNode: registry, type: 'property'},
  );
  assert.match(debugShortcutReason(layer), /debug overlay shortcuts/);
  assert.equal(moduleProvenanceOf(layer).prodReachable, 'gated');
  // The same keys under another registry say nothing.
  const other = fakeNode(
    'Object',
    'object',
    ['d', 'e', 'f', 'm', 'p', 'LEFT', 'RIGHT'].map(k => [k, cb]),
    {name_or_index: 'bindings', fromNode: registry, type: 'property'},
  );
  assert.equal(debugShortcutReason(other), null);
  // A token whose callback is the overlay's own closure.
  const token = fakeNode('Object', 'object', [
    ['callback', fakeNode('VideoDebugOverlay', 'closure')],
  ]);
  assert.match(debugShortcutReason(token), /VideoDebugOverlay/);
});

test("only the node's own overlay callback marks it, not a holder's", () => {
  const overlay = fakeNode('toggleVideoDebugOverlay', 'closure');
  const holder = fakeNode('PlayerState', 'object', [['onToggle', overlay]]);
  const mid = fakeNode('Object', 'object', [], {
    name_or_index: 'items',
    fromNode: holder,
    type: 'property',
  });
  const leaked = fakeNode('Object', 'object', [], {
    name_or_index: '0',
    fromNode: mid,
    type: 'element',
  });
  assert.notEqual(moduleProvenanceOf(leaked).prodReachable, 'gated');
  assert.notEqual(moduleProvenanceOf(mid).prodReachable, 'gated');
  // A non-property edge to the closure is not a callback.
  const context = fakeNode('system / Context', 'hidden', [
    ['overlay', overlay, 'context'],
  ]);
  assert.equal(debugShortcutReason(context), null);
});

test('a node with far more edges than a shortcut layer is not scanned', () => {
  const big = {
    ...fakeNode('Array', 'object'),
    edge_count: 100000,
    get references() {
      throw new Error('materialized every edge');
    },
    forEachReference() {
      throw new Error('scanned every edge');
    },
  };
  assert.equal(debugShortcutReason(big), null);
});
