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
 * The persisted load history (load-history.ts): a load's in-progress mark
 * left by a process that is gone reads as a crash, a caught out-of-memory is
 * one too, a good load records its old-space limit; memlab_snapshot_header
 * warns on a file that crashed a server, and memlab_server_status lists it.
 *
 *   npm run build-pkg && node scripts/check-load-history.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import {spawn, spawnSync} from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'load-history.js'))) {
  console.error('check-load-history: dist/ is missing; build first.');
  process.exit(1);
}
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'load-history-'));
process.env.MEMLAB_STATE_DIR = state;
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {beginLoad, crashWarning, crashedFiles, endLoad, loadHistoryOf} =
  await load('load-history.js');
const {registerSnapshotHeader} = await load('tools/snapshot-header.js');
const {registerServerStatus} = await load('tools/server-status.js');

const handlerOf = register => {
  let shape;
  let handler;
  register({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  return async args => {
    const r = await handler(z.object(shape).parse(args), {});
    return r.content.map(c => c.text).join('\n');
  };
};

/** A pid that has exited. */
function deadPid() {
  const r = spawnSync(
    process.execPath,
    ['-e', 'process.stdout.write(String(process.pid))'],
    {
      encoding: 'utf8',
    },
  );
  return Number(r.stdout);
}

const historyFile = path.join(state, 'load-history.json');

test('a mark left by a process that is gone is a crash', () => {
  fs.writeFileSync(
    historyFile,
    JSON.stringify({
      'big-1.heapsnapshot': {
        loads: 0,
        crashes: [],
        inProgress: {
          pid: deadPid(),
          at: '2026-12-01T10:00:00.000Z',
          oldSpaceMb: 16384,
        },
      },
    }),
  );
  const e = loadHistoryOf('big-1.heapsnapshot');
  assert.equal(e.inProgress, undefined);
  assert.deepEqual(e.crashes, [
    {at: '2026-12-01T10:00:00.000Z', oldSpaceMb: 16384, kind: 'crash'},
  ]);
  assert.match(
    crashWarning('big-1.heapsnapshot', 16384),
    /^⚠ This file crashed a memlab server 1 time\(s\) during its load on this host \(last on 2026-12-01, old-space limit ~16384 MB\)\. The old-space limit is ~16384 MB, not higher/,
  );
  assert.match(
    crashWarning('big-1.heapsnapshot', 49152),
    /The old-space limit is now ~49152 MB, up from ~16384 MB then\./,
  );
  assert.equal(crashWarning('never-loaded.heapsnapshot', 49152), null);
});

test('this process: a good load records its limit, a caught OOM is a crash', () => {
  beginLoad('ok-1.heapsnapshot', 8192);
  assert.equal(loadHistoryOf('ok-1.heapsnapshot').inProgress.pid, process.pid);
  endLoad('ok-1.heapsnapshot', 'ok', 12.5);
  const ok = loadHistoryOf('ok-1.heapsnapshot');
  assert.equal(ok.loads, 1);
  assert.equal(ok.lastOk.oldSpaceMb, 8192);
  assert.equal(ok.inProgress, undefined);
  beginLoad('oom-1.heapsnapshot', 8192);
  endLoad('oom-1.heapsnapshot', 'oom');
  assert.equal(loadHistoryOf('oom-1.heapsnapshot').crashes[0].kind, 'oom');
  beginLoad('aborted-1.heapsnapshot', 8192);
  endLoad('aborted-1.heapsnapshot', 'aborted');
  const ab = loadHistoryOf('aborted-1.heapsnapshot');
  assert.equal(ab.crashes.length, 0);
  assert.equal(ab.loads, 0);
  assert.equal(fs.statSync(historyFile).mode & 0o777, 0o600);
  assert.deepEqual(
    crashedFiles()
      .map(([n]) => n)
      .sort(),
    ['big-1.heapsnapshot', 'oom-1.heapsnapshot'],
  );
});

test('snapshot_header warns on a file that crashed a server; server_status lists it', async () => {
  const file = v8.writeHeapSnapshot(path.join(state, 'big-1.heapsnapshot'));
  const header = await handlerOf(registerSnapshotHeader)({file_path: file});
  assert.match(
    header,
    /^⚠ This file crashed a memlab server 1 time\(s\)/m,
    header,
  );
  const status = await handlerOf(registerServerStatus)({});
  assert.match(
    status,
    /\*\*Load history\*\* \(persisted per file name, `load-history\.json` under the state dir\): old-space limit now ~[\d,]+ MB; \d+ file\(s\) recorded, 2 whose load crashed a server or ran out of memory\./,
    status,
  );
  assert.match(
    status,
    /\| big-1\.heapsnapshot +\| +1 \| 2026-12-01 10:00 \(crash\) \| ~16,384 MB \|/,
    status,
  );
});

test('servers writing the history at once keep every mark', async () => {
  const mod = pathToFileURL(path.join(dist, 'load-history.js')).href;
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'load-history-race-'));
  const writers = Array.from({length: 6}, (_, w) =>
    spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const {beginLoad} = await import(${JSON.stringify(mod)}); for (let i = 0; i < 25; i++) beginLoad('w${w}-' + i + '.heapsnapshot', 4096);`,
      ],
      {env: {...process.env, MEMLAB_STATE_DIR: shared}, stdio: 'inherit'},
    ),
  );
  await Promise.all(
    writers.map(p => new Promise(resolve => p.on('exit', resolve))),
  );
  const names = Object.keys(
    JSON.parse(fs.readFileSync(path.join(shared, 'load-history.json'), 'utf8')),
  );
  fs.rmSync(shared, {recursive: true, force: true});
  assert.equal(names.filter(n => /^w\d-/.test(n)).length, 150);
});

test('a light load clears its mark without recording a good full load', async () => {
  const {registerLoadSnapshot} = await load('tools/load-snapshot.js');
  const run = handlerOf(registerLoadSnapshot);
  const file = v8.writeHeapSnapshot(path.join(state, 'light-1.heapsnapshot'));
  await run({file_path: file, light: true, quiet: true});
  const e = loadHistoryOf('light-1.heapsnapshot');
  assert.ok(e != null);
  assert.equal(e.inProgress, undefined);
  assert.equal(e.loads, 0);
  assert.equal(e.lastOk, undefined);
});

test('a server stopped mid-load leaves no crash; one killed does', async () => {
  const mod = pathToFileURL(path.join(dist, 'load-history.js')).href;
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'load-history-stop-'));
  const stopMidLoad = (
    signal,
    loads = `beginLoad('${signal}-1.heapsnapshot', 4096);`,
  ) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const {beginLoad, endLoad} = await import(${JSON.stringify(mod)}); ${loads} process.stdout.write('ready'); setInterval(() => {}, 1000);`,
        ],
        {
          env: {...process.env, MEMLAB_STATE_DIR: shared},
          stdio: ['ignore', 'pipe', 'inherit'],
        },
      );
      child.stdout.once('data', () => child.kill(signal));
      child.on('error', reject);
      child.on('exit', (code, sig) => resolve(sig));
    });
  try {
    assert.equal(await stopMidLoad('SIGTERM'), 'SIGTERM');
    assert.equal(await stopMidLoad('SIGKILL'), 'SIGKILL');
    process.env.MEMLAB_STATE_DIR = shared;
    const stopped = loadHistoryOf('SIGTERM-1.heapsnapshot');
    assert.equal(stopped.inProgress, undefined);
    assert.deepEqual(stopped.crashes, []);
    assert.equal(
      loadHistoryOf('SIGKILL-1.heapsnapshot').crashes[0]?.kind,
      'crash',
    );
    assert.equal(
      await stopMidLoad(
        'SIGTERM',
        "beginLoad('a-1.heapsnapshot', 4096); beginLoad('b-1.heapsnapshot', 4096); endLoad('a-1.heapsnapshot', 'ok');",
      ),
      'SIGTERM',
    );
    const overlapped = loadHistoryOf('b-1.heapsnapshot');
    assert.equal(overlapped.inProgress, undefined);
    assert.deepEqual(overlapped.crashes, []);
  } finally {
    process.env.MEMLAB_STATE_DIR = state;
    fs.rmSync(shared, {recursive: true, force: true});
  }
});
