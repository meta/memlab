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
 * `classifyRetainerRoot` (utils.ts), the note `memlab_retainer_trace` puts
 * under a path rooted on a direct property of the page global: a path through
 * a module-registry global (`__d`, Haste's and Metro's module define) gets no
 * note, a scaffolding-like global still gets the warning, and
 * `MEMLAB_MODULE_REGISTRY_GLOBALS` adds a bundler's own names.
 *
 *   npm run build-pkg && node scripts/check-retainer-root.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const {classifyRetainerRoot} = await import(
  pathToFileURL(path.join(dist, 'utils.js')).href
);

const rootedAt = edgeName => [
  {
    node: {name: 'Window [JSGlobalObject]'},
    edgeName,
    edgeType: 'property',
  },
  {node: {name: 'Object'}, edgeName: 'modulesMap', edgeType: 'property'},
  {node: {name: 'Map'}},
];

test('a path through the module define is not called scaffolding', () => {
  for (const name of ['__d', '__r', 'require']) {
    assert.equal(classifyRetainerRoot(rootedAt(name)), null, name);
  }
});

test('a scaffolding-like global still gets the warning', () => {
  assert.match(
    classifyRetainerRoot(rootedAt('__stats')) ?? '',
    /`__stats` looks like debug or test scaffolding/,
  );
  assert.match(
    classifyRetainerRoot(rootedAt('appStore')) ?? '',
    /DIRECT property of the page global \(`appStore`\)/,
  );
});

test('MEMLAB_MODULE_REGISTRY_GLOBALS adds a bundler define', () => {
  const before = process.env.MEMLAB_MODULE_REGISTRY_GLOBALS;
  process.env.MEMLAB_MODULE_REGISTRY_GLOBALS = ' parcelRequire1a2b , other';
  try {
    assert.equal(classifyRetainerRoot(rootedAt('parcelRequire1a2b')), null);
    assert.notEqual(classifyRetainerRoot(rootedAt('__stats')), null);
    process.env.MEMLAB_MODULE_REGISTRY_GLOBALS = 'parcelRequire1a2b,';
    assert.notEqual(classifyRetainerRoot(rootedAt('')), null);
    delete process.env.MEMLAB_MODULE_REGISTRY_GLOBALS;
    assert.notEqual(classifyRetainerRoot(rootedAt('')), null);
  } finally {
    if (before == null) delete process.env.MEMLAB_MODULE_REGISTRY_GLOBALS;
    else process.env.MEMLAB_MODULE_REGISTRY_GLOBALS = before;
  }
});
