/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  caveatId,
  caveatRef,
  isPresetGatingCaveat,
  splitRepeatedCaveats,
} from '../caveat-id.js';
import fs from 'fs';
import path from 'path';
import {z} from 'zod';
import {
  errorResult,
  escapeRegExp,
  formatNumber,
  markdownTable,
  toolResult,
} from '../utils.js';
import {readSidecar} from '../snapshot-index.js';
import {noteRecord} from '../session-record.js';
import {loadFindingIndex, workstreamFromRun} from './finding-index.js';
import {settleNewDocumentNote, settleNewDocumentOf} from '../run-manifest.js';

/**
 * `info` does NOT move the verdict.
 *
 * It exists for observations that are real but unresolved — a note whose truth
 * depends on a number the runner cannot compute. Reporting those as `caveat`
 * made the verdict CAVEATED on rounds that were fine, and a verdict that is
 * wrong most of the time stops being read.
 */
export type CheckStatus = 'ok' | 'caveat' | 'blocking' | 'info';

export interface AuditCheck {
  name: string;
  status: CheckStatus;
  detail: string;
}

interface RunManifest {
  run_id?: string;
  /**
   * Milliseconds since navigation when the BASELINE rung was taken.
   *
   * A proxy for how saturated the V8 isolate already was, and the runner has
   * logged it since it started recording it — as a LOG LINE. Two rounds of
   * the same driven surface measured +281.8 selector-cache nodes/cycle on a
   * freshly loaded page and +106.5 on one already driven for hundreds of
   * cycles: a 2.6x spread with no code difference. Comparing those two rates
   * compares two different experiments, and nothing in the audit said so.
   */
  isolate_age_at_baseline?: {ms_since_navigation?: number} | null;
  /** Each driven combo's input method; `none` is a zero-interaction control. */
  input_methods?: Record<string, string> | null;
  totals?: {cycles?: number; ok?: number; fail?: number};
  rungs?: Array<{
    index?: number;
    path?: string;
    isolate_restarted?: boolean;
    /** Elements showing the app's error fallback at this rung. */
    error_ui?: {count?: number; where?: string[]; error?: string} | null;
  }>;
  steps?: Record<
    string,
    {attempted?: number; landed?: number; errors?: number; rate?: number}
  >;
  ladder_splits_after_rung?: number[];
  mutates_content_per_cycle?: string[];
  gating_verified?: Record<string, unknown>;
  /**
   * How this round's gating is applied. `gk_allowlist` means the gates are
   * resolved SERVER-side and there is nothing for the runner to write in-page,
   * so an empty `gating_verified` is correct rather than a gap.
   */
  gating_mechanism?: string;
  /**
   * The app declares no gates at all (its preset's `gates: []`): there is
   * nothing to verify, so an empty `gating_verified` is not a gap.
   */
  gating_registry_empty?: boolean;
  /** {declared, verified, absent, absent_props} written by hunt_runner. */
  gating_summary?: {
    declared?: number;
    verified?: number;
    absent?: number;
    absent_props?: string[];
    /**
     * The declared gates when the app gates server-side (`gk_allowlist`):
     * the runner applies none of them in-page, so it writes no `verified`
     * count, and only `gate_state.json` can say which ones were on.
     */
    server_side?: Array<{gate?: string}>;
  };
  /**
   * The app-memory snapshot the round took its gates from, when the app keeps
   * them there: `rev` orders two snapshots, `gates_digest` is equal for two
   * rounds that applied the same gates, `stale` says it was a fallback.
   */
  memory?: {
    app?: string;
    rev?: number;
    digest?: string;
    gates_digest?: string;
    gates?: number;
    items?: number;
    pulled_at?: string;
    stale?: string;
  } | null;
  /** hunt_runner's served-source gate check: props no served code reads. */
  served_gates?: {dead?: string[]; not_served?: string[]};
  caveats?: string[];
  /** `combos` is what was DRIVEN: the runner drops combos that fail smoke. */
  config?: {combos?: string[]; block_url?: unknown};
  provisional_notes?: string[];
  stop_reason?: string;
  /** `dev_build: false` is a production-like (minified, __DEV__=0) round. */
  environment?: {dev_build?: boolean | null};
  settle_rung?: unknown;
  positive_controls?: unknown[];
  /** An A/B round's arms (hunt_runner --ab): rung indices and cycles per arm. */
  ab?: {
    off?: AbArmRecord;
    on?: AbArmRecord;
    off2?: AbArmRecord;
  } | null;
  /** The runner's `--fault` record: kinds, and requests each kind failed. */
  faults?: {
    kinds?: string[];
    failed_requests?: number;
    matched_requests?: Record<string, number>;
    xhr_patterns?: string[] | null;
    /**
     * The runner's deliberate reload before a fault window's first cycle, so
     * the window loads code cold. It splits the ladder after `after_rung`.
     */
    cold_start?: {
      at_cycle?: number;
      after_rung?: number | null;
      reloaded?: boolean;
    } | null;
  } | null;
  /** The runner's `--network-trace` record: request lifecycles per URL glob. */
  network_trace?: {
    patterns?: Array<{
      glob?: string;
      /** A media URL glob: its failure rate is an environment check. */
      media?: boolean;
      requests?: number;
      finished?: number;
      failed?: number;
      /** Loads the browser blocked, and its `blockedReason` counts. */
      blocked?: number;
      blocked_reasons?: Record<string, number>;
      errors?: Record<string, number>;
    }>;
  } | null;
  /** `--block-url` globs the round ran with. */
  url_blocks?: unknown;
}

/**
 * The rung a deliberate fault cold start split the ladder after, or null. That
 * split is the measurement, not a defect, so it does not block the round.
 */
export function coldStartSplit(m: RunManifest): number | null {
  const after = m.faults?.cold_start?.after_rung;
  return typeof after === 'number' ? after : null;
}

interface AbArmRecord {
  prop?: string;
  rungs?: number[];
  cycles?: number;
}

const MIN_ANALYZABLE_RUNGS = 3;
const WEAK_STEP_RATE = 0.5;

/**
 * Decide whether a completed round can carry a conclusion.
 *
 * The recurring failure is not a round that fails — it is a round that LOOKS
 * complete and is not. One run reported `165 ok / 135 fail`, was written up as
 * valid, and had two of its ten declared operations at 58/165 and 0/165. Another
 * was split down the middle by a page reload and read as "the app shrank, the
 * cleanest round on record". Every signal needed to catch both is already in the
 * manifest; nothing was reading it.
 *
 * Split out as a pure function so the adjudication is testable without a run.
 */
/**
 * Gating an operator verified out of band, read from `gate_state.json`.
 *
 * Not every app gates the way the runner can see. Comet's gates are server-side
 * GK allowlists, so `hunt_runner`'s gating manifest is empty BY DESIGN — and
 * this audit therefore reported "No verified gating recorded" on every
 * correctly-gated round, forever. A check that can never pass for a whole app
 * is worse than no check: it trains the reader to skip the one signal that is
 * supposed to mean the round is trustworthy.
 */
export interface ExternalGateState {
  /** Gate name -> the value observed IN-PAGE at runtime. */
  verified_in_page?: Record<string, unknown>;
  /** Gate name -> how it was verified, when not a plain in-page read. */
  verified_via_resolved_config?: Record<string, unknown>;
  /** Gate name -> why it could not be verified. Each one is a caveat. */
  not_verified?: Record<string, unknown>;
  note?: string;
}

/**
 * A round's `gate_state.json` (it sits next to run.json so it travels with
 * the round), or null when there is none. Throws on a file that is not valid
 * JSON: read as absent, it would silently downgrade the gating check. Every
 * audit of a round reads it, so `memlab_round_digest` and
 * `memlab_round_audit` give one verdict.
 */
export function readGateState(dir: string): ExternalGateState | null {
  const file = path.join(dir, 'gate_state.json');
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as ExternalGateState;
  } catch (err) {
    throw new Error(
      `${file} exists but is not valid JSON (${err instanceof Error ? err.message : String(err)}). ` +
        'Fix or remove it — treating it as absent would silently downgrade the gating check.',
    );
  }
}

/**
 * The gating check for a round whose declared gates are set out of band:
 * each one counts as verified only when `gate_state.json` records it (in-page
 * or via the resolved config) and not as `false`. A round that applied
 * nothing in-page used to read "0/N prop(s) verified in-page. The round ran
 * with every declared prop applied and read back." at status ok.
 */
export function outOfBandGatingCheck(
  summary: NonNullable<RunManifest['gating_summary']>,
  external: ExternalGateState | null | undefined,
  ab = false,
): AuditCheck {
  const declared = summary.declared ?? 0;
  const names = (summary.server_side ?? [])
    .map(g => g.gate)
    .filter((g): g is string => typeof g === 'string' && g !== '');
  const inPage = external?.verified_in_page ?? {};
  const viaConfig = external?.verified_via_resolved_config ?? {};
  const notVerified = external?.not_verified ?? {};
  // An in-page FALSE read-back blocks even when the resolved config also
  // lists the gate: the page is what the round measured.
  const readFalse = [
    ...new Set(
      [...Object.entries(inPage), ...Object.entries(viaConfig)]
        .filter(([, v]) => v === false)
        .map(([k]) => k),
    ),
  ];
  const good = (record: Record<string, unknown>) =>
    Object.keys(record).filter(k => record[k] !== false);
  const verified = new Set([...good(inPage), ...good(viaConfig)]);
  const recorded = new Set([
    ...Object.keys(inPage),
    ...Object.keys(viaConfig),
    ...Object.keys(notVerified),
  ]);
  const unrecorded = names.filter(n => !recorded.has(n));
  const verifiedCount =
    names.length > 0
      ? names.filter(n => verified.has(n)).length
      : Math.min(verified.size, declared);
  const lead = `${verifiedCount}/${declared} declared gate(s) verified out of band`;
  const serverSide =
    ' The app gates server-side, so the runner applies nothing in-page.';
  if (external == null) {
    // An A/B compares a fix arm against a control: with nothing showing the
    // fix's gates were on, the comparison may be of two control arms.
    return {
      name: 'gating',
      status: ab ? 'blocking' : 'caveat',
      detail:
        `${lead}: there is no gate_state.json next to run.json, so nothing shows ` +
        'the declared gates were on' +
        (ab
          ? ', and this is an A/B round, whose fix arm may have run with the fix off.'
          : '.') +
        serverSide +
        ' Verify them at runtime and write gate_state.json (keys: verified_in_page, ' +
        'verified_via_resolved_config, not_verified).',
    };
  }
  if (readFalse.length > 0) {
    return {
      name: 'gating',
      status: 'blocking',
      detail:
        `gate_state.json records ${readFalse.length} gate(s) read back as FALSE ` +
        `(${readFalse.join(', ')}). The round measured the wrong arm.`,
    };
  }
  const short = (v: unknown) => {
    const text = typeof v === 'string' ? v : JSON.stringify(v);
    return text.length > 120 ? `${text.slice(0, 117)}...` : text;
  };
  const gaps = [
    ...Object.entries(notVerified).map(([k, v]) => `${k} (${short(v)})`),
    ...unrecorded.map(n => `${n} (not in gate_state.json)`),
  ];
  return {
    name: 'gating',
    status: gaps.length > 0 || verifiedCount < declared ? 'caveat' : 'ok',
    detail:
      `${lead} (gate_state.json: ${good(inPage).length} in-page, ` +
      `${good(viaConfig).length} via the resolved config)` +
      (gaps.length > 0
        ? `; ${gaps.length} NOT verified: ${gaps.join('; ')}. Each is a gap in what this round can claim.`
        : '.') +
      serverSide,
  };
}

export function auditManifest(
  m: RunManifest,
  external?: ExternalGateState | null,
): {
  checks: AuditCheck[];
  verdict: 'TRUSTWORTHY' | 'CAVEATED' | 'UNTRUSTWORTHY';
} {
  const checks: AuditCheck[] = [];
  const rungs = m.rungs ?? [];

  checks.push(
    rungs.length >= MIN_ANALYZABLE_RUNGS
      ? {
          name: 'rung count',
          status: 'ok',
          detail: `${rungs.length} rungs — enough to separate a trend from a single GC-band sample.`,
        }
      : {
          name: 'rung count',
          status: 'blocking',
          detail:
            `${rungs.length} rung(s); ${MIN_ANALYZABLE_RUNGS} are needed. Two points make every series ` +
            'monotonic by construction. Record this round as UNANALYZED, not as "no leak".',
        },
  );

  const splits = m.ladder_splits_after_rung ?? [];
  const boundary = abBoundary(m);
  // The reload between an A/B round's arms is the one the A/B requires, not a
  // defect: judged as one ladder, every A/B round was UNTRUSTWORTHY.
  const coldAfter = coldStartSplit(m);
  const strays = splits.filter(
    s => s !== coldAfter && !boundary?.explainsSplit(s),
  );
  const restarted = rungs.filter(
    r =>
      r.isolate_restarted &&
      !boundary?.explainsRestart(r.index) &&
      !(coldAfter != null && r.index === coldAfter + 1),
  ).length;
  const coldShort =
    coldAfter != null &&
    (rungs.filter(r => (r.index ?? -1) <= coldAfter).length < 2 ||
      rungs.filter(r => (r.index ?? -1) > coldAfter).length < 2);
  checks.push(
    strays.length === 0 && restarted === 0 && coldAfter != null
      ? {
          name: 'ladder continuity',
          status: coldShort ? 'caveat' : 'ok',
          detail:
            `${splits.length + 1} segments. The reload after rung ${coldAfter} is the fault cold start ` +
            `(the page reloaded at c${m.faults?.cold_start?.at_cycle ?? '?'} so the fault window loads code cold), not a defect. ` +
            'Analyze each segment on its own (`segment: n`); the fault and its recovery are in the segment after the reload.' +
            (coldShort
              ? ' One segment has fewer than 2 rungs, so it has no rate of its own.'
              : ''),
        }
      : strays.length === 0 && restarted === 0
        ? {
            name: 'ladder continuity',
            status: 'ok',
            detail:
              boundary != null
                ? `${splits.length > 0 ? `${splits.length + 1} segments` : 'One isolate'} (A/B arms: ${boundary.arms})` +
                  `${splits.length > 0 ? ', each continuous. The reload between them is the one the A/B makes' : ''}. ` +
                  'Compare the arms by rate (`memlab_ab_compare`), not by a delta across the boundary.'
                : 'One isolate throughout — all rungs are comparable.',
          }
        : {
            name: 'ladder continuity',
            status: 'blocking',
            detail:
              `The page reloaded after rung(s) ${strays.join(', ')} (${restarted} rung(s) flagged)` +
              (boundary != null ? ', inside an A/B arm' : '') +
              '. Rungs across that boundary are DIFFERENT V8 isolates. Any delta spanning it is ' +
              'meaningless — analyze each segment on its own, or re-drive.',
          },
  );
  const armCheck = abArmCheck(m);
  if (armCheck != null) checks.push(armCheck);
  const fault = faultCheck(m);
  if (fault != null) checks.push(fault);
  const network = networkCheck(m);
  if (network != null) checks.push(network);

  const steps = m.steps ?? {};
  const stepNames = Object.keys(steps);
  const methods = Object.values(m.input_methods ?? {});
  if (
    stepNames.length === 0 &&
    methods.length > 0 &&
    methods.every(x => x === 'none')
  ) {
    checks.push({
      name: 'per-step landing',
      status: 'ok',
      detail:
        'A zero-interaction control round (every combo drives input `none`): it has no steps to land.',
    });
  } else if (stepNames.length === 0) {
    checks.push({
      name: 'per-step landing',
      status: 'caveat',
      detail:
        'The combo declared no steps, so there is no evidence any particular surface was ' +
        'actually exercised — only that the cycle returned true. Declare `Combo.steps` to ' +
        'make coverage checkable.',
    });
  } else {
    const dead = stepNames.filter(n => (steps[n].landed ?? 0) === 0);
    const weak = stepNames.filter(
      n => (steps[n].landed ?? 0) > 0 && (steps[n].rate ?? 1) < WEAK_STEP_RATE,
    );
    const raised = stepNames.filter(n => (steps[n].errors ?? 0) > 0);
    if (dead.length > 0) {
      checks.push({
        name: 'per-step landing',
        status: 'blocking',
        detail:
          `${dead.length} declared step(s) NEVER landed: ${dead.join(', ')}. ` +
          'The ladder says nothing about those surfaces, however many cycles ran.',
      });
    } else if (weak.length > 0) {
      checks.push({
        name: 'per-step landing',
        status: 'caveat',
        detail:
          `${weak.length} step(s) landed below ${WEAK_STEP_RATE * 100}%: ` +
          weak
            .map(n => `${n} ${steps[n].landed}/${steps[n].attempted}`)
            .join(', ') +
          '. Those surfaces are barely exercised; scope the conclusion accordingly.',
      });
    } else {
      checks.push({
        name: 'per-step landing',
        status: 'ok',
        detail: `All ${stepNames.length} declared step(s) landed on the majority of cycles.`,
      });
    }
    if (raised.length > 0) {
      checks.push({
        name: 'step exceptions',
        status: 'caveat',
        detail:
          `${raised.length} step(s) RAISED at least once: ${raised.join(', ')}. ` +
          'An exception is a bug in the combo, not a fact about the app — check it before ' +
          'reading anything into that step.',
      });
    }
  }

  // Only a numeric count is a check. An empty record (older runs wrote one
  // when no error texts were set) is no check, and a failed probe is unknown.
  const withErrorUi = rungs.filter(r => typeof r.error_ui?.count === 'number');
  const probeFailed = rungs.filter(r => r.error_ui?.error != null);
  const failedNote =
    probeFailed.length > 0
      ? ` The probe failed at ${probeFailed.length} rung(s) (${probeFailed[0].error_ui?.error}), so those rungs are unknown.`
      : '';
  if (withErrorUi.length > 0 || probeFailed.length > 0) {
    const shown = withErrorUi.filter(r => (r.error_ui?.count ?? 0) > 0);
    checks.push(
      shown.length > 0
        ? {
            name: 'error UI',
            status: 'caveat',
            detail:
              `The app's error fallback was on screen at ${shown.length} of ${withErrorUi.length} rung(s), from rung ${shown[0].index ?? '?'}` +
              ` (in ${[...new Set(shown.flatMap(r => r.error_ui?.where ?? []))].join(', ') || '?'}). ` +
              'Rungs after that were driven against the fallback rather than the surface, so a flat result there is a false negative. Find what broke (a failed chunk load, an exception the boundary swallowed) and re-drive.' +
              failedNote,
          }
        : probeFailed.length > 0
          ? {
              name: 'error UI',
              status: 'caveat',
              detail:
                `No checked rung showed the app's error fallback (${withErrorUi.length} checked).` +
                failedNote,
            }
          : {
              name: 'error UI',
              status: 'ok',
              detail: `No rung showed the app's error fallback (${withErrorUi.length} checked).`,
            },
    );
  }

  const mutators = m.mutates_content_per_cycle ?? [];
  checks.push(
    mutators.length === 0
      ? {
          name: 'content confound',
          status: 'ok',
          detail:
            'No combo added content while driving; a per-cycle rate is attributable.',
        }
      : {
          name: 'content confound',
          status: 'blocking',
          detail:
            `${mutators.join(', ')} added content DURING the ladder, so per-content and ` +
            'per-interaction growth are inseparable. A slope from this run is not attributable ' +
            'no matter how linear it is. Seed the content once up front and re-drive.',
        },
  );

  const gating = m.gating_verified ?? {};
  const gateKeys = Object.keys(gating);
  const externalVerified = {
    ...(external?.verified_in_page ?? {}),
    ...(external?.verified_via_resolved_config ?? {}),
  };
  const externalCount = Object.keys(externalVerified).length;
  const externalUnverified = Object.keys(external?.not_verified ?? {});
  // A gate read back as literal `false` is not "verified", it is verified WRONG.
  const externalFalse = Object.entries(externalVerified)
    .filter(([, v]) => v === false)
    .map(([k]) => k);
  // Prefer the runner's own summary. Counting read-back entries here while the
  // runner counted declared-minus-absent produced two different fractions for
  // the same bring-up ("16 verified" vs "14/16"), and both were quoted.
  const summary = m.gating_summary;
  // `declared === 0` is NOT a verified round. Taking the summary branch for it
  // reported "0/0 prop(s) verified in-page. The round ran with every declared
  // prop applied and read back." at status `ok` — a clean bill for a round that
  // gated nothing. It belongs with the no-summary case below, which says so.
  // A server-gated round is judged from gate_state.json even when its
  // summary carries an in-page `verified` count (an older runner wrote 0
  // there): nothing was applied in-page to count.
  if (
    summary?.declared != null &&
    summary.declared > 0 &&
    (m.gating_mechanism === 'gk_allowlist' ||
      (summary.verified == null && summary.server_side != null))
  ) {
    checks.push(outOfBandGatingCheck(summary, external, abArms(m) != null));
  } else if (summary?.declared != null && summary.declared > 0) {
    const verified = summary.verified ?? 0;
    const absent = summary.absent ?? 0;
    // Declared props neither read back nor absent from the build: unverified.
    const unverified = Math.max(0, summary.declared - verified - absent);
    checks.push({
      name: 'gating',
      status: absent > 0 || unverified > 0 ? 'caveat' : 'ok',
      detail:
        `${verified}/${summary.declared} prop(s) verified in-page` +
        (absent > 0
          ? `, ${absent} absent from this build's registry (${(summary.absent_props ?? []).join(', ')}). ` +
            'Absent is not failed — the prop does not exist in this build — but a round compared against ' +
            'one where it did exist is not comparing the same configuration.'
          : '') +
        (unverified > 0
          ? `${absent > 0 ? ' ' : '. '}${unverified} declared prop(s) were not read back, so the round cannot show they were applied.`
          : absent > 0
            ? ''
            : '. The round ran with every declared prop applied and read back.'),
    });
  } else if (externalCount > 0) {
    // Verified out of band and recorded in gate_state.json.
    checks.push(
      externalFalse.length > 0
        ? {
            name: 'gating',
            status: 'blocking',
            detail:
              `gate_state.json records ${externalFalse.length} gate(s) read back as FALSE ` +
              `(${externalFalse.join(', ')}). The round measured the wrong arm.`,
          }
        : {
            name: 'gating',
            status: externalUnverified.length > 0 ? 'caveat' : 'ok',
            detail:
              `${externalCount} gate(s) verified out of band and recorded in gate_state.json` +
              (m.gating_mechanism === 'gk_allowlist'
                ? ' (this app gates server-side, so the runner has nothing to apply in-page)'
                : '') +
              (externalUnverified.length > 0
                ? `; ${externalUnverified.length} NOT verified (${externalUnverified.join(', ')}) — each is a gap in what this round can claim.`
                : '.'),
          },
    );
  } else if (m.gating_registry_empty === true && gateKeys.length === 0) {
    checks.push({
      name: 'gating',
      status: 'ok',
      detail:
        'This app declares no gates (run.json `gating_registry_empty`), so there is nothing to verify.',
    });
  } else {
    checks.push(
      gateKeys.length === 0
        ? {
            name: 'gating',
            status: 'caveat',
            detail:
              'No verified gating recorded. If the round depends on a flag being on or off, ' +
              'nothing here shows it actually was.' +
              (m.gating_mechanism === 'gk_allowlist'
                ? ' This app gates SERVER-side, so the runner has nothing to apply in-page — verify the gates at runtime and write them to `gate_state.json` next to run.json (keys: verified_in_page, verified_via_resolved_config, not_verified).'
                : ''),
          }
        : {
            name: 'gating',
            status: 'ok',
            detail: `${gateKeys.length} gating value(s) verified in-page — a count of read-back entries, not of declared props. A runner new enough to write \`gating_summary\` reports the declared/verified/absent split instead.`,
          },
    );
  }

  const memoryCheck = gatingMemoryCheck(m.memory);
  if (memoryCheck != null) checks.push(memoryCheck);

  const totals = m.totals ?? {};
  const cycles = totals.cycles ?? 0;
  const ok = totals.ok ?? 0;
  const landRate = cycles > 0 ? ok / cycles : 0;
  checks.push(
    cycles === 0
      ? {
          name: 'cycle landing',
          status: 'blocking',
          detail: 'No cycles ran.',
        }
      : landRate >= WEAK_STEP_RATE
        ? {
            name: 'cycle landing',
            status: 'ok',
            detail: `${formatNumber(ok)}/${formatNumber(cycles)} cycles landed (${(landRate * 100).toFixed(0)}%).`,
          }
        : {
            name: 'cycle landing',
            status: 'caveat',
            detail: `only ${formatNumber(ok)}/${formatNumber(cycles)} cycles landed (${(landRate * 100).toFixed(0)}%).`,
          },
  );

  // Its own row because `cycle landing` counts only the combos that survived
  // smoke. One Ads round asked for seven combos, five failed smoke, and its
  // 105/105 cycles of the other two read as a clean landing.
  const dropped = droppedAtSmoke(m.caveats ?? []);
  if (dropped.length > 0) {
    const ran = m.config?.combos ?? [];
    checks.push({
      name: 'combos dropped at smoke',
      status: 'caveat',
      detail:
        `${dropped.length} requested combo(s) failed smoke and were never driven: ${dropped.join(', ')}.` +
        (ran.length > 0 ? ` Driven: ${ran.join(', ')}.` : '') +
        ' Every rate here is for the combos that ran, not for the mix that was asked for.',
    });
  }

  const provisional = m.provisional_notes ?? [];
  if (provisional.length > 0) {
    checks.push({
      status: 'info',
      name: 'provisional (unresolved)',
      detail:
        `${provisional.length} observation(s) the runner could not settle, because settling them ` +
        'needs a number that only exists after analysis. Resolve before quoting: run ' +
        '`memlab_artifact_budget` and judge by **app_delta**, not by the post-GC total.',
    });
  }
  // Reported as a CHECKED ROW, not left in the manifest. It is the number
  // that decides whether this round's detached figures can be compared with
  // any other round's, and on one sweep the baseline moved from ~900 to
  // ~127,400 mid-sweep — an intermittent stranded document realm at bring-up
  // — while every cross-round detached comparison carried on as if nothing
  // had changed.
  // The FIRST rung specifically, not the first one that happens to have a
  // readable path. Filtering and then taking `[0]` silently promoted rung 1
  // to "baseline" when rung 0's entry was malformed — and this row's whole
  // purpose is to say what the round STARTED at, so a number from the wrong
  // rung is worse here than no number.
  const rungEntries = Array.isArray(m.rungs)
    ? (m.rungs as Array<{path?: unknown}>)
    : [];
  // Non-EMPTY, not merely a string. `typeof x === 'string'` accepts `""`
  // and `"   "`, which then go to `readSidecar` as a path and come back
  // null — reported as "not computed yet" rather than as the malformed
  // manifest entry it is.
  const rawBaseline =
    rungEntries.length > 0 && typeof rungEntries[0].path === 'string'
      ? rungEntries[0].path
      : null;
  const baselinePath =
    rawBaseline != null && rawBaseline.trim() !== '' ? rawBaseline : null;
  const baselineDetached =
    baselinePath != null
      ? (readSidecar(baselinePath)?.detachedCount ?? null)
      : null;
  if (baselineDetached != null) {
    checks.push({
      name: 'baseline detached',
      status: 'info',
      detail:
        `${formatNumber(baselineDetached)} detached node(s) in the baseline rung. ` +
        'Quote it with any detached figure from this round: a round that started with a ' +
        'stranded document realm cannot be compared against one that did not.',
    });
  } else if (baselinePath == null && rungEntries.length > 0) {
    checks.push({
      name: 'baseline detached',
      status: 'caveat',
      detail:
        "the first rung in run.json has no readable `path`, so the round's " +
        'starting detached count cannot be established. Any detached figure ' +
        'from this round is therefore not comparable with another round.',
    });
  } else if (rungs.length > 0) {
    // Stated, not omitted. The sidecar is written by the ANALYSIS tools and
    // this audit runs before them, so on a fresh round the count genuinely
    // does not exist yet — and a row that silently vanishes reads as "this
    // round has nothing to declare" rather than "ask again later".
    checks.push({
      name: 'baseline detached',
      status: 'info',
      detail:
        'not computed yet — the count comes from the sidecar index that ' +
        '`memlab_leak_report` / `memlab_shape_census_diff` write on their first ' +
        'pass over this round. Re-run this audit after the battery to get it, and ' +
        'quote it with any detached figure: a round that started with a stranded ' +
        'document realm cannot be compared against one that did not.',
    });
  }

  const isolateAgeMs = m.isolate_age_at_baseline?.ms_since_navigation;
  // NaN and a negative sentinel both pass `typeof === 'number'`, and both
  // then render as an age under the threshold — so a value the runner could
  // not determine is reported as "effectively a fresh load", which is the
  // reassuring answer and the one that makes two incomparable rounds look
  // comparable.
  if (
    typeof isolateAgeMs === 'number' &&
    Number.isFinite(isolateAgeMs) &&
    isolateAgeMs >= 0
  ) {
    // A threshold, not just a number. "Comparable at comparable isolate age"
    // is unactionable without one, and a page driven for minutes before the
    // baseline is a materially different experiment from a fresh load.
    const seconds = isolateAgeMs / 1000;
    const WARM_ISOLATE_S = 120;
    checks.push({
      name: 'baseline isolate age',
      status: seconds >= WARM_ISOLATE_S ? 'caveat' : 'info',
      detail:
        `${formatNumber(Math.round(seconds))}s since navigation when the baseline rung was taken. ` +
        (seconds >= WARM_ISOLATE_S
          ? 'This isolate was already WARM. Rates measured here are not comparable with a round ' +
            'baselined on a fresh load — the same surface measured +281.8 nodes/cycle fresh and ' +
            '+106.5 warm, a 2.6x spread with no code difference. Quote the age with the rate.'
          : 'Effectively a fresh load. Quote it with the rate: rounds are only comparable at ' +
            'comparable isolate age.'),
    });
  } else if (isolateAgeMs !== undefined) {
    checks.push({
      name: 'baseline isolate age',
      status: 'caveat',
      detail:
        `the round recorded \`${String(isolateAgeMs)}\` as the isolate age, which is not a duration. ` +
        'Rounds are only comparable at comparable isolate age, and this one cannot be placed — ' +
        'treat its rate as uncomparable rather than as a fresh-load measurement.',
    });
  }

  if (m.environment?.dev_build === false) {
    checks.push({
      name: 'prod-like build',
      status: 'caveat',
      detail:
        'This round drove a production-like (minified, `__DEV__` false) build. Gating props the app reads ' +
        'only at startup may still be at their PRODUCTION defaults, because the override lands after boot ' +
        'and the read-back verifies it anyway; judge a mitigation by its effect. Class and closure-variable ' +
        'names are mangled, so a name-based probe that reads 0 is unresolved, not clean — use ' +
        '`helpers.module(...)` in eval.',
    });
  }

  const newDocument = settleNewDocumentOf(m.settle_rung);
  if (newDocument != null) {
    checks.push({
      name: 'settle on a new document',
      status: 'caveat',
      detail: `The ${settleNewDocumentNote(newDocument)}: no settle figure of this round (reclaimed, held, drained) can be read.`,
    });
  }

  const caveats = (m.caveats ?? []).filter(
    c => boundary == null || !boundary.explainsCaveat(c),
  );
  if (caveats.length > 0) {
    checks.push({
      name: 'recorded caveats',
      status: 'caveat',
      detail: `${caveats.length} caveat(s) recorded by the runner — read them before concluding.`,
    });
  }

  return {checks, verdict: verdictOf(checks)};
}

export type Verdict = 'TRUSTWORTHY' | 'CAVEATED' | 'UNTRUSTWORTHY';

export function verdictOf(checks: readonly AuditCheck[]): Verdict {
  return checks.some(c => c.status === 'blocking')
    ? 'UNTRUSTWORTHY'
    : checks.some(c => c.status === 'caveat')
      ? 'CAVEATED'
      : 'TRUSTWORTHY';
}

/**
 * Why a round is not TRUSTWORTHY, one bullet per check, for the line right
 * under a verdict: every blocking check, or every caveat when nothing blocks.
 * Empty for a TRUSTWORTHY round.
 *
 * A bare `UNTRUSTWORTHY` sent a reader to the audit file for the reason, and
 * they did not go: a round whose fault matched 0 requests was written up as a
 * fault round from a battery that printed the verdict with no reason.
 */
export function verdictReasonLines(checks: readonly AuditCheck[]): string[] {
  const blocking = checks.filter(c => c.status === 'blocking');
  const shown =
    blocking.length > 0 ? blocking : checks.filter(c => c.status === 'caveat');
  return shown.map(c => `- ${ICON[c.status]} **${c.name}**: ${c.detail}`);
}

const ARM_NAMES = ['off', 'on', 'off2'] as const;
type ArmName = (typeof ARM_NAMES)[number];

function abArms(m: RunManifest): Map<ArmName, AbArmRecord | null> | null {
  const ab = m.ab as Partial<Record<ArmName, AbArmRecord>> | null | undefined;
  if (ab == null || typeof ab !== 'object') return null;
  if (ab.off == null && ab.on == null) return null;
  const out = new Map<ArmName, AbArmRecord | null>([
    ['off', ab.off ?? null],
    ['on', ab.on ?? null],
  ]);
  // The third arm of an OFF → ON → OFF round.
  if (ab.off2 != null) out.set('off2', ab.off2);
  return out;
}

const span = (xs: number[]): string =>
  xs.length === 0 ? 'none' : `${Math.min(...xs)}–${Math.max(...xs)}`;

/** Where an A/B round's consecutive arms meet, when every arm recorded rungs. */
function abBoundary(m: RunManifest): {
  arms: string;
  explainsSplit(after: number): boolean;
  explainsRestart(index: number | undefined): boolean;
  explainsCaveat(caveat: string): boolean;
} | null {
  const arms = abArms(m);
  if (arms == null) return null;
  const spans: Array<{name: ArmName; rungs: number[]}> = [];
  for (const [name, arm] of arms) {
    const rungs = arm?.rungs ?? [];
    if (rungs.length === 0) return null;
    spans.push({name, rungs});
  }
  const seams: Array<{last: number; first: number}> = [];
  for (let i = 0; i + 1 < spans.length; i++) {
    const last = Math.max(...spans[i].rungs);
    const first = Math.min(...spans[i + 1].rungs);
    if (last >= first) return null;
    seams.push({last, first});
  }
  const explainsSplit = (after: number): boolean =>
    seams.some(s => after >= s.last && after < s.first);
  return {
    arms: spans
      .map(
        sp =>
          `${sp.name === 'off2' ? 'OFF again' : sp.name.toUpperCase()} rungs ${span(sp.rungs)}`,
      )
      .join(', '),
    explainsSplit,
    explainsRestart: index =>
      index != null && seams.some(s => index > s.last && index <= s.first),
    // The runner's own note about the same reload.
    explainsCaveat: c => {
      const hit = /^LADDER SPLIT: .*between rung (\d+) and rung (\d+)/.exec(c);
      return hit != null && explainsSplit(Number(hit[1]));
    },
  };
}

const REQUEST_FAULTS = ['codeload-fail', 'xhr-fail'];

/**
 * A request-failing fault that matched no request left the round unfaulted:
 * the app never requested what the pattern names. Read as faulted, its flat
 * ladder says the app recovers from a failure it never saw.
 */
function faultCheck(m: RunManifest): AuditCheck | null {
  const kinds = (m.faults?.kinds ?? []).filter(k => REQUEST_FAULTS.includes(k));
  if (kinds.length === 0) return null;
  const matched = m.faults?.matched_requests;
  // Older rounds record only the total across kinds.
  const counts: Array<[string, number]> =
    matched != null
      ? kinds.map(k => [k, matched[k] ?? 0])
      : [[kinds.join('+'), m.faults?.failed_requests ?? 0]];
  const none = counts.filter(([, n]) => n === 0);
  const missed = (kind: string) =>
    none.some(([k]) => k.split('+').includes(kind));
  const patterns = m.faults?.xhr_patterns;
  const where = (k: string) =>
    k.split('+').includes('xhr-fail') && patterns != null && patterns.length > 0
      ? ` (xhr pattern ${patterns.map(p => `\`${p}\``).join(', ')})`
      : '';
  const fixes = [
    missed('xhr-fail')
      ? 'Re-drive it with a `--fault-xhr-pattern` the app requests.'
      : null,
    missed('codeload-fail')
      ? 'codeload-fail fails Script/Stylesheet loads, and a warm-up that already drove every surface has loaded them, so re-drive it with `--fault-cold-start` (the page reloads at the window start), a combo that loads code while faulted, or a longer `--fault-dwell`.'
      : null,
  ].filter(f => f != null);
  return none.length > 0
    ? {
        name: 'faults',
        status: 'blocking',
        detail:
          `${none.map(([k]) => `fault ${k} matched 0 requests${where(k)}`).join('; ')}. ` +
          `The round ran without ${none.length === 1 && !none[0][0].includes('+') ? 'that fault' : 'those faults'}. ${fixes.join(' ')}`,
      }
    : {
        name: 'faults',
        status: 'ok',
        detail:
          counts
            .map(([k, n]) => `${k} failed ${formatNumber(n)} request(s)`)
            .join('; ') + '.',
      };
}

/** At or above this share of failed media requests, the environment failed. */
export const MEDIA_FAILURE_RATE = 0.5;
/** Fewer finished media requests than this say nothing about the rate. */
const MIN_MEDIA_REQUESTS = 20;

/**
 * A round whose media requests mostly failed measured the app's failure and
 * retry path, not its media path: growth that follows the failures (retry
 * queues, error state, placeholders) is the environment's, until a round with
 * working media shows it too.
 */
function networkCheck(m: RunManifest): AuditCheck | null {
  const patterns = m.network_trace?.patterns ?? [];
  if (patterns.length === 0) return null;
  const done = (p: (typeof patterns)[number]) =>
    (p.finished ?? 0) + (p.failed ?? 0);
  const line = (p: (typeof patterns)[number]) => {
    const n = done(p);
    const rate = n > 0 ? Math.round((100 * (p.failed ?? 0)) / n) : 0;
    const top = Object.entries(p.errors ?? {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([text, count]) => `${text} ×${formatNumber(count)}`);
    return (
      `\`${p.glob ?? '?'}\`${p.media ? ' (media)' : ''}: ${formatNumber(p.requests ?? 0)} request(s), ` +
      `${formatNumber(p.failed ?? 0)} failed (${rate}%)${top.length > 0 ? ` — ${top.join(', ')}` : ''}` +
      blockedText(p)
    );
  };
  // Blocked by the browser itself, not by `--block-url` (`inspector`).
  const browserBlocked = (p: (typeof patterns)[number]): number =>
    p.blocked_reasons != null
      ? Object.entries(p.blocked_reasons)
          .filter(([r]) => r !== 'inspector')
          .reduce((n, [, c]) => n + c, 0)
      : (p.blocked ?? 0);
  // Without recorded reasons, a round that blocks URLs may have blocked
  // these itself; with them, its `--block-url` blocks are already left out.
  const blockedMedia = patterns.filter(
    p =>
      p.media === true &&
      (p.requests ?? 0) >= MIN_MEDIA_REQUESTS &&
      browserBlocked(p) / Math.max(p.requests ?? 0, 1) >= MEDIA_FAILURE_RATE &&
      (p.blocked_reasons != null || !blocksUrls(m)),
  );
  const failing = patterns.filter(
    p =>
      p.media === true &&
      done(p) >= MIN_MEDIA_REQUESTS &&
      (p.failed ?? 0) / done(p) >= MEDIA_FAILURE_RATE,
  );
  if (failing.length > 0) {
    const failed = failing.reduce((n, p) => n + (p.failed ?? 0), 0);
    const total = failing.reduce((n, p) => n + done(p), 0);
    return {
      name: 'media requests',
      status: 'caveat',
      detail:
        `≥${Math.round(MEDIA_FAILURE_RATE * 100)}% of media requests failed (environment): ` +
        `${formatNumber(failed)} of ${formatNumber(total)}. ${failing.map(line).join('; ')}. ` +
        'The round drove the media failure and retry path; growth that follows the failures ' +
        '(retry queues, error state, placeholders) is not evidence about the working path. ' +
        'Re-drive where media loads, or answer media requests with fixtures, before calling it a leak.',
    };
  }
  if (blockedMedia.length > 0) {
    const blocked = blockedMedia.reduce((n, p) => n + browserBlocked(p), 0);
    const total = blockedMedia.reduce((n, p) => n + (p.requests ?? 0), 0);
    return {
      name: 'media requests',
      status: 'caveat',
      detail:
        `≥${Math.round(MEDIA_FAILURE_RATE * 100)}% of media requests were blocked by the browser, not by \`--block-url\` (environment): ` +
        `${formatNumber(blocked)} of ${formatNumber(total)}. ${blockedMedia.map(line).join('; ')}. ` +
        'Those loads never ran, so the round did not drive the working media path either; ' +
        'find why the browser blocked them (run.json `network_trace` `blocked_reasons` names the reason on rounds that record it), or answer media requests with fixtures, before calling media growth a leak.',
    };
  }
  return {
    name: 'media requests',
    status: 'info',
    detail: `Network trace: ${patterns.map(line).join('; ')}.`,
  };
}

/** The round ran with `--block-url`: a blocked load may be its own. */
function blocksUrls(m: RunManifest): boolean {
  const list = m.config?.block_url;
  return (Array.isArray(list) && list.length > 0) || m.url_blocks != null;
}

/** `, 45 blocked (mixed-content ×45)`, or '' when none was blocked. */
function blockedText(p: {
  blocked?: number;
  blocked_reasons?: Record<string, number>;
}): string {
  const n = p.blocked ?? 0;
  if (n === 0) return '';
  const reasons = Object.entries(p.blocked_reasons ?? {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(
      ([r, c]) =>
        `${r === 'inspector' ? '--block-url' : r} ×${formatNumber(c)}`,
    );
  return `, ${formatNumber(n)} blocked (${reasons.length > 0 ? reasons.join(', ') : 'reason not recorded'})`;
}

const MIN_ARM_RUNGS = 2;

/** An A/B round is only as good as its weakest arm. */
function abArmCheck(m: RunManifest): AuditCheck | null {
  const arms = abArms(m);
  if (arms == null) return null;
  const broken: string[] = [];
  const parts: string[] = [];
  for (const [name, arm] of arms) {
    const label = name === 'off2' ? 'OFF again' : name.toUpperCase();
    const n = arm?.rungs?.length ?? 0;
    const cycles = arm?.cycles;
    if (arm == null) {
      broken.push(`${label} never ran`);
      continue;
    }
    parts.push(
      `${label} ${n} rung(s)${cycles != null ? `, ${formatNumber(cycles)} cycles` : ''}`,
    );
    if (cycles === 0) broken.push(`${label} drove 0 cycles`);
    else if (n < MIN_ARM_RUNGS) broken.push(`${label} has ${n} rung(s)`);
  }
  return broken.length > 0
    ? {
        name: 'A/B arms',
        status: 'blocking',
        detail:
          `${broken.join('; ')}. An arm needs ${MIN_ARM_RUNGS}+ rungs to have a rate, so there is ` +
          'nothing to compare the other arm against. Re-drive the A/B.',
      }
    : {
        name: 'A/B arms',
        status: 'ok',
        detail: `${arms.size === 3 ? 'All three' : 'Both'} arms driven: ${parts.join('; ')}.`,
      };
}

/**
 * Which app-memory snapshot the gates came from, as an INFO row: the stamp is
 * how two rounds are shown to have run with the same gates, and it was only
 * in run.json. Never a caveat of its own; a fallback snapshot is already a
 * round caveat.
 */
export function gatingMemoryCheck(
  memory: RunManifest['memory'],
): AuditCheck | null {
  if (memory == null || typeof memory !== 'object') return null;
  const {rev, digest, gates_digest, gates, pulled_at, stale} = memory;
  if (digest == null && gates_digest == null) return null;
  const parts = [
    `${memory.app ?? 'app'} memory`,
    ...(rev != null ? [`rev ${rev}`] : []),
    ...(digest != null ? [`digest ${digest}`] : []),
  ];
  return {
    name: 'gating memory',
    status: 'info',
    detail:
      `Gates applied from ${parts.join(', ')}` +
      (gates_digest != null
        ? `; gates_digest ${gates_digest}${gates != null ? ` (${gates} gate(s))` : ''}`
        : '') +
      (pulled_at != null ? `, pulled ${pulled_at}` : '') +
      '. Rounds with equal gates_digest ran with the same gates.' +
      (stale != null ? ` Fallback snapshot: ${stale}.` : ''),
  };
}

/**
 * Checks that a caveat from the sweep's environment rather than the round can
 * trip. The same dead-props list and the same warm-isolate note made every
 * round of a sweep CAVEATED, so the verdict said nothing about the round.
 */
const STANDING_ELIGIBLE = new Set([
  'baseline isolate age',
  'gating',
  'prod-like build',
]);

/**
 * What must match the earlier round's check for this one to be unchanged: the
 * detail, so a new absent prop is new. The isolate age itself differs every
 * round, so only which branch of that check fired is compared.
 */
function standingKey(c: AuditCheck): string {
  return c.name === 'baseline isolate age'
    ? c.detail.replace(/^[\d,.]+s since navigation/, '')
    : c.detail;
}

export interface StandingResult {
  checks: AuditCheck[];
  verdict: Verdict;
  /** Recorded caveats unchanged since an earlier round, with that round. */
  standingCaveats: Array<{text: string; since: string}>;
  roundCaveats: string[];
}

/** Earlier rounds of the same sweep: sibling directories with a run.json. */
function earlierRounds(runDir: string, maxBack = 50): string[] {
  const parent = path.dirname(path.resolve(runDir));
  const self = path.basename(path.resolve(runDir));
  let names: string[];
  try {
    names = fs
      .readdirSync(parent)
      .filter(n => fs.existsSync(path.join(parent, n, 'run.json')));
  } catch {
    return [];
  }
  names.sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
  const at = names.indexOf(self);
  if (at <= 0) return [];
  return names
    .slice(Math.max(0, at - maxBack), at)
    .reverse()
    .map(n => path.join(parent, n));
}

/**
 * Re-adjudicate `audit` against the sweep's earlier rounds: an environment
 * caveat the previous round already had (same check, status and detail; or the
 * same recorded caveat text) is reported once as standing, "unchanged since rN",
 * and no longer decides this round's verdict.
 */
export function withStanding(
  runDir: string,
  m: RunManifest,
  audit: {checks: AuditCheck[]},
): StandingResult {
  const boundary = abBoundary(m);
  const own = [...new Set(m.caveats ?? [])].filter(
    c => boundary == null || !boundary.explainsCaveat(c),
  );
  const checkSince = new Map<string, string>();
  const caveatSince = new Map<string, string>();
  const keyOf = new Map(
    audit.checks
      .filter(c => c.status === 'caveat' && STANDING_ELIGIBLE.has(c.name))
      .map((c): [string, string] => [c.name, standingKey(c)]),
  );
  let openChecks = new Set(keyOf.keys());
  let openCaveats = new Set(own);
  for (const dir of earlierRounds(runDir)) {
    if (openChecks.size === 0 && openCaveats.size === 0) break;
    let prev: RunManifest;
    try {
      prev = JSON.parse(
        fs.readFileSync(path.join(dir, 'run.json'), 'utf8'),
      ) as RunManifest;
    } catch {
      break;
    }
    const label = prev.run_id ?? path.basename(dir);
    let prevGates: ExternalGateState | null = null;
    try {
      prevGates = readGateState(dir);
    } catch {
      // The previous round's own audit reports its broken file.
    }
    const prevChecks = new Map(
      auditManifest(prev, prevGates)
        .checks.filter(c => c.status === 'caveat')
        .map((c): [string, string] => [c.name, standingKey(c)]),
    );
    const prevCaveats = new Set(prev.caveats ?? []);
    openChecks = new Set(
      [...openChecks].filter(n => prevChecks.get(n) === keyOf.get(n)),
    );
    openCaveats = new Set([...openCaveats].filter(c => prevCaveats.has(c)));
    for (const n of openChecks) checkSince.set(n, label);
    for (const c of openCaveats) caveatSince.set(c, label);
  }
  const roundCaveats = own.filter(c => !caveatSince.has(c));
  const standingCaveats = own
    .filter(c => caveatSince.has(c))
    .map(text => ({text, since: caveatSince.get(text) as string}));
  const checks = audit.checks.map((c): AuditCheck => {
    const since = checkSince.get(c.name);
    if (since != null) {
      return {
        ...c,
        status: 'info',
        detail: `${c.detail} _Standing: unchanged since ${since}, so it does not decide this round's verdict._`,
      };
    }
    if (c.name === 'recorded caveats' && standingCaveats.length > 0) {
      const since = [...new Set(standingCaveats.map(s => s.since))].join(', ');
      return roundCaveats.length === 0
        ? {
            ...c,
            status: 'info',
            detail: `${standingCaveats.length} caveat(s) recorded by the runner, all unchanged since ${since} — standing, so they do not decide this round's verdict.`,
          }
        : {
            ...c,
            detail: `${roundCaveats.length} caveat(s) specific to this round — read them before concluding (${standingCaveats.length} more unchanged since ${since}).`,
          };
    }
    return c;
  });
  return {checks, verdict: verdictOf(checks), standingCaveats, roundCaveats};
}

const ICON: Record<CheckStatus, string> = {
  ok: '✅',
  info: 'ℹ️',
  caveat: '⚠️',
  blocking: '❌',
};

/** A finding recorded as fixed (or with a fix) behind a gate. */
/** Names from hunt_runner's `smoke failures: a=DID NOT LAND, b=…` caveat. */
export function droppedAtSmoke(caveats: string[]): string[] {
  const prefix = 'smoke failures: ';
  const line = caveats.find(c => c.startsWith(prefix));
  if (line == null) return [];
  return line
    .slice(prefix.length)
    .split(', ')
    .map(part => part.split('=')[0].trim())
    .filter(name => name !== '');
}

export interface GatedFix {
  label: string;
  fixed_behind: string;
}

/**
 * Recorded fixes whose gate this build does not serve.
 *
 * A fix behind a prop that is absent from the registry, or defined there but
 * read by no served code, is not in the round at all: its finding can show up
 * again with nothing having regressed. Unramped fix gates have been deleted by
 * prop cleanups, and the first sign was a "fixed" leak growing again.
 */
export function fixGateCheck(
  m: RunManifest,
  fixes: readonly GatedFix[],
): AuditCheck | null {
  const why = new Map<string, string>();
  for (const p of m.gating_summary?.absent_props ?? []) {
    why.set(p, "absent from this build's registry");
  }
  const dead =
    m.served_gates?.dead ??
    (m.caveats ?? []).flatMap(
      c => /^DEAD PROP: ([A-Za-z0-9_$.-]*[A-Za-z0-9_$])/.exec(c)?.[1] ?? [],
    );
  for (const p of dead) {
    why.set(p, 'in the registry but read by no served code');
  }
  for (const p of m.served_gates?.not_served ?? []) {
    if (!why.has(p)) why.set(p, 'not found in the served JavaScript');
  }
  if (why.size === 0) return null;
  // Each prop the build lacks, looked up as a whole word of `fixed_behind`,
  // which is free text ("web_x, stacked on D1") and can name a prop of any
  // shape.
  const hits: string[] = [];
  for (const f of fixes) {
    for (const [p, reason] of why) {
      const word = new RegExp(
        `(^|[^A-Za-z0-9_])${escapeRegExp(p)}($|[^A-Za-z0-9_])`,
      );
      if (word.test(f.fixed_behind)) {
        hits.push(`${f.label} (\`${p}\`: ${reason})`);
      }
    }
  }
  if (hits.length === 0) return null;
  return {
    name: 'fix gates',
    status: 'info',
    detail:
      `${hits.length} recorded fix(es) are not in this build: ${hits.join('; ')}. ` +
      'This round runs without them, so their findings can reappear without a regression. ' +
      'Check whether the prop was cleaned up before reading a reappearance as a failed fix.',
  };
}

function gatedFixes(runDir: string): {fixes: GatedFix[]; error?: string} {
  try {
    const {index} = loadFindingIndex(workstreamFromRun(runDir));
    return {
      fixes: Object.values(index.findings)
        .filter(
          f =>
            f.fixed_behind != null &&
            f.status !== 'retracted' &&
            f.status !== 'artifact',
        )
        .map(f => ({
          label: `\`${f.title ?? ((f.growing_classes ?? []).join(', ') || f.fingerprint)}\``,
          fixed_behind: f.fixed_behind as string,
        })),
    };
  } catch (err) {
    return {
      fixes: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function registerRoundAudit(server: McpServer): void {
  server.tool(
    'memlab_round_audit',
    "Read a leak hunt's `run.json` and say whether the round can carry a conclusion at all — BEFORE anyone reads its numbers. " +
      'Checks rung count, ladder continuity (a mid-run page reload silently splits the ladder into two V8 isolates), ' +
      'per-step landing (a declared surface that never actually opened), step exceptions, the content-mutation confound, ' +
      'verified gating, the overall cycle landing rate, and the requested combos that failed smoke and were never driven. It also names recorded fixes (`memlab_finding_index`) whose `fixed_behind` prop this build does not serve.\n\n' +
      'Every one of these is already in the manifest and nothing was reading it. The failures this catches are rounds ' +
      'that LOOK complete: one was written up as valid with two of its ten declared operations at 58/165 and 0/165; ' +
      'another was split by a page reload and read as "the app shrank, cleanest round on record" when its valid segment ' +
      'said the opposite.\n\n' +
      'Returns TRUSTWORTHY / CAVEATED / UNTRUSTWORTHY. Run it first; `memlab_analyze_run` answers what the round MEASURED, ' +
      'this answers whether the round is worth measuring.',
    {
      run_dir: z
        .string()
        .describe(
          "Path to the hunt's output directory, or directly to its run.json.",
        ),
    },
    async ({run_dir}) => {
      try {
        const manifestPath = run_dir.endsWith('.json')
          ? run_dir
          : path.join(run_dir, 'run.json');
        if (!fs.existsSync(manifestPath)) {
          return errorResult(
            new Error(
              `No manifest at ${manifestPath}. Point at the hunt's output directory (the one containing run.json and snapshots/).`,
            ),
          );
        }
        const manifest = JSON.parse(
          fs.readFileSync(manifestPath, 'utf8'),
        ) as RunManifest;
        let external: ExternalGateState | null;
        try {
          external = readGateState(path.dirname(manifestPath));
        } catch (err) {
          return errorResult(err);
        }
        const standing = withStanding(
          path.dirname(manifestPath),
          manifest,
          auditManifest(manifest, external),
        );
        const {checks} = standing;
        const gated = gatedFixes(path.dirname(manifestPath));
        const fixGates =
          gated.error != null
            ? {
                name: 'fix gates',
                status: 'info' as const,
                detail: `Not checked: the finding index could not be read (${gated.error}).`,
              }
            : fixGateCheck(manifest, gated.fixes);
        if (fixGates != null) checks.push(fixGates);
        const verdict = verdictOf(checks);
        noteRecord('memlab_round_audit', 'round_audit', {
          run_id: manifest.run_id ?? null,
          verdict,
          checks: checks.map(c => ({name: c.name, status: c.status})),
          cycles: manifest.totals?.cycles ?? null,
          cycles_landed: manifest.totals?.ok ?? null,
          rungs: (manifest.rungs ?? []).length,
          settle: manifest.settle_rung != null,
          dev_build: manifest.environment?.dev_build ?? null,
          combos: manifest.config?.combos ?? [],
          positive_controls: (manifest.positive_controls ?? []).length,
          caveats: standing.roundCaveats.length,
          stop_reason: manifest.stop_reason ?? null,
        });

        const lines: string[] = [
          `## Round audit — \`${manifest.run_id ?? path.basename(path.dirname(manifestPath))}\``,
          '',
          markdownTable(
            ['', 'Check', 'Finding'],
            checks.map(c => [ICON[c.status], c.name, c.detail]),
          ),
          '',
          `**Verdict: ${verdict}**`,
          ...verdictReasonLines(checks),
          '',
        ];
        if (verdict === 'UNTRUSTWORTHY') {
          lines.push(
            'At least one blocking problem means a conclusion drawn from this round would not be supported by it. ' +
              'Fix and re-drive, or scope the conclusion to the part of the ladder that is still valid — and say which part that is.',
          );
        } else if (verdict === 'CAVEATED') {
          lines.push(
            'Usable, but the caveats above have to travel with any number taken from it. A caveat dropped between ' +
              'the run and the write-up is how an unsupported claim gets recorded as a measurement.',
          );
        } else {
          lines.push(
            'No structural problem found. This says the round is well-formed, NOT that its findings are real — ' +
              'replication (`memlab_replicate`) and retainer evidence are separate questions.',
          );
        }
        // The preset's gating caveats (dead, absent, inert or unserved props)
        // are the same in every round that uses it: once per sweep, then by id.
        const gating = [
          ...standing.roundCaveats,
          ...standing.standingCaveats.map(c => c.text),
        ].filter(isPresetGatingCaveat);
        const gatingSplit =
          gating.length > 0
            ? splitRepeatedCaveats(path.dirname(manifestPath), gating)
            : null;
        const gatingShown = new Set(gatingSplit?.fresh ?? []);
        const shown = (c: string) =>
          !isPresetGatingCaveat(c) || gatingShown.has(c);
        const roundCaveats = standing.roundCaveats.filter(shown);
        const standingCaveats = standing.standingCaveats.filter(c =>
          shown(c.text),
        );
        if (roundCaveats.length > 0) {
          lines.push('', '### Caveats recorded by the runner', '');
          for (const c of roundCaveats) {
            lines.push(`- \`#${caveatId(c)}\` ${c}`);
          }
        }
        if (standingCaveats.length > 0) {
          // By id and cut short: the full text was printed in the round it
          // first appeared, and is in run.json `caveats`. A gating caveat
          // left here is shown in this audit for the sweep's only time (it is
          // now recorded as shown), so in full.
          lines.push('', '### Standing caveats (not this round)', '');
          for (const c of standingCaveats) {
            const text = isPresetGatingCaveat(c.text)
              ? `\`#${caveatId(c.text)}\` ${c.text}`
              : caveatRef(c.text);
            lines.push(`- ${text} _(unchanged since ${c.since})_`);
          }
        }
        if (gatingSplit != null && gatingSplit.repeated > 0) {
          lines.push(
            '',
            `_${gatingSplit.repeated} of the recorded caveats are the app preset's gating caveats (dead, absent, inert or unserved props on this build), shown once per sweep, first in ${gatingSplit.repeatedByRound.map(g => `\`${g.round}\`: ${g.ids.join(', ')}`).join('; ')}; all in run.json \`caveats\`._`,
          );
        }
        // Printed verbatim, like the caveats. The check above tells the reader
        // there are N observations to resolve; without the text it is an
        // instruction to act on something they cannot see without opening
        // run.json by hand, which is the step this tool exists to remove.
        if ((manifest.provisional_notes ?? []).length > 0) {
          lines.push('', '### Provisional observations (unresolved)', '');
          for (const n of manifest.provisional_notes ?? [])
            lines.push(`- ${n}`);
          lines.push(
            '',
            '_These are NOT caveats. The runner could not settle them because settling them needs a ' +
              'number that only exists after analysis — resolve each one here rather than repeating it ' +
              'in a write-up._',
          );
        }
        return toolResult(lines.join('\n'), null);
      } catch (e) {
        return errorResult(e instanceof Error ? e : new Error(String(e)));
      }
    },
  );
}
