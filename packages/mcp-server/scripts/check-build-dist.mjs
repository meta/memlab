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

test('a checkout next to dev-setup-mcp.sh links the dependencies itself', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-build-setup-'));
  const pkg = path.join(root, 'packages', 'mcp-server');
  fs.mkdirSync(path.join(pkg, 'scripts'), {recursive: true});
  fs.copyFileSync(
    path.join(here, 'build-dist.sh'),
    path.join(pkg, 'scripts', 'build-dist.sh'),
  );
  fs.mkdirSync(path.join(root, 'scripts', 'fb-internal'), {recursive: true});
  fs.copyFileSync(
    path.join(here, '..', '..', '..', 'scripts', 'fb-internal', 'dev-setup-mcp.sh'),
    path.join(root, 'scripts', 'fb-internal', 'dev-setup-mcp.sh'),
  );
  const install = path.join(root, 'install');
  for (const dep of ['@types/node', 'zod', '@modelcontextprotocol/sdk'])
    fs.mkdirSync(path.join(install, 'node_modules', dep), {recursive: true});
  const env = {...process.env, MEMLAB_MCP_INSTALL_DIR: install};
  delete env.MEMLAB_TSC;
  const out = path.join(root, 'out');
  const build = () =>
    spawnSync(
      'bash',
      [path.join(pkg, 'scripts', 'build-dist.sh'), '--out', out],
      {env, encoding: 'utf8'},
    );

  // The install dir lacks acorn and typescript: nothing is linked, and the
  // build stops with the command to run, as before.
  const lacking = build();
  assert.equal(lacking.status, 1, lacking.stderr);
  assert.match(lacking.stderr, /dev-setup-mcp\.sh could not link them/);
  assert.match(
    lacking.stderr,
    /Not resolvable from .*: @types\/node zod @modelcontextprotocol\/sdk acorn typescript$/m,
  );
  assert.equal(fs.existsSync(path.join(pkg, 'node_modules', 'zod')), false);

  fs.mkdirSync(path.join(install, 'node_modules', 'acorn'));
  const tsc = path.join(install, 'node_modules', 'typescript', 'bin', 'tsc');
  fs.mkdirSync(path.dirname(tsc), {recursive: true});
  fs.writeFileSync(tsc, '#!/usr/bin/env node\nconsole.log("Version 0.0.0");\n');
  fs.chmodSync(tsc, 0o755);
  const linked = build();
  assert.equal(linked.status, 0, linked.stdout + linked.stderr);
  assert.match(linked.stderr, /linking them from /);
  assert.match(linked.stdout, /using .*node_modules\/typescript\/bin\/tsc/);
  for (const dep of ['typescript', '@types', 'zod', 'acorn'])
    assert.ok(fs.lstatSync(path.join(pkg, 'node_modules', dep)).isSymbolicLink(), dep);

  // Linked once, the next build finds them and runs no setup.
  const again = build();
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stderr, /linking them/);
  fs.rmSync(root, {recursive: true, force: true});
});

test('--out builds the same files elsewhere and leaves dist/ alone', () => {
  const script = path.join(here, 'build-dist.sh');
  const dist = path.join(here, '..', 'dist');
  for (const args of [['--out'], ['--out', dist], ['--outt', '/tmp/x']]) {
    const run = spawnSync('bash', [script, ...args], {encoding: 'utf8'});
    assert.equal(run.status, 1, `${args.join(' ')}: ${run.stdout}`);
  }
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-build-out-'));
  const entry = path.join(dist, 'index.js');
  const before = fs.statSync(entry).mtimeMs;
  const run = spawnSync('bash', [script, '--out', out], {encoding: 'utf8'});
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /dist\/ is untouched/);
  assert.equal(fs.statSync(entry).mtimeMs, before);
  const lines = fs.readFileSync(path.join(out, 'index.js'), 'utf8').split('\n');
  assert.match(lines[0], /^#!/);
  assert.equal(lines[1], '/* @generated */');
  assert.equal(
    fs.readdirSync(out, {recursive: true}).some(f => f.endsWith('.map')),
    false,
  );
  fs.rmSync(out, {recursive: true, force: true});
});
