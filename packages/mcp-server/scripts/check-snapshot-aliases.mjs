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
 * One snapshot reference for every tool (snapshot-alias.ts, heap-state.ts
 * `resolveHandle`, snapshot-ref.ts): a resident answers to its handle, file
 * stem and path (`.heapsnapshot` / `.heapsnapshot.gz` either way), `r<N>`
 * (its rung number), `first` / `last` / `settle`; an ambiguous name is
 * refused, and the error lists the aliases and the residents. A `.gz` load's
 * handle has no `.heapsnapshot.gz` suffix.
 *
 *   npm run build-pkg && node scripts/check-snapshot-aliases.mjs
 *
 * Runs against the BUILT dist/, on tiny hand-written heap snapshots.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'snapshot-alias.js'))) {
  console.error('check-snapshot-aliases: dist/snapshot-alias.js is missing.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {aliasAmbiguity, aliasHandle, aliasesOf, snapshotStem} =
  await load('snapshot-alias.js');
const hs = await load('heap-state.js');
const {withSnapshotRef} = await load('snapshot-ref.js');
const {resolveRungSelectors} = await load('rung-select.js');
const heapAnalysis = (await import('@memlab/heap-analysis')).default;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-aliases-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

/** The smallest heap snapshot memlab parses: a root and one object. */
function writeSnapshot(file) {
  const strings = ['', 'AliasFixture', 'p0'];
  const meta = {
    node_fields: [
      'type',
      'name',
      'id',
      'self_size',
      'edge_count',
      'trace_node_id',
      'detachedness',
    ],
    node_types: [
      [
        'hidden',
        'array',
        'string',
        'object',
        'code',
        'closure',
        'regexp',
        'number',
        'native',
        'synthetic',
        'concatenated string',
        'sliced string',
        'symbol',
        'bigint',
        'object shape',
      ],
      'string',
      'number',
      'number',
      'number',
      'number',
      'number',
    ],
    edge_fields: ['type', 'name_or_index', 'to_node'],
    edge_types: [
      [
        'context',
        'element',
        'property',
        'internal',
        'hidden',
        'shortcut',
        'weak',
      ],
      'string_or_number',
      'node',
    ],
    trace_function_info_fields: [],
    trace_node_fields: [],
    sample_fields: [],
    location_fields: [],
  };
  fs.writeFileSync(
    file,
    JSON.stringify({
      snapshot: {meta, node_count: 2, edge_count: 1, trace_function_count: 0},
      nodes: [9, 0, 1, 0, 1, 0, 0, 3, 1, 3, 16, 0, 0, 0],
      edges: [2, 2, 7],
      trace_function_infos: [],
      trace_tree: [],
      samples: [],
      locations: [],
      strings,
    }),
  );
  return file;
}

/** Make `file` resident as if loaded from `asPath` (its name is the handle). */
async function makeResident(file, asPath = file) {
  const snap = await heapAnalysis.getFullHeapFromFile(file);
  return hs.setSnapshot(
    snap,
    asPath,
    {
      fileName: path.basename(asPath),
      nodeCount: snap.nodes.length,
      edgeCount: snap.edges.length,
      totalSize: 0,
      env: 'browser',
    },
    {replace: false},
  ).handle;
}

const c = (handle, fileName, dir = '/r/snapshots') => ({
  handle,
  fileName,
  filePath: `${dir}/${fileName}`,
});

test('aliasHandle: rung number, first / last / settle, stem, ambiguity', () => {
  const all = [
    c('rung_00_c0', 'rung_00_c0.heapsnapshot'),
    c('rung_01_c43', 'rung_01_c43.heapsnapshot.gz'),
    c('rung_03_c100', 'rung_03_c100.heapsnapshot'),
    c('rung_99_settle', 'rung_99_settle.heapsnapshot'),
  ];
  assert.equal(aliasHandle('r0', all), 'rung_00_c0');
  assert.equal(aliasHandle('R3', all), 'rung_03_c100');
  assert.equal(aliasHandle('rung1', all), 'rung_01_c43');
  assert.equal(aliasHandle('r2', all), null);
  assert.equal(aliasHandle('r99', all), 'rung_99_settle');
  assert.equal(aliasHandle('first', all), 'rung_00_c0');
  assert.equal(aliasHandle('last', all), 'rung_03_c100');
  assert.equal(aliasHandle('settle', all), 'rung_99_settle');
  assert.equal(aliasHandle('rung_01_c43.heapsnapshot.gz', all), 'rung_01_c43');
  assert.equal(aliasHandle('rung_01_c43.heapsnapshot', all), 'rung_01_c43');
  assert.equal(aliasHandle('nope', all), null);
  assert.equal(snapshotStem('/x/rung_01_c43.heapsnapshot.gz'), 'rung_01_c43');
  assert.deepEqual(aliasesOf(all), [
    'rung_00_c0 (r0, first)',
    'rung_01_c43 (r1)',
    'rung_03_c100 (r3, last)',
    'rung_99_settle (r99, settle)',
  ]);
  // Two rounds both hold a rung_00: r0 and first name neither.
  const two = [...all, c('rung_00_c0#2', 'rung_00_c0.heapsnapshot', '/s')];
  assert.equal(aliasHandle('r0', two), null);
  assert.equal(aliasHandle('first', two), null);
  // No rung files: rN is the N-th loaded.
  const plain = [c('a', 'a.heapsnapshot'), c('b', 'b.heapsnapshot')];
  assert.equal(aliasHandle('r1', plain), 'b');
  assert.equal(aliasHandle('last', plain), 'b');
  assert.equal(aliasHandle('settle', plain), null);
});

test('first / last / settle over rungs of two rounds are refused, and say why', () => {
  const two = [
    c('rung_04_c80', 'rung_04_c80.heapsnapshot', '/a/snapshots'),
    c('rung_05_settle', 'rung_05_settle.heapsnapshot', '/a/snapshots'),
    c('rung_00_c0', 'rung_00_c0.heapsnapshot', '/b/snapshots'),
    c('rung_02_c40', 'rung_02_c40.heapsnapshot', '/b/snapshots'),
  ];
  for (const a of ['first', 'last', 'settle']) {
    assert.equal(aliasHandle(a, two), null, a);
    assert.match(
      aliasAmbiguity(a, two),
      /is ambiguous: the resident rungs come from 2 round directories \(\/a\/snapshots, \/b\/snapshots\)/,
    );
  }
  assert.equal(aliasHandle('r2', two), 'rung_02_c40');
  assert.equal(aliasAmbiguity('r2', two), null);
});

test('residents resolve by alias everywhere resolveHandle is used; a .gz handle has no suffix', async () => {
  hs.clearAllSnapshots();
  const dir = path.join(tmp, 'round', 'snapshots');
  fs.mkdirSync(dir, {recursive: true});
  const a = writeSnapshot(path.join(dir, 'rung_00_c0.heapsnapshot'));
  const b = writeSnapshot(path.join(dir, 'rung_01_c10.heapsnapshot'));
  const s = writeSnapshot(path.join(dir, 'rung_99_settle.heapsnapshot'));
  await makeResident(a);
  const hb = await makeResident(
    b,
    path.join(dir, 'rung_01_c10.heapsnapshot.gz'),
  );
  await makeResident(s);
  assert.equal(hb, 'rung_01_c10');
  assert.equal(hs.resolveHandle('r0'), 'rung_00_c0');
  assert.equal(hs.resolveHandle('last'), 'rung_01_c10');
  assert.equal(hs.resolveHandle('settle'), 'rung_99_settle');
  assert.equal(hs.resolveHandle('rung_01_c10.heapsnapshot.gz'), 'rung_01_c10');
  assert.ok(hs.getSnapshotByHandle('r1') != null);
  assert.equal(hs.getMetadataByHandle('first')?.handle, 'rung_00_c0');
  const seen = await withSnapshotRef('r1', () => hs.getCurrentHandle());
  assert.equal(seen, 'rung_01_c10');
  await assert.rejects(
    withSnapshotRef('r7', () => null),
    /`snapshot: "r7"` names no resident snapshot\. Resident: rung_00_c0 \(r0, first\), rung_01_c10 \(r1, last\), rung_99_settle \(r99, settle\)\. A snapshot is named by its handle, its file stem or path .*`r<N>`.*`first` \/ `last` \/ `settle`/,
  );
  hs.clearAllSnapshots();
});

test('run_dir rungs take r<N> too', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'run-'));
  const snaps = path.join(dir, 'snapshots');
  fs.mkdirSync(snaps);
  const rungs = [0, 50, 100].map((cy, i) => ({
    index: i,
    path: path.join(snaps, `rung_0${i}_c${cy}.heapsnapshot`),
    cycles: cy,
  }));
  const settle = path.join(snaps, 'rung_99_settle.heapsnapshot');
  for (const p of [...rungs.map(r => r.path), settle])
    fs.writeFileSync(p, '{}');
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs,
      totals: {cycles: 100},
      settle_rung: {path: settle, after_rung_index: 2},
    }),
  );
  assert.deepEqual(resolveRungSelectors(dir, ['r0', 'r2', 'r99']), [
    rungs[0].path,
    rungs[2].path,
    settle,
  ]);
  assert.throws(() => resolveRungSelectors(dir, ['r5']), /no rung is "r5"/);
});

test("aliases skip the rung cache's rungs of a round other than the loaded rungs'", () => {
  hs.clearAllSnapshots();
  const round = name => {
    const d = path.join(tmp, name, 'snapshots');
    fs.mkdirSync(d, {recursive: true});
    return d;
  };
  const a = round('cached-round');
  const b = round('loaded-round');
  const meta = f => ({
    fileName: f,
    nodeCount: 1,
    edgeCount: 0,
    totalSize: 0,
    env: 'browser',
  });
  for (const f of ['rung_04_c80', 'rung_05_settle']) {
    const p = path.join(a, `${f}.heapsnapshot`);
    fs.writeFileSync(p, f);
    const m = hs.setSnapshot({}, p, meta(`${f}.heapsnapshot`), {
      replace: false,
    });
    hs.setCachedHandle(m.handle, true);
  }
  const loaded = ['rung_00_c0', 'rung_01_c20', 'rung_02_c40'].map(f => {
    const p = path.join(b, `${f}.heapsnapshot`);
    fs.writeFileSync(p, f);
    return hs.setSnapshot({}, p, meta(`${f}.heapsnapshot`), {replace: false})
      .handle;
  });
  assert.equal(hs.resolveHandle('first'), loaded[0]);
  assert.equal(hs.resolveHandle('last'), loaded[2]);
  assert.equal(hs.resolveHandle('settle'), null);
  assert.equal(hs.resolveHandle('r4'), null);
  assert.doesNotMatch(hs.snapshotRefHelpText(), /rung_04_c80|rung_05_settle/);
  hs.clearAllSnapshots();
});
