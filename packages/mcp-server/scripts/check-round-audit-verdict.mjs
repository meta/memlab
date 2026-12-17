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
 * Unit tests for the round audit verdict (tools/round-audit.ts): the reload
 * between A/B arms is not a ladder split, a caveat unchanged since an
 * earlier round of the sweep does not decide this round's verdict, and a
 * zero-interaction control round is not caveated for having no steps.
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
    'check-round-audit-verdict: dist/tools/round-audit.js is missing; build first.',
  );
  process.exit(1);
}
const {auditManifest, withStanding} = await import(
  pathToFileURL(path.join(dist, 'tools', 'round-audit.js')).href
);

const rung = (index, extra = {}) => ({
  index,
  path: `/nonexistent/rung_${index}.heapsnapshot`,
  ...extra,
});
const base = () => ({
  rungs: [0, 1, 2, 3, 4, 5].map(i => rung(i)),
  steps: {open: {attempted: 10, landed: 10, rate: 1}},
  gating_summary: {declared: 1, verified: 1, absent: 0},
  totals: {cycles: 60, ok: 60},
});
const ab = () => ({
  ...base(),
  rungs: [0, 1, 2, 3, rung(4, {isolate_restarted: true}), 5, 6, 7].map(r =>
    typeof r === 'number' ? rung(r) : r,
  ),
  ladder_splits_after_rung: [3],
  ab: {
    off: {prop: 'p', rungs: [0, 1, 2, 3], cycles: 30},
    on: {prop: 'p', rungs: [4, 5, 6, 7], cycles: 30},
  },
  caveats: [
    'LADDER SPLIT: the page reloaded between rung 3 and rung 4 (longtasks 9 -> 1).',
  ],
});
const status = (audit, name) => audit.checks.find(c => c.name === name)?.status;

test('a zero-interaction control round has no steps to land', () => {
  const idle = {
    ...base(),
    steps: {},
    input_methods: {'app-idle-control': 'none'},
  };
  assert.equal(status(auditManifest(idle), 'per-step landing'), 'ok');
  assert.equal(auditManifest(idle).verdict, 'TRUSTWORTHY');
  const driven = {...base(), steps: {}, input_methods: {'app-tabs': 'in-page'}};
  assert.equal(status(auditManifest(driven), 'per-step landing'), 'caveat');
  const mixed = {
    ...base(),
    steps: {},
    input_methods: {'app-idle-control': 'none', 'app-tabs': 'in-page'},
  };
  assert.equal(status(auditManifest(mixed), 'per-step landing'), 'caveat');
});

test('the reload between A/B arms is not a split', () => {
  const audit = auditManifest(ab());
  assert.equal(status(audit, 'ladder continuity'), 'ok');
  assert.match(
    audit.checks.find(c => c.name === 'ladder continuity').detail,
    /2 segments \(A\/B arms: OFF rungs 0–3, ON rungs 4–7\), each continuous/,
  );
  assert.equal(status(audit, 'A/B arms'), 'ok');
  assert.equal(status(audit, 'recorded caveats'), undefined);
  assert.equal(audit.verdict, 'TRUSTWORTHY');
});

test('a reload inside an arm still blocks', () => {
  const m = ab();
  m.ladder_splits_after_rung = [3, 5];
  assert.equal(status(auditManifest(m), 'ladder continuity'), 'blocking');
});

test('a broken arm blocks', () => {
  const m = ab();
  m.ab.on = {prop: 'p', rungs: [4], cycles: 0};
  const audit = auditManifest(m);
  assert.equal(status(audit, 'A/B arms'), 'blocking');
  assert.equal(audit.verdict, 'UNTRUSTWORTHY');
  const missing = ab();
  delete missing.ab.on;
  assert.equal(status(auditManifest(missing), 'A/B arms'), 'blocking');
});

test('an OFF → ON → OFF round checks both reloads and all three arms', () => {
  const m = ab();
  m.rungs = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(i =>
    rung(i, i === 4 || i === 8 ? {isolate_restarted: true} : {}),
  );
  m.ladder_splits_after_rung = [3, 7];
  m.ab.off2 = {prop: 'p', rungs: [8, 9, 10, 11], cycles: 30};
  m.caveats.push(
    'LADDER SPLIT: the page reloaded between rung 7 and rung 8 (longtasks 9 -> 1).',
  );
  const audit = auditManifest(m);
  assert.equal(status(audit, 'ladder continuity'), 'ok');
  assert.match(
    audit.checks.find(c => c.name === 'ladder continuity').detail,
    /3 segments \(A\/B arms: OFF rungs 0–3, ON rungs 4–7, OFF again rungs 8–11\)/,
  );
  assert.match(
    audit.checks.find(c => c.name === 'A/B arms').detail,
    /All three/,
  );
  assert.equal(audit.verdict, 'TRUSTWORTHY');
  m.ab.off2 = {prop: 'p', rungs: [8], cycles: 5};
  assert.equal(status(auditManifest(m), 'A/B arms'), 'blocking');
});

test('a non-A/B round with `ab: {}` is judged as one ladder', () => {
  const m = {...base(), ab: {}, ladder_splits_after_rung: [2]};
  const audit = auditManifest(m);
  assert.equal(status(audit, 'A/B arms'), undefined);
  assert.equal(status(audit, 'ladder continuity'), 'blocking');
});

test('a request fault that matched nothing blocks', () => {
  const m = {
    ...base(),
    faults: {
      kinds: ['hidden', 'xhr-fail'],
      failed_requests: 0,
      matched_requests: {'xhr-fail': 0},
      xhr_patterns: ['*/ajax/bootloader-endpoint/*'],
    },
  };
  const audit = auditManifest(m);
  assert.equal(status(audit, 'faults'), 'blocking');
  assert.match(
    audit.checks.find(c => c.name === 'faults').detail,
    /fault xhr-fail matched 0 requests \(xhr pattern `\*\/ajax\/bootloader-endpoint\/\*`\)/,
  );
  assert.equal(audit.verdict, 'UNTRUSTWORTHY');
  m.faults.matched_requests = {'xhr-fail': 76};
  assert.equal(status(auditManifest(m), 'faults'), 'ok');
  // An older round: only the total.
  const old = {...base(), faults: {kinds: ['xhr-fail'], failed_requests: 0}};
  assert.equal(status(auditManifest(old), 'faults'), 'blocking');
  const hidden = {...base(), faults: {kinds: ['hidden'], failed_requests: 0}};
  assert.equal(status(auditManifest(hidden), 'faults'), undefined);
});

test('a codeload-fail miss is not blamed on the xhr pattern', () => {
  const m = {
    ...base(),
    faults: {
      kinds: ['codeload-fail', 'xhr-fail'],
      matched_requests: {'codeload-fail': 0, 'xhr-fail': 76},
      xhr_patterns: ['*/api/*'],
    },
  };
  const detail = auditManifest(m).checks.find(c => c.name === 'faults').detail;
  assert.match(detail, /fault codeload-fail matched 0 requests\. /);
  assert.match(detail, /--fault-dwell/);
  assert.doesNotMatch(detail, /xhr pattern|--fault-xhr-pattern/);
});

function sweep(rounds) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-standing-'));
  for (const [name, m] of Object.entries(rounds)) {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(
      path.join(dir, name, 'run.json'),
      JSON.stringify({run_id: name, ...m}),
    );
  }
  return dir;
}

const warm = {isolate_age_at_baseline: {ms_since_navigation: 400_000}};
const DEAD = 'DEAD PROP: web_x is read by no served code';

test('standing caveats do not decide the verdict', () => {
  const dir = sweep({
    r9: {...base(), ...warm, caveats: [DEAD]},
    r10: {...base(), ...warm, caveats: [DEAD]},
    r11: {...base(), ...warm, caveats: [DEAD]},
  });
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'r11', 'run.json')));
  const plain = auditManifest(m);
  assert.equal(plain.verdict, 'CAVEATED');
  const s = withStanding(path.join(dir, 'r11'), m, plain);
  assert.equal(s.verdict, 'TRUSTWORTHY');
  assert.deepEqual(s.standingCaveats, [{text: DEAD, since: 'r9'}]);
  assert.deepEqual(s.roundCaveats, []);
  assert.equal(status(s, 'baseline isolate age'), 'info');
  assert.match(
    s.checks.find(c => c.name === 'baseline isolate age').detail,
    /unchanged since r9/,
  );
});

test('a caveat new in this round still decides it', () => {
  const dir = sweep({
    r9: {...base(), caveats: [DEAD]},
    r10: {...base(), ...warm, caveats: [DEAD, 'something new']},
  });
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'r10', 'run.json')));
  const s = withStanding(path.join(dir, 'r10'), m, auditManifest(m));
  assert.equal(s.verdict, 'CAVEATED');
  assert.deepEqual(s.roundCaveats, ['something new']);
  assert.equal(status(s, 'baseline isolate age'), 'caveat');
  assert.match(
    s.checks.find(c => c.name === 'recorded caveats').detail,
    /1 caveat\(s\) specific to this round .*1 more unchanged since r9/,
  );
});

test('a round-quality caveat is never standing', () => {
  const weak = {
    ...base(),
    steps: {open: {attempted: 10, landed: 2, rate: 0.2}},
  };
  const dir = sweep({r1: weak, r2: weak});
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'r2', 'run.json')));
  const s = withStanding(path.join(dir, 'r2'), m, auditManifest(m));
  assert.equal(status(s, 'per-step landing'), 'caveat');
  assert.equal(s.verdict, 'CAVEATED');
});

test('a standing check must match the earlier detail, not just its name', () => {
  const absent = (...props) => ({
    gating_summary: {
      declared: 2,
      verified: 2 - props.length,
      absent: props.length,
      absent_props: props,
    },
  });
  const dir = sweep({
    r9: {...base(), ...absent('web_x'), ...warm},
    r10: {
      ...base(),
      ...absent('web_y'),
      isolate_age_at_baseline: {ms_since_navigation: 900_000},
    },
  });
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'r10', 'run.json')));
  const s = withStanding(path.join(dir, 'r10'), m, auditManifest(m));
  assert.equal(status(s, 'gating'), 'caveat');
  assert.equal(s.verdict, 'CAVEATED');
  // An older warm isolate is the same caveat.
  assert.equal(status(s, 'baseline isolate age'), 'info');
});

test('a fault cold start split is the measurement, not a broken ladder', () => {
  const cold = (after, extra = {}) => ({
    ...base(),
    rungs: [0, 1, 2, rung(3, {isolate_restarted: true}), 4, 5].map(r =>
      typeof r === 'number' ? rung(r) : r,
    ),
    ladder_splits_after_rung: [after],
    faults: {
      kinds: ['codeload-fail'],
      matched_requests: {'codeload-fail': 9},
      window: [15, 35],
      cold_start: {at_cycle: 15, after_rung: 2, reloaded: true},
    },
    ...extra,
  });
  const ok = auditManifest(cold(2));
  assert.equal(status(ok, 'ladder continuity'), 'ok');
  assert.match(
    ok.checks.find(c => c.name === 'ladder continuity').detail,
    /reload after rung 2 is the fault cold start \(the page reloaded at c15/,
  );
  // Another reload in the same round still blocks.
  const stray = cold(2);
  stray.ladder_splits_after_rung = [0, 2];
  assert.equal(status(auditManifest(stray), 'ladder continuity'), 'blocking');
  // A split where the cold start did not happen is not explained by it.
  assert.equal(status(auditManifest(cold(3)), 'ladder continuity'), 'blocking');
  // A segment with one rung has no rate of its own.
  const short = cold(2);
  short.faults.cold_start.after_rung = 0;
  short.ladder_splits_after_rung = [0];
  short.rungs = short.rungs.map(r => ({
    ...r,
    isolate_restarted: r.index === 1,
  }));
  const s = auditManifest(short);
  assert.equal(status(s, 'ladder continuity'), 'caveat');
  assert.match(
    s.checks.find(c => c.name === 'ladder continuity').detail,
    /fewer than 2 rungs/,
  );
});

test('media the browser blocked on its own is caveated, in a --block-url round too; --block-url blocks are not', () => {
  const traced = (patterns, extra = {}) => ({
    ...base(),
    network_trace: {patterns},
    ...extra,
  });
  const media = reasons => ({
    glob: '*/v/t6*',
    media: true,
    requests: 66,
    finished: 21,
    failed: 0,
    blocked: 45,
    ...(reasons != null ? {blocked_reasons: reasons} : {}),
    errors: {},
  });
  const bad = auditManifest(traced([media({'mixed-content': 45})]));
  assert.equal(status(bad, 'media requests'), 'caveat');
  const detail = bad.checks.find(c => c.name === 'media requests').detail;
  assert.match(
    detail,
    /^≥50% of media requests were blocked by the browser, not by `--block-url` \(environment\): 45 of 66/,
  );
  assert.match(
    detail,
    /66 request\(s\), 0 failed \(0%\), 45 blocked \(mixed-content ×45\)/,
  );
  // Blocked by the round's own --block-url: an info row naming it.
  const own = auditManifest(traced([media({inspector: 45})]));
  assert.equal(status(own, 'media requests'), 'info');
  assert.match(
    own.checks.find(c => c.name === 'media requests').detail,
    /45 blocked \(--block-url ×45\)/,
  );
  // Reasons recorded in a round that blocks other URLs: the browser's own
  // blocks still caveat it.
  const elsewhere = auditManifest(
    traced([media({'mixed-content': 45})], {
      config: {block_url: ['*/ajax/bz*']},
    }),
  );
  assert.equal(status(elsewhere, 'media requests'), 'caveat');
  const mixed = auditManifest(
    traced([media({inspector: 20, 'mixed-content': 25})], {
      config: {block_url: ['*/v/t6*']},
    }),
  );
  assert.equal(status(mixed, 'media requests'), 'info');
  // An older record without reasons, in a round run with --block-url.
  const old = auditManifest(
    traced([media(null)], {config: {block_url: ['*/v/t6*']}}),
  );
  assert.equal(status(old, 'media requests'), 'info');
  assert.match(
    old.checks.find(c => c.name === 'media requests').detail,
    /45 blocked \(reason not recorded\)/,
  );
});

test('a traced round where most media requests failed is caveated as environment', () => {
  const traced = patterns => ({...base(), network_trace: {patterns}});
  const media = (requests, finished, failed) => ({
    glob: '*/media/*',
    media: true,
    requests,
    finished,
    failed,
    errors: {'net::ERR_NAME_NOT_RESOLVED': failed},
  });
  const bad = auditManifest(traced([media(270, 10, 260)]));
  assert.equal(status(bad, 'media requests'), 'caveat');
  assert.equal(bad.verdict, 'CAVEATED');
  const detail = bad.checks.find(c => c.name === 'media requests').detail;
  assert.match(
    detail,
    /^≥50% of media requests failed \(environment\): 260 of 270/,
  );
  assert.match(detail, /net::ERR_NAME_NOT_RESOLVED ×260/);
  // Working media, too few requests, or a failing non-media glob: info only.
  assert.equal(
    status(auditManifest(traced([media(100, 95, 5)])), 'media requests'),
    'info',
  );
  assert.equal(
    status(auditManifest(traced([media(5, 0, 5)])), 'media requests'),
    'info',
  );
  assert.equal(
    status(
      auditManifest(traced([{...media(100, 0, 100), media: false}])),
      'media requests',
    ),
    'info',
  );
  // No trace, no row.
  assert.equal(status(auditManifest(base()), 'media requests'), undefined);
});

test('an app that declares no gates has nothing to verify', () => {
  const m = base();
  delete m.gating_summary;
  assert.equal(status(auditManifest(m), 'gating'), 'caveat');
  m.gating_registry_empty = true;
  const audit = auditManifest(m);
  assert.equal(status(audit, 'gating'), 'ok');
  assert.match(
    audit.checks.find(c => c.name === 'gating').detail,
    /declares no gates/,
  );
  assert.equal(audit.verdict, 'TRUSTWORTHY');
});

test('the gating memory stamp is an INFO row that does not move the verdict', () => {
  const memory = {
    app: 'web-app',
    rev: 412,
    digest: 'a298e755',
    gates_digest: '9f1c0d2e',
    gates: 13,
    pulled_at: '2026-12-07T20:01:00Z',
  };
  const audit = auditManifest({...base(), memory});
  const row = audit.checks.find(c => c.name === 'gating memory');
  assert.equal(row.status, 'info');
  assert.match(row.detail, /web-app memory, rev 412, digest a298e755/);
  assert.match(row.detail, /gates_digest 9f1c0d2e \(13 gate\(s\)\)/);
  assert.equal(audit.verdict, auditManifest(base()).verdict);
  const stale = auditManifest({
    ...base(),
    memory: {...memory, stale: 'memory pull failed (down)'},
  }).checks.find(c => c.name === 'gating memory');
  assert.match(
    stale.detail,
    /Fallback snapshot: memory pull failed \(down\)\./,
  );
  assert.equal(
    auditManifest(base()).checks.find(c => c.name === 'gating memory'),
    undefined,
  );
  assert.equal(
    auditManifest({...base(), memory: {}}).checks.find(
      c => c.name === 'gating memory',
    ),
    undefined,
  );
});

test('server-side gates are verified from gate_state.json, not assumed', () => {
  const serverSide = () => ({
    ...base(),
    gating_mechanism: 'gk_allowlist',
    gating_summary: {
      declared: 5,
      server_side: ['gate_a', 'gate_b', 'gate_c', 'gate_d', 'gate_e'].map(
        gate => ({gate}),
      ),
    },
  });
  const gating = audit => audit.checks.find(c => c.name === 'gating');
  const allTrue = () =>
    Object.fromEntries(
      ['gate_a', 'gate_b', 'gate_c', 'gate_d', 'gate_e'].map(g => [g, true]),
    );
  // Before: "0/5 prop(s) verified in-page ... every declared prop applied
  // and read back", status ok, although nothing was applied in-page.
  const none = gating(auditManifest(serverSide()));
  assert.equal(none.status, 'caveat');
  assert.match(
    none.detail,
    /^0\/5 declared gate\(s\) verified out of band: there is no gate_state\.json/,
  );
  assert.doesNotMatch(none.detail, /every declared prop applied/);

  const state = {
    verified_in_page: {gate_a: true, gate_b: true},
    verified_via_resolved_config: {
      gate_c: 'config.timeout === 10000',
      gate_d: 'config.flag === true',
    },
    not_verified: {gate_e: 'no element on the page to read it from'},
  };
  const partial = gating(auditManifest(serverSide(), state));
  assert.equal(partial.status, 'caveat');
  assert.match(
    partial.detail,
    /^4\/5 declared gate\(s\) verified out of band \(gate_state\.json: 2 in-page, 2 via the resolved config\); 1 NOT verified: gate_e \(no element on the page to read it from\)/,
  );

  const all = gating(
    auditManifest(serverSide(), {
      ...state,
      not_verified: {},
      verified_in_page: {...state.verified_in_page, gate_e: true},
    }),
  );
  assert.equal(all.status, 'ok');
  assert.match(all.detail, /^5\/5 declared gate\(s\) verified out of band/);

  const missing = gating(
    auditManifest(serverSide(), {verified_in_page: {gate_a: true}}),
  );
  assert.equal(missing.status, 'caveat');
  assert.match(missing.detail, /^1\/5 declared/);
  assert.match(
    missing.detail,
    /4 NOT verified: gate_b \(not in gate_state\.json\)/,
  );

  const wrong = gating(
    auditManifest(serverSide(), {...state, verified_in_page: {gate_a: false}}),
  );
  assert.equal(wrong.status, 'blocking');
  assert.match(wrong.detail, /1 gate\(s\) read back as FALSE \(gate_a\)/);

  // A config entry for the same gate does not hide the in-page FALSE.
  const hidden = gating(
    auditManifest(serverSide(), {
      verified_in_page: {...allTrue(), gate_a: false},
      verified_via_resolved_config: {gate_a: 'cfg ok'},
    }),
  );
  assert.equal(hidden.status, 'blocking');
  assert.match(hidden.detail, /1 gate\(s\) read back as FALSE \(gate_a\)/);

  // An A/B round with no gate_state.json may have run its fix arm with the
  // fix off: that blocks, where a plain round only caveats.
  const abNone = gating(
    auditManifest({
      ...serverSide(),
      ab: {off: {rungs: [0, 1]}, on: {rungs: [2, 3]}},
    }),
  );
  assert.equal(abNone.status, 'blocking');
  assert.match(
    abNone.detail,
    /this is an A\/B round, whose fix arm may have run/,
  );
  assert.equal(
    gating(auditManifest({...serverSide(), ab: {}})).status,
    'caveat',
  );

  // An older runner wrote an in-page `verified: 0` on a server-gated round:
  // still judged from gate_state.json, never "0/5 ... read back" at ok.
  const legacy = gating(
    auditManifest({
      ...serverSide(),
      gating_summary: {...serverSide().gating_summary, verified: 0},
    }),
  );
  assert.equal(legacy.status, 'caveat');
  assert.match(legacy.detail, /^0\/5 declared gate\(s\) verified out of band/);

  // A runner that applied its gates in-page keeps its own summary.
  assert.equal(gating(auditManifest(base(), state)).status, 'ok');
  assert.match(
    gating(auditManifest(base(), state)).detail,
    /^1\/1 prop\(s\) verified in-page/,
  );
});

test('in-page gating: props not read back caveat the row', () => {
  const gating = summary =>
    auditManifest({
      ...base(),
      gating_mechanism: 'abprop',
      gating_summary: summary,
    }).checks.find(c => c.name === 'gating');
  const zero = gating({declared: 6, verified: 0, absent: 0});
  assert.equal(zero.status, 'caveat');
  assert.match(
    zero.detail,
    /^0\/6 prop\(s\) verified in-page\. 6 declared prop\(s\) were not read back/,
  );
  assert.doesNotMatch(zero.detail, /every declared prop applied/);
  const all = gating({declared: 6, verified: 6, absent: 0});
  assert.equal(all.status, 'ok');
  assert.match(all.detail, /every declared prop applied and read back/);
  const absent = gating({
    declared: 6,
    verified: 5,
    absent: 1,
    absent_props: ['p6'],
  });
  assert.equal(absent.status, 'caveat');
  assert.doesNotMatch(absent.detail, /not read back/);
});

test('round_digest reads gate_state.json like round_audit', async () => {
  const {roundJson} = await import(
    pathToFileURL(path.join(dist, 'tools', 'round-digest.js')).href
  );
  const {readGateState} = await import(
    pathToFileURL(path.join(dist, 'tools', 'round-audit.js')).href
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-gate-state-'));
  const gates = ['gate_a', 'gate_b'];
  const manifest = {
    ...base(),
    gating_mechanism: 'gk_allowlist',
    gating_summary: {declared: 2, server_side: gates.map(gate => ({gate}))},
  };
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(manifest));
  const gating = json =>
    [...json.audit.blocking, ...json.audit.caveats].find(
      c => c.name === 'gating',
    );
  assert.match(gating(roundJson(dir, manifest)).detail, /no gate_state\.json/);
  fs.writeFileSync(
    path.join(dir, 'gate_state.json'),
    JSON.stringify({verified_in_page: {gate_a: true, gate_b: true}}),
  );
  const json = roundJson(dir, manifest);
  assert.equal(gating(json), undefined, JSON.stringify(json.audit));
  assert.equal(
    json.audit.verdict,
    auditManifest(manifest, readGateState(dir)).verdict,
  );
  fs.writeFileSync(path.join(dir, 'gate_state.json'), '{not json');
  assert.throws(() => roundJson(dir, manifest), /not valid JSON/);
  fs.rmSync(dir, {recursive: true, force: true});
});
