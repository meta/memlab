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
 * Probe findings: a population `memlab_react_update_queues` measures growing
 * linearly becomes a finding with the fingerprint `memlab_finding_index`
 * computes for its `kind` + `keys`, listed by the probe, by the leak report
 * on the same rungs, and in the leak report's session record.
 *
 *   npm run build-pkg && node scripts/check-probe-findings.mjs
 *
 * Runs against the BUILT dist/, on heap snapshots of this process.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'probe-findings.js'))) {
  console.error('check-probe-findings: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {probeFindings, probeFindingsFor} = await load('probe-findings.js');
const {registerReactUpdateQueues} = await load('tools/react-update-queues.js');
const {registerLeakReport} = await load('tools/leak-report.js');
const {registerFindingIndex} = await load('tools/finding-index.js');

function handlerOf(register) {
  let handler;
  let shape;
  register({
    tool: (_name, _description, schema, cb) => {
      shape = schema;
      handler = cb;
    },
  });
  return args => handler(z.object(shape).parse(args), {});
}
const textOf = r => r.content.map(c => c.text ?? '').join('\n');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-findings-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));
process.env.MEMLAB_FINDINGS_INDEX = path.join(dir, 'findings.json');

test('a linear series over the slope floor is a finding; others are not', () => {
  const rows = [
    {probe: 'p', component: 'Grows', counts: [0, 10, 20, 30], hookOrdinal: 2},
    {probe: 'p', component: 'BySetter', counts: [0, 5, 10, 15], setter: 'setX'},
    {probe: 'p', component: 'Flat', counts: [5, 5, 5, 5]},
    {probe: 'p', component: 'Step', counts: [0, 90, 90, 90, 90, 90]},
    {probe: 'p', component: 'Slow', counts: [0, 1, 2, 3]},
    {probe: 'p', component: 'TwoRungs', counts: [0, 100]},
    {probe: 'p', component: 'Unnamed', counts: [0, 40, 80]},
  ];
  const found = probeFindings(rows, 1, [0, 2, 4, 6].slice(0, 4));
  const by = Object.fromEntries(found.map(f => [f.component, f]));
  assert.deepEqual(Object.keys(by).sort(), ['BySetter', 'Grows', 'Unnamed']);
  assert.equal(by.Grows.kind, 'update-queue');
  assert.deepEqual(by.Grows.keys, {component: 'Grows', hook_ordinal: '2'});
  // Per cycle on the measured axis: 10 records every 2 cycles.
  assert.equal(by.Grows.slope, 5);
  assert.equal(by.Grows.r2, 1);
  assert.deepEqual(by.BySetter.keys, {component: 'BySetter', setter: 'setX'});
  // Three rungs do not match a four-rung axis, so the rung index is used.
  assert.equal(by.Unnamed.kind, 'probe');
  assert.deepEqual(by.Unnamed.keys, {probe: 'p:Unnamed'});
  assert.equal(by.Unnamed.slope, 40);
  assert.equal(found[0].component, 'Unnamed', 'steepest first');
});

test('an example hook is shown but never changes the fingerprint', () => {
  const row = example => ({
    probe: 'react_update_queues',
    component: 'C',
    counts: [0, 10, 20, 30],
    example,
  });
  const [a] = probeFindings([row('longest queue: state #3, setOpen')]);
  const [b] = probeFindings([row('longest queue: state #1, setValue')]);
  assert.equal(a.kind, 'probe');
  assert.deepEqual(a.keys, {probe: 'react_update_queues:C'});
  assert.equal(a.fingerprint, b.fingerprint);
  assert.equal(a.example, 'longest queue: state #3, setOpen');
});

/** A hook queue whose pending list holds `n` update records. */
function queueOf(n) {
  let head = null;
  for (let i = 0; i < n; i++) {
    head = {
      action: false,
      lane: 'DefaultLane',
      hasEagerState: true,
      eagerState: false,
      next: head,
    };
  }
  return {pending: head, lanes: 0};
}

const files = [10, 20, 30, 40].map((n, i) => {
  globalThis.__probeFindingFixture = queueOf(n);
  return v8.writeHeapSnapshot(
    path.join(dir, `rung_0${i}_c${i * 10}.heapsnapshot`),
  );
});
delete globalThis.__probeFindingFixture;
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    rungs: files.map((p, i) => ({index: i, path: p, cycles: i * 10})),
  }),
);

let probeFingerprint = null;

test('the probe lists the growing queue as a finding with a fingerprint', async () => {
  const res = await handlerOf(registerReactUpdateQueues)({run_dir: dir});
  const text = textOf(res);
  const found = res.structuredContent?.probe_findings;
  assert.ok(Array.isArray(found) && found.length === 1, text);
  const [f] = found;
  assert.equal(f.kind, 'probe');
  assert.deepEqual(f.keys, {probe: 'react_update_queues:(unattributed)'});
  assert.equal(f.slope, 1);
  assert.ok(f.retained_bytes > 0);
  assert.match(text, /### Probe findings/);
  assert.match(
    text,
    new RegExp(`\\*\\*Probe findings \\(1\\): \`${f.fingerprint}\``),
  );
  probeFingerprint = f.fingerprint;
  // Kept for these rungs, in memory and beside the round.
  assert.equal(probeFindingsFor(files, dir)?.[0]?.fingerprint, f.fingerprint);
  assert.ok(fs.existsSync(path.join(dir, 'analysis', 'probe-findings.json')));
});

test('the fingerprint is the one finding_index computes for kind + keys', async () => {
  const index = handlerOf(registerFindingIndex);
  const res = await index({
    action: 'record',
    kind: 'probe',
    keys: {probe: 'react_update_queues:(unattributed)'},
    status: 'candidate',
  });
  assert.match(textOf(res), new RegExp(probeFingerprint), textOf(res));
});

test('the leak report on the same rungs lists and records the probe findings', async () => {
  const recordFile = path.join(dir, 'records.jsonl');
  process.env.MEMLAB_RECORD_FILE = recordFile;
  try {
    const res = await handlerOf(registerLeakReport)({
      run_dir: dir,
      min_growth_count: 1000000,
      auto_baseline: false,
    });
    const text = textOf(res);
    assert.match(text, /### Probe findings/, text);
    assert.equal(
      res.structuredContent?.probe_findings?.[0]?.fingerprint,
      probeFingerprint,
    );
    const records = fs
      .readFileSync(recordFile, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l))
      .filter(r => r.kind === 'leak_report');
    assert.equal(records.length, 1);
    assert.equal(
      records[0].data.probe_findings?.[0]?.fingerprint,
      probeFingerprint,
    );
  } finally {
    delete process.env.MEMLAB_RECORD_FILE;
  }
});

test('each rung set keeps its own findings in the round file', async () => {
  const {rememberProbeFindings} = await load('probe-findings.js');
  const arms = fs.mkdtempSync(path.join(dir, 'arms-'));
  const off = files.slice(0, 2);
  const on = files.slice(1);
  rememberProbeFindings(off, [{fingerprint: 'off-1'}], arms);
  rememberProbeFindings(on, [], arms);
  const saved = JSON.parse(
    fs.readFileSync(path.join(arms, 'analysis', 'probe-findings.json'), 'utf8'),
  );
  assert.equal(saved.sets.length, 2);
  assert.deepEqual(saved.sets.find(s => s.findings.length === 1).findings, [
    {fingerprint: 'off-1'},
  ]);
});

test('a rung rewritten since the probe ran has no probe findings', () => {
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(files[1], later, later);
  assert.equal(probeFindingsFor(files, dir), null);
});
