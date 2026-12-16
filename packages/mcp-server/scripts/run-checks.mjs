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
 * Runs the unit checks against the built dist/ (`npm run test-units`):
 *
 *   node scripts/run-checks.mjs [--only <regex>] [--fast | --slow]
 *                               [--jobs <n>] [--timeout <seconds>] [--list]
 *
 * Every `scripts/check-*.mjs` is a unit check unless `EXCLUDED` names it, so
 * a new check needs no registration. Every `dist/**\/__tests__/*.test.js` runs
 * under `node --test`. Checks run in parallel (`--jobs`, default up to 8),
 * each in its own process with its own test HOME, and the run reports every
 * failure, not only the first.
 *
 * `SLOW` checks start first so they overlap the rest. `--fast` skips them
 * for a quick local pass; `--slow` runs only them. `--only` keeps the checks
 * whose file name matches the pattern. `--list` prints the selection.
 */
import './test-isolation.mjs';
import {spawn} from 'child_process';
import fs from 'fs';
import {createRequire} from 'module';
import os from 'os';
import path from 'path';
import {fileURLToPath} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.join(here, '..');

/** check-*.mjs files that are not unit checks, with where they run instead. */
export const EXCLUDED = {
  'check-tool-docs.mjs': 'source-only; runs in test-pkg',
  'check-tool-index.mjs': 'source-only; runs in test-pkg',
  'check-version-sync.mjs': 'source-only; runs in test-pkg',
  'check-fixtures.mjs': 'end-to-end fixtures; runs in test-fixtures',
  'check-huge-heap.mjs': 'opt-in gate: minutes and ~10 GB of RAM',
};

/** Checks that take minutes rather than seconds, with why. */
export const SLOW = {
  'check-ab-cross-run.mjs':
    'about 4 minutes: two rounds of real heap snapshots',
  'check-ladder-hypotheses.mjs':
    'about 1.5 minutes: probes over real heap snapshots',
  'check-leak-report-bounded.mjs': 'about 4 minutes: real heap snapshots',
  'check-settle-ladders.mjs':
    'about 4 minutes: split and settled ladders of real heap snapshots',
  'check-verdict-table.mjs':
    'about 4 minutes: verdict and validate calls over a 5-rung ladder of real heap snapshots',
};

export function discoverChecks(scriptsDir = here) {
  return fs
    .readdirSync(scriptsDir)
    .filter(f => /^check-.*\.mjs$/.test(f) && !(f in EXCLUDED))
    .sort();
}

function discoverNodeTests(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) discoverNodeTests(p, out);
    else if (
      path.basename(dir) === '__tests__' &&
      entry.name.endsWith('.test.js')
    )
      out.push(p);
  }
  return out.sort();
}

export function parseArgs(argv) {
  const opts = {
    only: null,
    fast: false,
    slow: false,
    list: false,
    jobs: Math.max(1, Math.min(8, os.availableParallelism?.() ?? 4)),
    timeout: 600,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--only') opts.only = new RegExp(value());
    else if (a === '--fast') opts.fast = true;
    else if (a === '--slow') opts.slow = true;
    else if (a === '--list') opts.list = true;
    else if (a === '--jobs') opts.jobs = Number(value());
    else if (a === '--timeout') opts.timeout = Number(value());
    else throw new Error(`unknown argument ${a}`);
  }
  if (opts.fast && opts.slow)
    throw new Error('--fast and --slow exclude each other');
  if (!Number.isInteger(opts.jobs) || opts.jobs < 1)
    throw new Error('--jobs must be a positive integer');
  if (!(opts.timeout > 0)) throw new Error('--timeout must be positive');
  return opts;
}

/** The checks to run, slow ones first, as {name, args}. */
export function selectChecks(opts, checks, nodeTests) {
  const jobs = [
    ...checks.map(f => ({name: f, args: [path.join('scripts', f)]})),
    ...nodeTests.map(f => ({
      name: path.relative(pkgDir, f),
      args: ['--import', './scripts/test-isolation.mjs', '--test', f],
    })),
  ]
    .filter(j => !opts.only || opts.only.test(j.name))
    .filter(j => !opts.fast || !(j.name in SLOW))
    .filter(j => !opts.slow || j.name in SLOW);
  return [
    ...jobs.filter(j => j.name in SLOW),
    ...jobs.filter(j => !(j.name in SLOW)),
  ];
}

function resolvableFrom(dir, mod) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    // A package directory without its package.json (an interrupted install)
    // does not resolve.
    if (fs.existsSync(path.join(d, 'node_modules', mod, 'package.json')))
      return true;
    if (path.dirname(d) === d) return false;
  }
}

/**
 * The memlab-mcp install dir, which may have the dependencies to link, or
 * null when there is no way to tell where it is. HOME is the test HOME by
 * now, so the default is under the real home dir of the user, which a uid
 * without a passwd entry does not have.
 */
export function defaultInstallDir(
  env = process.env,
  userInfo = () => os.userInfo(),
) {
  if (env.MEMLAB_MCP_INSTALL_DIR) return env.MEMLAB_MCP_INSTALL_DIR;
  try {
    return path.join(userInfo().homedir, '.memlab-mcp');
  } catch {
    return null;
  }
}

/** `s` quoted for a POSIX shell. */
function shellQuote(s) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * What keeps every check from running, so the run stops with one message
 * instead of the same failure from each check: no built dist/, an ES module
 * dependency that does not resolve (ESM ignores NODE_PATH), or
 * `@memlab/core` that cannot load one of its own dependencies (it is
 * CommonJS, so NODE_PATH reaches those). Null when none.
 */
export function preflight(dir = pkgDir, installDir = defaultInstallDir()) {
  const installed =
    installDir == null ? null : path.join(installDir, 'node_modules');
  if (!fs.existsSync(path.join(dir, 'dist', 'index.js'))) {
    return 'dist/ is not built; run `bash scripts/build-dist.sh` (or `npm run build-pkg`) first.';
  }
  const missing = ['zod', '@modelcontextprotocol/sdk', 'acorn'].filter(
    m => !resolvableFrom(dir, m),
  );
  if (missing.length > 0) {
    const lines = [
      `Not resolvable from ${dir}: ${missing.join(' ')}. Install the dependencies (npm install).`,
    ];
    // Only a package installDir really has (its package.json too) is
    // offered as a link; linking a partial copy repeats this message forever.
    const linkable =
      installed == null
        ? []
        : missing.filter(m =>
            fs.existsSync(path.join(installed, m, 'package.json')),
          );
    const absent = missing.filter(m => !linkable.includes(m));
    if (linkable.length > 0 && absent.length > 0) {
      lines.push(`${installDir} lacks ${absent.join(' ')} too.`);
    }
    if (linkable.length > 0) {
      // One link per package, so a scope dir that already exists keeps its
      // other packages and gets the missing one inside it. The package path
      // is removed first: `ln -sfn` nests the link inside a real directory
      // (a partial install), which leaves the package unresolvable.
      const target = m => path.join(dir, 'node_modules', m);
      const dirs = [...new Set(linkable.map(m => path.dirname(target(m))))];
      const links = linkable.map(
        m =>
          `rm -rf ${shellQuote(target(m))} && ln -s ${shellQuote(path.join(installed, m))} ${shellQuote(target(m))}`,
      );
      lines.push(
        `Or link ${linkable.length === missing.length ? 'them' : linkable.join(' ')} from ${installDir}, which has ${linkable.length === 1 ? 'it' : 'them'}:`,
        `  mkdir -p ${dirs.map(shellQuote).join(' ')} && ${links.join(' && ')}`,
      );
    }
    return lines.join('\n');
  }
  try {
    createRequire(path.join(dir, 'package.json'))('@memlab/core');
  } catch (e) {
    if (e?.code !== 'MODULE_NOT_FOUND') throw e;
    const mod = /Cannot find module '([^']+)'/.exec(e.message)?.[1] ?? '?';
    const lines = [`@memlab/core does not load: it cannot find '${mod}'.`];
    if (
      installed != null &&
      mod !== '@memlab/core' &&
      fs.existsSync(path.join(installed, mod))
    ) {
      lines.push(
        `${installDir} has it; run with it on NODE_PATH:`,
        `  NODE_PATH=${shellQuote(installed)} node scripts/run-checks.mjs`,
      );
    }
    return lines.join('\n');
  }
  return null;
}

function runOne(job, timeoutMs, cwd) {
  return new Promise(resolve => {
    const env = {...process.env};
    // A fresh test HOME per check, so parallel checks never share state.
    delete env.MEMLAB_TEST_HOME;
    const started = Date.now();
    const failed = error => ({
      ...job,
      ok: false,
      code: null,
      signal: null,
      timedOut: false,
      seconds: (Date.now() - started) / 1000,
      output: `run-checks: ${error.message}`,
    });
    let child;
    try {
      child = spawn(process.execPath, job.args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      // spawn throws for some errors (ENOMEM) instead of emitting 'error'.
      resolve(failed(e));
      return;
    }
    if (child.stdout == null || child.stderr == null) {
      // Out of file descriptors (EMFILE) can leave the pipes unset. Node also
      // emits 'error' on the next tick, which must have a listener.
      child.on('error', () => {});
      child.kill('SIGKILL');
      resolve(failed(new Error('the check started without its output pipes')));
      return;
    }
    let output = '';
    child.stdout.on('data', d => (output += d));
    child.stderr.on('data', d => (output += d));
    let timedOut = false;
    let settled = false;
    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error != null) output += `\nrun-checks: ${error.message}`;
      resolve({
        ...job,
        ok: code === 0 && !timedOut && error == null,
        code,
        signal,
        timedOut,
        seconds: (Date.now() - started) / 1000,
        output,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      // A process the check started can hold the pipes open past the
      // check's own exit, and 'close' waits for them.
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeoutMs);
    child.on('error', e => finish(null, null, e));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

/**
 * Runs `selected` with at most `jobs` at a time and resolves to every result,
 * failures included; `log` gets one line per finished check.
 */
export async function runAll(
  selected,
  {jobs, timeout, cwd = pkgDir, log = console.log},
) {
  const results = [];
  const queue = [...selected];
  await Promise.all(
    Array.from({length: Math.min(jobs, queue.length)}, async () => {
      while (queue.length > 0) {
        const r = await runOne(queue.shift(), timeout * 1000, cwd);
        results.push(r);
        const how = r.timedOut
          ? `TIMEOUT after ${timeout}s`
          : r.ok
            ? 'ok'
            : `FAIL (exit ${r.code ?? r.signal ?? 'none'})`;
        log(
          `${how.padEnd(12)} ${r.seconds.toFixed(1).padStart(6)}s  ${r.name}`,
        );
      }
    }),
  );
  return results;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`run-checks: ${e.message}`);
    process.exit(2);
  }
  const selected = selectChecks(
    opts,
    discoverChecks(),
    discoverNodeTests(path.join(pkgDir, 'dist')),
  );
  if (opts.list) {
    for (const j of selected)
      console.log(j.name in SLOW ? `${j.name} (slow)` : j.name);
    return;
  }
  if (selected.length === 0) {
    console.error('run-checks: no check matches the selection.');
    process.exit(2);
  }
  const blocked = preflight();
  if (blocked != null) {
    console.error(`run-checks: no check can run.\n${blocked}`);
    process.exit(2);
  }
  console.log(`run-checks: ${selected.length} checks, ${opts.jobs} at a time`);
  const started = Date.now();
  const results = await runAll(selected, opts);
  const failed = results.filter(r => !r.ok);
  for (const r of failed) {
    console.log(`\n===== ${r.name} =====\n${r.output.trimEnd()}`);
  }
  const wall = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    `\nrun-checks: ${results.length - failed.length} passed, ${failed.length} failed in ${wall}s`,
  );
  if (failed.length > 0) {
    console.log(`failed: ${failed.map(r => r.name).join(' ')}`);
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
