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
 * Every `bin` entry of package.json starts with its `#!` line. A formatter or
 * lint autofix that moves the shebang below the license header (or turns it
 * into a `///usr/bin/env node` comment) leaves a file that no longer runs as
 * a command, and nothing else would notice before a release.
 *
 *   node scripts/check-bin-shebang.mjs
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath} from 'url';

const pkgDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(
  fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'),
);

test('every bin entry keeps its shebang on line 1', () => {
  const bins = Object.entries(pkg.bin ?? {});
  assert.ok(bins.length > 0);
  for (const [name, rel] of bins) {
    const text = fs.readFileSync(path.join(pkgDir, rel), 'utf8');
    assert.match(text.split('\n')[0], /^#!\/usr\/bin\/env node\s*$/, name);
    assert.doesNotMatch(text, /^\/\/\/usr\/bin\/env/m, name);
  }
});
