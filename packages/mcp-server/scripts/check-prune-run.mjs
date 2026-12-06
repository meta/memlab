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
 * Unit tests for memlab_prune_run (tools/prune-run.ts): a deleted rung takes
 * its sidecar index and `.ready` marker with it; a compressed rung keeps its
 * sidecar.
 *
 *   npm run build-pkg && node scripts/check-prune-run.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'prune-run.js'))) {
  console.error('check-prune-run: dist/tools/prune-run.js is missing.');
  process.exit(1);
}
const {registerPruneRun} = await import(
  pathToFileURL(path.join(dist, 'tools', 'prune-run.js')).href
);
const {z} = await import('zod');

let shape;
let handler;
registerPruneRun({
  tool: (...a) => {
    shape = a[2];
    handler = a.at(-1);
  },
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-run-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

function round(name) {
  const dir = path.join(tmp, name);
  const snaps = path.join(dir, 'snapshots');
  fs.mkdirSync(snaps, {recursive: true});
  const names = ['rung_00_c0', 'rung_01_c10', 'rung_02_c20', 'rung_03_c30'];
  const files = [...names, 'rung_99_settle'].map(n => {
    const f = path.join(snaps, `${n}.heapsnapshot`);
    fs.writeFileSync(f, '{"snapshot":{}}'.repeat(100));
    fs.writeFileSync(`${f}.memlab-index.json`, '{}');
    fs.writeFileSync(`${f}.ready`, '1');
    return f;
  });
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs: names.map((n, i) => ({index: i, path: files[i], cycles: i * 10})),
      settle_rung: {path: files[4], after_rung_index: 3},
    }),
  );
  return files;
}

const prune = async args => {
  const res = await handler(z.object(shape).parse(args), {});
  return res.content.map(c => c.text).join('\n');
};

test('a deleted rung takes its sidecar and .ready marker with it', async () => {
  const files = round('del');
  const text = await prune({
    run_dir: path.dirname(path.dirname(files[0])),
    mode: 'delete',
  });
  for (const f of [files[1], files[2]]) {
    assert.equal(fs.existsSync(f), false, text);
    assert.equal(fs.existsSync(`${f}.memlab-index.json`), false);
    assert.equal(fs.existsSync(`${f}.ready`), false);
  }
  for (const f of [files[0], files[3], files[4]]) {
    assert.ok(fs.existsSync(f));
    assert.ok(fs.existsSync(`${f}.memlab-index.json`));
    assert.ok(fs.existsSync(`${f}.ready`));
  }
});

test('a compressed rung keeps its sidecar and marker', async () => {
  const files = round('gz');
  await prune({
    run_dir: path.dirname(path.dirname(files[0])),
    mode: 'compress',
  });
  assert.ok(fs.existsSync(`${files[1]}.gz`));
  assert.ok(fs.existsSync(`${files[1]}.memlab-index.json`));
  assert.ok(fs.existsSync(`${files[1]}.ready`));
});

test('a compress pass finishes one interrupted after its archive was written', async () => {
  const files = round('resume');
  const gz = `${files[1]}.gz`;
  fs.writeFileSync(gz, zlib.gzipSync(fs.readFileSync(files[1])));
  const stale = `${files[2]}.gz.0123456789abcdef01.tmp`;
  fs.writeFileSync(stale, 'partial');
  const old = new Date(Date.now() - 2 * 3600_000);
  fs.utimesSync(stale, old, old);
  const live = `${files[2]}.gz.fedcba9876543210ff.tmp`;
  fs.writeFileSync(live, 'being written');
  const text = await prune({
    run_dir: path.dirname(path.dirname(files[0])),
    mode: 'compress',
  });
  assert.equal(fs.existsSync(files[1]), false, text);
  assert.ok(fs.existsSync(gz), text);
  assert.ok(fs.existsSync(`${files[1]}.memlab-index.json`), text);
  assert.equal(fs.existsSync(stale), false, text);
  assert.ok(fs.existsSync(live), text);
  assert.match(
    text,
    /\| rung_01_c10\.heapsnapshot +\| [^|]+ \| compress +\|/,
    text,
  );
  assert.match(text, /Removed 1 partial archive/, text);
});

test('an archive that does not match the rung beside it leaves both', async () => {
  const files = round('mismatch');
  const gz = `${files[1]}.gz`;
  fs.writeFileSync(gz, zlib.gzipSync('{}'));
  const text = await prune({
    run_dir: path.dirname(path.dirname(files[0])),
    mode: 'compress',
  });
  assert.ok(fs.existsSync(files[1]), text);
  assert.ok(fs.existsSync(gz), text);
  assert.match(
    text,
    /rung_01_c10\.heapsnapshot: .*does not match it, so both were left in place/,
    text,
  );
});

test('an archive of other bytes of the same length leaves the rung', async () => {
  const files = round('same-length');
  const gz = `${files[1]}.gz`;
  const bytes = fs.statSync(files[1]).size;
  fs.writeFileSync(gz, zlib.gzipSync('x'.repeat(bytes)));
  const text = await prune({
    run_dir: path.dirname(path.dirname(files[0])),
    mode: 'compress',
  });
  assert.ok(fs.existsSync(files[1]), text);
  assert.ok(fs.existsSync(gz), text);
  assert.match(
    text,
    /rung_01_c10\.heapsnapshot: .*does not match it, so both were left in place/,
    text,
  );
});

test('a delete pass removes what an earlier deletion left beside a rung', async () => {
  const files = round('left');
  // An earlier pass deleted rung 1 and left its sidecar and marker.
  fs.unlinkSync(files[1]);
  const text = await prune({
    run_dir: path.dirname(path.dirname(files[0])),
    mode: 'delete',
  });
  assert.equal(fs.existsSync(`${files[1]}.memlab-index.json`), false);
  assert.equal(fs.existsSync(`${files[1]}.ready`), false);
  assert.match(
    text,
    /Removed the sidecar index \/ `\.ready` marker left beside 1 rung\(s\) an earlier pass had deleted: rung_01_c10\.heapsnapshot\./,
  );
});

test('a stuck sidecar of a deleted rung is reported once with keep_sidecars=false', async () => {
  const files = round('stuck-sidecar');
  const sidecar = `${files[1]}.memlab-index.json`;
  if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
  fs.mkdirSync(sidecar);
  const text = await prune({
    run_dir: path.dirname(path.dirname(files[0])),
    mode: 'delete',
    keep_sidecars: false,
  });
  assert.equal(fs.existsSync(files[1]), false, text);
  assert.match(
    text,
    /⚠ 1 sidecar index \/ `\.ready` marker file\(s\) could not be removed and are still there: rung_01_c10\.heapsnapshot\.memlab-index\.json: E[A-Z]+\./,
  );
});

test('a marker that cannot be removed is reported, not read as gone', async () => {
  const files = round('stuck');
  // A `.ready` that unlink refuses (a directory: EISDIR / EPERM).
  fs.unlinkSync(`${files[1]}.ready`);
  fs.mkdirSync(`${files[1]}.ready`);
  const text = await prune({
    run_dir: path.dirname(path.dirname(files[0])),
    mode: 'delete',
  });
  assert.equal(fs.existsSync(files[1]), false, text);
  assert.ok(fs.existsSync(`${files[1]}.ready`));
  assert.match(
    text,
    /⚠ 1 sidecar index \/ `\.ready` marker file\(s\) could not be removed and are still there: rung_01_c10\.heapsnapshot\.ready: E[A-Z]+\./,
  );
  assert.doesNotMatch(text, /rung_02_c20\.heapsnapshot\.ready/);
});

test("an A/B round keeps every arm's first and last rung, and every settle rung", async () => {
  const dir = path.join(tmp, 'ab');
  const snaps = path.join(dir, 'snapshots');
  fs.mkdirSync(snaps, {recursive: true});
  const names = [
    'rung_00_c0',
    'rung_01_c10',
    'rung_02_c20',
    'rung_03_c0',
    'rung_04_c10',
    'rung_05_c20',
  ];
  const file = n => {
    const f = path.join(snaps, `${n}.heapsnapshot`);
    fs.writeFileSync(f, '{"snapshot":{}}'.repeat(100));
    return f;
  };
  const files = names.map(file);
  const offSettle = file('rung_98_settle_off');
  const settle = file('rung_99_settle');
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs: names.map((n, i) => ({
        index: i,
        path: files[i],
        cycles: (i % 3) * 10,
      })),
      settle_rung: {path: settle, after_rung_index: 5},
      ab: {
        off: {
          rungs: [0, 1, 2],
          settle_rung: {path: offSettle, after_rung_index: 2},
        },
        on: {rungs: [3, 4, 5]},
      },
    }),
  );
  const text = await prune({run_dir: dir, mode: 'delete'});
  assert.deepEqual(
    [...files, offSettle, settle].map(f => fs.existsSync(f)),
    [true, false, true, true, false, true, true, true],
    text,
  );
  await prune({run_dir: dir, mode: 'delete', keep: 'none'});
  assert.equal(
    fs.existsSync(offSettle),
    false,
    'keep none prunes every settle rung',
  );
  assert.equal(fs.existsSync(settle), false);
});
