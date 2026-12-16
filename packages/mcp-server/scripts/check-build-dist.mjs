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
 * `scripts/build-dist.sh` in a checkout without the build's dependencies
 * names each missing one and prints the exact command that links them from
 * the plugin install dir, instead of failing inside tsc.
 *
 *   node scripts/check-build-dist.mjs
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import {spawnSync} from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));

test('missing build dependencies are named, with a link command that works', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-build-dist-'));
  const pkg = path.join(root, 'pkg');
  fs.mkdirSync(path.join(pkg, 'scripts'), {recursive: true});
  fs.copyFileSync(
    path.join(here, 'build-dist.sh'),
    path.join(pkg, 'scripts', 'build-dist.sh'),
  );
  const install = path.join(root, 'install');
  for (const dep of [
    'typescript/bin',
    '@types/node',
    'zod',
    '@modelcontextprotocol/sdk',
    'acorn',
  ])
    fs.mkdirSync(path.join(install, 'node_modules', dep), {recursive: true});
  const env = {...process.env, MEMLAB_MCP_INSTALL_DIR: install};
  delete env.MEMLAB_TSC;
  const build = () =>
    spawnSync('bash', [path.join(pkg, 'scripts', 'build-dist.sh')], {
      env,
      encoding: 'utf8',
    });

  const first = build();
  assert.equal(first.status, 1, first.stderr);
  assert.match(
    first.stderr,
    /Not resolvable from .*: @types\/node zod @modelcontextprotocol\/sdk acorn typescript/,
  );
  const link = first.stderr
    .split('\n')
    .find(l => l.trim().startsWith('mkdir -p'));
  assert.ok(link, first.stderr);
  const linked = spawnSync('bash', ['-c', link], {encoding: 'utf8'});
  assert.equal(linked.status, 0, linked.stderr);
  for (const dep of [
    'typescript',
    '@types',
    'zod',
    '@modelcontextprotocol',
    'acorn',
  ])
    assert.ok(fs.existsSync(path.join(pkg, 'node_modules', dep)), dep);

  const second = build();
  assert.doesNotMatch(second.stderr, /Not resolvable/);

  env.MEMLAB_TSC = '/nonexistent/tsc';
  fs.rmSync(path.join(pkg, 'node_modules', 'typescript'));
  fs.rmSync(path.join(pkg, 'node_modules', '@types'));
  const third = build();
  assert.match(third.stderr, /Not resolvable from .*: @types\/node$/m);
  fs.rmSync(root, {recursive: true, force: true});
});
