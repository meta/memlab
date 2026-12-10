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
 * The load warning for one object retaining 30%+ of the heap
 * (tools/load-snapshot.ts quickDiagnosis) names where it hangs on its
 * shortest path: the Map key it is the value of and the property holding the
 * Map (holder-label.ts namedHolderPath), since a minified class name such as
 * `c` names nothing.
 *
 *   npm run build-pkg && node scripts/check-load-holder.mjs
 *
 * Runs against the BUILT dist/, on a heap snapshot of this process.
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
if (!fs.existsSync(path.join(dist, 'holder-label.js'))) {
  console.error('check-load-holder: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {quickDiagnosis} = await load('tools/load-snapshot.js');
const {namedHolderPath} = await load('holder-label.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-holder-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

// A minified-looking class holding a 16 MB double array, the value of one
// entry of a Map held by a registry object.
class c {
  constructor() {
    this.d = new Array(2_000_000).fill(1.5);
  }
}
class TtlRegistryFixture {
  constructor() {
    this.entries = new Map([
      ['small', {}],
      ['parsed_zip', new c()],
    ]);
  }
}
// A cache whose own field is named `map`, as V8 names a storage link.
class c2 {
  constructor() {
    this.d = new Array(1000).fill(2.5);
  }
}
class MapFieldFixture {
  constructor() {
    this.map = new Map([['parsed_tar', new c2()]]);
  }
}
const registry = new TtlRegistryFixture();
globalThis.__loadHolderFixture = registry;
globalThis.__mapFieldFixture = new MapFieldFixture();
// A timer's closure reaches the registry too, so the global object does not
// dominate it and the warning names an object below the global.
const second = setInterval(() => registry.entries.get('parsed_zip'), 1e9);
const file = v8.writeHeapSnapshot(path.join(dir, 'holder.heapsnapshot'));
clearInterval(second);
delete globalThis.__loadHolderFixture;
delete globalThis.__mapFieldFixture;

test('namedHolderPath names the Map key and the property holding the Map', async () => {
  await withSnapshotAt(file, async snap => {
    let value = null;
    snap.nodes.forEach(n => {
      if (value == null && n.name === 'c' && n.type === 'object') value = n;
    });
    assert.ok(value != null);
    assert.match(
      namedHolderPath(value) ?? '',
      /TtlRegistryFixture\.entries → \["parsed_zip"\]$/,
    );
  });
});

test('a field the program named `map` is a named hop', async () => {
  await withSnapshotAt(file, async snap => {
    let value = null;
    snap.nodes.forEach(n => {
      if (value == null && n.name === 'c2' && n.type === 'object') value = n;
    });
    assert.ok(value != null);
    assert.match(
      namedHolderPath(value) ?? '',
      /MapFieldFixture\.map → \["parsed_tar"\]$/,
    );
  });
});

test('the dominant-retainer warning says where the object is held', async () => {
  await withSnapshotAt(file, async snap => {
    let total = 0;
    snap.nodes.forEach(n => {
      total += n.self_size;
    });
    const {warnings} = quickDiagnosis(snap, total);
    const line = warnings.find(w => /retains .*% of heap/.test(w));
    assert.ok(line != null, warnings.join('\n'));
    assert.match(
      line,
      /^⚠ @\d+ \S+ \(object\) retains [\d.]+ MB \(\d+% of heap\), held via \S/,
      line,
    );
  });
});

test('a node held through storage only has no named path', async () => {
  await withSnapshotAt(file, async snap => {
    let root = null;
    snap.nodes.forEach(n => {
      if (root == null && n.id <= 3) root = n;
    });
    assert.equal(namedHolderPath(root), null);
  });
});
