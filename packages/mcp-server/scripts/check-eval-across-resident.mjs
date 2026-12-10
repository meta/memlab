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
 * `memlab_eval_across({paths})` on snapshots that are already resident
 * (tools/eval-across.ts, heap-state.ts `findResidentByPath`): a path naming a
 * resident snapshot through a symlink, a hard link or its `.gz` spelling is
 * read from memory, not parsed again, and the header maps each path to the
 * handle it read.
 *
 *   npm run build-pkg && node scripts/check-eval-across-resident.mjs
 *
 * Runs against the BUILT dist/, on tiny hand-written heap snapshots.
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
if (!fs.existsSync(path.join(dist, 'tools', 'eval-across.js'))) {
  console.error(
    'check-eval-across-resident: dist/tools/eval-across.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const hs = await load('heap-state.js');
const {perfSnapshot} = await load('perf-stats.js');
const {resolveSnapshotPath} = await load('tools/load-snapshot.js');
const {pathHandleLine, registerEvalAcross} = await load('tools/eval-across.js');
const heapAnalysis = (await import('@memlab/heap-analysis')).default;
const {z} = await import('zod');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-across-resident-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

/**
 * A minimal V8 heap snapshot: the root holds a global proxy and a global
 * object named for `url`, which hold `counts[name]` objects of each class.
 */
function writeSnapshot(file, url, counts) {
  const strings = [''];
  const str = s => {
    const i = strings.indexOf(s);
    return i >= 0 ? i : strings.push(s) - 1;
  };
  // [type, name, selfSize, children]
  const nodes = [
    [9, '', 0, [1, 2]],
    [8, `Window / ${url}`, 32, [2]],
    [3, `Window [JSGlobalObject] / ${url}`, 64, []],
  ];
  for (const [name, n] of Object.entries(counts)) {
    for (let i = 0; i < n; i++) {
      nodes[2][3].push(nodes.length);
      nodes.push([3, name, 16, []]);
    }
  }
  const flatNodes = [];
  const flatEdges = [];
  nodes.forEach(([type, name, size, kids], i) => {
    flatNodes.push(type, str(name), i * 2 + 1, size, kids.length, 0, 0);
    kids.forEach((k, j) => flatEdges.push(2, str(`p${j}`), k * 7));
  });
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
      snapshot: {
        meta,
        node_count: nodes.length,
        edge_count: flatEdges.length / 3,
        trace_function_count: 0,
      },
      nodes: flatNodes,
      edges: flatEdges,
      trace_function_infos: [],
      trace_tree: [],
      samples: [],
      locations: [],
      strings,
    }),
  );
  return file;
}

function handlerOf(register) {
  let shape;
  let handler;
  register({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  return async args => {
    const res = await handler(z.object(shape).parse(args), {});
    return res.content.map(c => c.text).join('\n');
  };
}

/** Parse `file` and make it a resident snapshot loaded from `asPath`. */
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

const loads = () => perfSnapshot().loads.length;
const evalAcross = handlerOf(registerEvalAcross);
const code = "result = helpers.byClass('ItemFixture').length";

const rungs = path.join(tmp, 'round', 'snapshots');
const other = path.join(tmp, 'elsewhere');
fs.mkdirSync(rungs, {recursive: true});
fs.mkdirSync(other);
const url = 'https://app.example.test/';
const a = writeSnapshot(path.join(rungs, 'rung_00_c0.heapsnapshot'), url, {
  ItemFixture: 2,
});
const b = writeSnapshot(path.join(rungs, 'rung_01_c10.heapsnapshot'), url, {
  ItemFixture: 4,
});
const c = writeSnapshot(path.join(rungs, 'rung_02_c20.heapsnapshot'), url, {
  ItemFixture: 6,
});
const d = writeSnapshot(path.join(rungs, 'rung_03_c30.heapsnapshot'), url, {
  ItemFixture: 8,
});
// A compressed rung: only the archive is on disk.
fs.writeFileSync(`${c}.gz`, zlib.gzipSync(fs.readFileSync(c)));
fs.rmSync(c);
const aSym = path.join(other, 'a-symlink.heapsnapshot');
fs.symlinkSync(a, aSym);
const bLink = path.join(other, 'b-hardlink.heapsnapshot');
fs.linkSync(b, bLink);

test('the .gz spelling of a rung resolves to the same local file', () => {
  assert.equal(
    resolveSnapshotPath(`${c}.gz`).localPath,
    resolveSnapshotPath(c).localPath,
  );
  assert.equal(resolveSnapshotPath(`${c}.gz`).sidecarBase, c);
  assert.equal(resolveSnapshotPath(a).localPath, a);
});

test('paths naming resident snapshots are not parsed again', async () => {
  hs.clearAllSnapshots();
  const ha = await makeResident(a);
  const hb = await makeResident(b);
  const cLocal = resolveSnapshotPath(c).localPath;
  const hc = await makeResident(cLocal);
  const before = loads();
  const text = await evalAcross({
    paths: [aSym, bLink, `${c}.gz`],
    code,
    format: 'table',
  });
  assert.equal(loads(), before, text);
  assert.match(text, /\| result \| +2 \| +4 \| +6 \| +\+4 \|/);
  assert.ok(
    text.includes(
      `Paths → handles: a-symlink.heapsnapshot → \`${ha}\` (resident) · b-hardlink.heapsnapshot → \`${hb}\` (resident) · rung_02_c20.heapsnapshot.gz → \`${hc}\` (resident). Every path was already resident: nothing was parsed.`,
    ),
    text,
  );
});

test('a path that is not resident is parsed once and mapped to its handle', async () => {
  const before = loads();
  const text = await evalAcross({
    paths: [a, d],
    code,
    compare: 'growth',
  });
  assert.equal(loads(), before + 1, text);
  const line = text.split('\n').find(l => l.startsWith('Paths → handles:'));
  assert.match(
    line ?? '',
    /rung_00_c0\.heapsnapshot → `rung_00_c0` \(resident\) · rung_03_c30\.heapsnapshot → (`rung_03_c30` \(parsed in \d+ s, kept in the rung cache\)|parsed in \d+ s, released)/,
  );
  // Kept in the session rung cache: a second call reads it from memory.
  const again = await evalAcross({paths: [a, d], code, format: 'table'});
  assert.equal(loads(), before + 1, again);
  assert.match(again, /rung_03_c30\.heapsnapshot → `rung_03_c30` \(resident\)/);
});

test('a hard link to a file rewritten since the parse is parsed again', async () => {
  const before = loads();
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(b, later, later);
  const text = await evalAcross({paths: [bLink], code});
  assert.equal(loads(), before + 1, text);
  assert.doesNotMatch(
    text,
    /b-hardlink\.heapsnapshot → `rung_01_c10` \(resident\)/,
  );
});

test('pathHandleLine: the handles hint only when every rung stays resident', () => {
  const targets = [
    {label: 'r0.heapsnapshot', via: {resident: 'r0'}},
    {
      label: 'r1.heapsnapshot',
      via: {resident: null, handle: 'r1', parsedMs: 2400},
    },
  ];
  assert.equal(
    pathHandleLine(targets, () => true),
    'Paths → handles: r0.heapsnapshot → `r0` (resident) · r1.heapsnapshot → `r1` (parsed in 2 s, kept in the rung cache). Every rung is resident now: `handles: ["r0","r1"]` reads them without a path lookup.',
  );
  assert.equal(
    pathHandleLine(targets, h => h === 'r0'),
    'Paths → handles: r0.heapsnapshot → `r0` (resident) · r1.heapsnapshot → parsed in 2 s, released.',
  );
  assert.equal(
    pathHandleLine([{label: 'h — f'}], () => true),
    null,
  );
});

test('async: true starts a job even when every rung is resident and the walk is short', async () => {
  hs.clearAllSnapshots();
  await makeResident(a);
  await makeResident(b);
  const {jobsActiveBetween, waitForJob} = await load('tools/jobs.js');
  const started = await evalAcross({paths: [a, b], code, async: true});
  const id = /as job `([0-9a-f]{8})`/.exec(started)?.[1];
  assert.ok(id != null, started);
  assert.doesNotMatch(started, /Ran inline/);
  const job = jobsActiveBetween(0, Infinity).find(j => j.id === id);
  await waitForJob(job, 30_000);
  assert.equal(job.status, 'done');
});
