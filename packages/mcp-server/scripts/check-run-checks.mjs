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
 * The unit-check runner (`npm run test-units`) runs every check-*.mjs that it
 * does not explicitly exclude, filters with --only/--fast/--slow, and reports
 * every failure rather than stopping at the first.
 *
 *   node scripts/check-run-checks.mjs
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import {execFileSync} from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath} from 'url';
import {
  EXCLUDED,
  SLOW,
  defaultInstallDir,
  discoverChecks,
  parseArgs,
  preflight,
  runAll,
  selectChecks,
} from './run-checks.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

test('every check-*.mjs runs unless it is excluded with a reason', () => {
  const all = fs.readdirSync(here).filter(f => /^check-.*\.mjs$/.test(f));
  const found = discoverChecks();
  assert.ok(found.includes('check-run-checks.mjs'));
  for (const f of all) assert.equal(found.includes(f), !(f in EXCLUDED), f);
  for (const [f, why] of Object.entries({...EXCLUDED, ...SLOW})) {
    assert.ok(all.includes(f), `${f} is listed but does not exist`);
    assert.ok(why.length > 0, `${f} has no reason`);
  }
  for (const f of Object.keys(SLOW)) assert.ok(!(f in EXCLUDED), f);
});

test('the opt-in and test-pkg checks stay out of test-units', () => {
  const found = discoverChecks();
  for (const f of [
    'check-huge-heap.mjs',
    'check-fixtures.mjs',
    'check-tool-docs.mjs',
    'check-tool-index.mjs',
    'check-version-sync.mjs',
  ])
    assert.ok(!found.includes(f), f);
});

test('the checks that take minutes are marked slow', () => {
  for (const f of ['check-settle-ladders.mjs', 'check-verdict-table.mjs'])
    assert.ok(f in SLOW, f);
});

test('--only, --fast and --slow select, and slow checks start first', () => {
  const slow = Object.keys(SLOW)[0];
  const checks = ['check-a.mjs', slow, 'check-b.mjs'];
  const names = argv =>
    selectChecks(parseArgs(argv), checks, [
      '/x/dist/t/__tests__/u.test.js',
    ]).map(j => j.name);
  const everything = names([]);
  assert.equal(everything[0], slow);
  assert.equal(everything.length, 4);
  assert.deepEqual(names(['--only', 'check-b']), ['check-b.mjs']);
  assert.ok(!names(['--fast']).includes(slow));
  assert.deepEqual(names(['--slow']), [slow]);
});

test('bad arguments are refused', () => {
  assert.throws(() => parseArgs(['--fast', '--slow']), /exclude each other/);
  assert.throws(() => parseArgs(['--jobs', '0']), /positive integer/);
  assert.throws(() => parseArgs(['--only']), /needs a value/);
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
  assert.equal(parseArgs(['--jobs', '3']).jobs, 3);
});

test('every failure is reported, and a hung check times out', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-run-checks-'));
  const scripts = {
    'fail-1.mjs': 'process.exit(3);',
    'pass.mjs': '',
    'fail-2.mjs': 'throw new Error("boom");',
    'hang.mjs': 'setInterval(() => {}, 1000);',
  };
  for (const [f, body] of Object.entries(scripts))
    fs.writeFileSync(path.join(dir, f), body);
  const lines = [];
  const results = await runAll(
    Object.keys(scripts).map(f => ({name: f, args: [f]})),
    {jobs: 4, timeout: 2, cwd: dir, log: l => lines.push(l)},
  );
  const status = Object.fromEntries(results.map(r => [r.name, r]));
  assert.equal(status['pass.mjs'].ok, true);
  assert.equal(status['fail-1.mjs'].code, 3);
  assert.match(status['fail-2.mjs'].output, /boom/);
  assert.equal(status['hang.mjs'].timedOut, true);
  assert.equal(results.filter(r => !r.ok).length, 3);
  assert.equal(lines.length, 4);
  fs.rmSync(dir, {recursive: true, force: true});
});

test('a check that cannot start is a failure, not a crash', async () => {
  const lines = [];
  const missing = path.join(
    os.tmpdir(),
    `memlab-run-checks-gone-${process.pid}`,
  );
  const [r] = await runAll([{name: 'gone.mjs', args: ['gone.mjs']}], {
    jobs: 1,
    timeout: 5,
    cwd: missing,
    log: l => lines.push(l),
  });
  assert.equal(r.ok, false);
  assert.match(r.output, /ENOENT/);
  assert.equal(lines.length, 1);
});

test('a spawn that throws is one failed check, and the others still run', async () => {
  const lines = [];
  // A NUL byte in an argument makes spawn throw synchronously.
  const results = await runAll(
    [
      {name: 'bad.mjs', args: ['bad\0.mjs']},
      {name: 'version', args: ['--version']},
    ],
    {jobs: 2, timeout: 5, cwd: here, log: l => lines.push(l)},
  );
  const status = Object.fromEntries(results.map(r => [r.name, r]));
  assert.equal(status['bad.mjs'].ok, false);
  assert.match(status['bad.mjs'].output, /run-checks: /);
  assert.equal(status.version.ok, true);
  assert.equal(lines.length, 2);
});

test('the timeout holds when a check leaves a process holding its output', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-run-checks-'));
  const pidFile = path.join(dir, 'grandchild.pid');
  fs.writeFileSync(
    path.join(dir, 'spawner.mjs'),
    `import {spawn} from 'child_process';
import fs from 'fs';
const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'inherit',
});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
setInterval(() => {}, 1000);`,
  );
  const started = Date.now();
  const [r] = await runAll([{name: 'spawner.mjs', args: ['spawner.mjs']}], {
    jobs: 1,
    timeout: 2,
    cwd: dir,
    log: () => {},
  });
  try {
    process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
  } catch {}
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 10_000);
  fs.rmSync(dir, {recursive: true, force: true});
});

test('a setup no check can run in stops the run with one message', () => {
  // A quote in the path must survive the printed shell commands.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memlab-preflight-it's-"));
  const pkg = path.join(root, 'pkg');
  const install = path.join(root, 'install');
  const mkdir = (...p) => fs.mkdirSync(path.join(...p), {recursive: true});
  mkdir(pkg);
  fs.writeFileSync(path.join(pkg, 'package.json'), '{}');
  assert.match(preflight(pkg, install), /dist\/ is not built/);

  mkdir(pkg, 'dist');
  fs.writeFileSync(path.join(pkg, 'dist', 'index.js'), '');
  for (const dep of [
    'zod',
    '@modelcontextprotocol/sdk',
    'acorn',
    'preflight-only-dep',
  ]) {
    mkdir(install, 'node_modules', dep);
    fs.writeFileSync(
      path.join(install, 'node_modules', dep, 'package.json'),
      '{}',
    );
  }
  // A partial install: the scope dir is real and lacks the package.
  mkdir(pkg, 'node_modules', '@modelcontextprotocol', 'other');
  // A broken package: its directory is real and empty.
  mkdir(pkg, 'node_modules', 'zod');
  const unlinked = preflight(pkg, install);
  assert.match(
    unlinked,
    /Not resolvable from .*: zod @modelcontextprotocol\/sdk acorn\./,
  );
  assert.match(unlinked, /ln -s '[^\n]*\/@modelcontextprotocol\/sdk' /);

  const link = unlinked.split('\n').find(l => l.trim().startsWith('mkdir -p'));
  execFileSync('bash', ['-c', link]);
  for (const dep of ['zod', '@modelcontextprotocol/sdk', 'acorn']) {
    const p = path.join(pkg, 'node_modules', dep);
    assert.ok(fs.lstatSync(p).isSymbolicLink(), dep);
  }
  assert.ok(!fs.existsSync(path.join(pkg, 'node_modules', 'zod', 'zod')));
  assert.ok(
    fs.existsSync(
      path.join(pkg, 'node_modules', '@modelcontextprotocol', 'other'),
    ),
  );
  const core = path.join(pkg, 'node_modules', '@memlab', 'core');
  mkdir(core);
  fs.writeFileSync(
    path.join(core, 'index.js'),
    "require('preflight-only-dep');",
  );
  const noCoreDep = preflight(pkg, install);
  assert.match(
    noCoreDep,
    /@memlab\/core does not load: it cannot find 'preflight-only-dep'/,
  );
  assert.match(
    noCoreDep,
    /NODE_PATH='.*install\/node_modules' node scripts\/run-checks\.mjs/,
  );

  // A package the install dir has only partly (no package.json) is not
  // offered as a link.
  const pkg2 = path.join(root, 'pkg2');
  mkdir(pkg2, 'dist');
  fs.writeFileSync(path.join(pkg2, 'package.json'), '{}');
  fs.writeFileSync(path.join(pkg2, 'dist', 'index.js'), '');
  const install2 = path.join(root, 'install2');
  mkdir(install2, 'node_modules', 'zod');
  for (const dep of ['@modelcontextprotocol/sdk', 'acorn']) {
    mkdir(install2, 'node_modules', dep);
    fs.writeFileSync(
      path.join(install2, 'node_modules', dep, 'package.json'),
      '{}',
    );
  }
  const partial = preflight(pkg2, install2);
  assert.match(partial, /install2 lacks zod too\./);
  assert.doesNotMatch(partial, /node_modules\/zod/);
  assert.match(partial, /ln -s '[^\n]*install2\/node_modules\/acorn'/);
  assert.doesNotMatch(preflight(pkg, null), /NODE_PATH=/);

  fs.writeFileSync(path.join(core, 'index.js'), 'module.exports = {};');
  assert.equal(preflight(pkg, install), null);
  fs.rmSync(root, {recursive: true, force: true});
});

test('no install dir hint when the user has no passwd entry', () => {
  const noPasswd = () => {
    throw new Error('uv_os_get_passwd returned ENOENT');
  };
  assert.equal(defaultInstallDir({}, noPasswd), null);
  assert.equal(
    defaultInstallDir({MEMLAB_MCP_INSTALL_DIR: '/opt/m'}, noPasswd),
    '/opt/m',
  );
  assert.equal(
    defaultInstallDir({}, () => ({homedir: '/home/u'})),
    path.join('/home/u', '.memlab-mcp'),
  );
});
