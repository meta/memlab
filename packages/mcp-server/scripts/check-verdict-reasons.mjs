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
 * Unit tests for the reasons printed under a round's audit verdict
 * (round-audit.ts `verdictReasonLines`, the battery digest and
 * `memlab_round_digest`): a round that is not TRUSTWORTHY says why on the
 * lines right under the verdict, in every output a reader sees.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'round-audit.js'))) {
  console.error(
    'check-verdict-reasons: dist/tools/round-audit.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {auditManifest, verdictReasonLines, registerRoundAudit} = await load(
  'tools/round-audit.js',
);
const {registerRoundDigest} = await load('tools/round-digest.js');
const {digestFor, freshAuditRows} = await load('tools/analysis-battery.js');

function handlerOf(register) {
  let handler;
  register({
    tool: (_name, _description, _schema, cb) => {
      handler = cb;
    },
  });
  return handler;
}
const textOf = r => r.content.map(c => c.text ?? '').join('\n');

const base = () => ({
  run_id: 'r509',
  rungs: [0, 1, 2, 3, 4].map(index => ({
    index,
    path: `/nonexistent/rung_${index}.heapsnapshot`,
    cycles: index * 10,
  })),
  steps: {open: {attempted: 40, landed: 40, rate: 1}},
  gating_summary: {declared: 1, verified: 1, absent: 0},
  totals: {cycles: 40, ok: 40},
});
const voidFault = () => ({
  ...base(),
  faults: {
    kinds: ['codeload-fail'],
    matched_requests: {'codeload-fail': 0},
    window: [15, 35],
  },
});

function roundDir(manifest) {
  const sweep = fs.mkdtempSync(path.join(os.tmpdir(), 'verdict-reasons-'));
  const dir = path.join(sweep, manifest.run_id);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(manifest));
  return dir;
}

test('every blocking check is a bullet; caveats only when nothing blocks', () => {
  const lines = verdictReasonLines(auditManifest(voidFault()).checks);
  assert.ok(lines.length >= 1);
  assert.ok(
    lines.every(l => l.startsWith('- ❌ **')),
    lines.join('\n'),
  );
  assert.match(
    lines.join('\n'),
    /- ❌ \*\*faults\*\*: fault codeload-fail matched 0 requests/,
  );
  assert.deepEqual(
    verdictReasonLines([
      {name: 'a', status: 'ok', detail: 'fine'},
      {name: 'b', status: 'caveat', detail: 'careful'},
      {name: 'c', status: 'info', detail: 'fyi'},
    ]),
    ['- ⚠️ **b**: careful'],
  );
  assert.deepEqual(
    verdictReasonLines([{name: 'a', status: 'ok', detail: 'fine'}]),
    [],
  );
});

test('the round audit, and the battery digest of it, carry the reason', async () => {
  const dir = roundDir(voidFault());
  const text = textOf(await handlerOf(registerRoundAudit)({run_dir: dir}));
  const lines = text.split('\n');
  const at = lines.indexOf('**Verdict: UNTRUSTWORTHY**');
  assert.ok(at >= 0, text);
  assert.match(
    lines[at + 1],
    /^- ❌ \*\*faults\*\*: fault codeload-fail matched 0 requests/,
  );
  const digest = digestFor('memlab_round_audit', text);
  assert.equal(digest[0], '**Verdict: UNTRUSTWORTHY**');
  assert.ok(
    digest.some(l => /^- ❌ \*\*faults\*\*/.test(l)),
    digest.join('\n'),
  );
  assert.ok(!digest.some(l => l.startsWith('| ✅')), digest.join('\n'));
  // A blocking reason is never collapsed as "unchanged since" another round.
  const fresh = freshAuditRows(dir, digest);
  assert.ok(
    fresh.some(l => /^- ❌ \*\*faults\*\*/.test(l)),
    fresh.join('\n'),
  );
});

test('round_digest prints the reason under the verdict, in both formats', async () => {
  const dir = roundDir(voidFault());
  const handler = handlerOf(registerRoundDigest);
  const table = textOf(
    await handler({
      run_dir: dir,
      include_analysis: false,
      max_metrics: 25,
      format: 'table',
      compact: false,
    }),
  );
  assert.match(
    table,
    /\*\*Audit verdict: UNTRUSTWORTHY\*\*\n- ❌ \*\*faults\*\*: fault codeload-fail matched 0 requests/,
  );
  // Not repeated in the table below it.
  assert.doesNotMatch(table, /\| faults\s+\| BLOCKING/);
  const doc = textOf(
    await handler({
      run_dir: dir,
      include_analysis: false,
      max_metrics: 25,
      format: 'doc_markdown',
    }),
  );
  assert.match(
    doc,
    /- \*\*Audit:\*\* UNTRUSTWORTHY \(blocking: [^)]*faults[^)]*\)\.\n {2}- ❌ \*\*faults\*\*: fault codeload-fail/,
  );
});

test('a trustworthy round prints no reason bullets', async () => {
  const dir = roundDir({
    ...base(),
    settle_rung: {
      path: '/nonexistent/rung_99_settle.heapsnapshot',
      after_rung_index: 4,
    },
  });
  const text = textOf(await handlerOf(registerRoundAudit)({run_dir: dir}));
  const lines = text.split('\n');
  const at = lines.findIndex(l => l.startsWith('**Verdict: '));
  assert.ok(at >= 0);
  assert.ok(!/^- (❌|⚠️) /.test(lines[at + 1] ?? ''), lines[at + 1]);
});
