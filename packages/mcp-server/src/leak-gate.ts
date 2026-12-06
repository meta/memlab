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
 * The one gate a population passes before it may be called a production leak.
 *
 * Reports that called a population "unbounded" were wrong in the same few
 * ways: the growth stepped once and went flat, it drained at settle, the app
 * caps it by design, or only a dev-build edge kept it. Each of those is
 * visible in the ladder; the gate checks all of them, and a FAIL names the
 * class the population should be reported as instead (one-time, transient,
 * bounded, dev). `memlab_verdict_table`'s `Validate` column and
 * `memlab_validate_finding`'s evidence mode both call `leakGate`, so the two
 * cannot disagree.
 */

import type {KnownFamily} from './known-families.js';
import {
  SETTLE_DRAIN_THRESHOLD,
  type GrowthShapeResult,
} from './ladder-shape.js';

/** What a FAILed population should be reported as. */
export type GateClass =
  | 'one-time'
  | 'transient'
  | 'bounded'
  | 'dev'
  | 'flat'
  | 'aggregate'
  | 'artifact'
  | 'unknown';

export type OwnerKind =
  'production' | 'production-dev-shortest' | 'dev-only' | 'unknown';

export type GateCheckId =
  | 'last_interval'
  | 'settle'
  | 'shape'
  | 'production'
  | 'known_family'
  | 'artifact'
  | 'aggregate'
  | 'bound';

export interface GateCheck {
  id: GateCheckId;
  /** What the check asks, e.g. "last-interval Δ > 0". */
  label: string;
  ok: boolean;
  detail: string;
  /** The class a failure of this check reports the population as. */
  failClass: GateClass;
}

export interface GateResult {
  pass: boolean;
  /** `leak` on a PASS, else the class of the first failed check. */
  classification: GateClass | 'leak';
  checks: GateCheck[];
  /** The failed checks, most decisive first. */
  reasons: GateCheck[];
}

/** Evidence that the app bounds the population, from `memlab_bound_evidence`. */
export interface GateBound {
  verdict: string;
  detail: string;
}

export interface GateInput {
  /** Row kind (`class`, `collection`, …); class rows get the aggregate check. */
  kind: string;
  /** For class rows: the heap node type and name. */
  type?: string;
  name?: string;
  shape: GrowthShapeResult;
  /** Reading at the settle rung; null without one. */
  settle: number | null;
  ownerKind: OwnerKind;
  artifact: string | null;
  family: KnownFamily | null;
  /** Null: not checked. A verdict starting `bounded` fails the gate. */
  bound?: GateBound | null;
}

// Node types whose class row sums storage of unrelated owners.
const AGGREGATE_TYPES = new Set([
  'hidden',
  'array',
  'string',
  'concatenated string',
  'sliced string',
  'number',
  'code',
  'object shape',
  'synthetic',
  'symbol',
  'bigint',
]);

// Built-in constructors: one class row holds every app's instances.
const BUILTIN_CLASSES = new Set([
  'Object',
  'Array',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'WeakRef',
  'Promise',
  'Error',
  'Function',
  'RegExp',
  'Date',
  'ArrayBuffer',
  'DataView',
  'Arguments',
  'native_bind',
  'InternalNode',
  'Detached InternalNode',
]);

/**
 * A class row that is engine storage or a built-in shared by every owner
 * (`system / PropertyArray`, `(concatenated string)`, `Object`, `Promise`):
 * its growth is the sum of many populations, so it is no finding by itself.
 */
export function isAggregateClass(type: string, name: string): boolean {
  if (AGGREGATE_TYPES.has(type)) return true;
  if (/^system \/ /.test(name) || /^\(.*\)$/.test(name) || name === '') {
    return true;
  }
  return BUILTIN_CLASSES.has(name) || /^(Ui|I)nt\d+(Clamped)?Array$/.test(name);
}

/** The class a ruling-out family reports the population as, or null. */
function familyClass(f: KnownFamily | null): GateClass | null {
  if (f == null) return null;
  if (f.kind === 'dev_only') return 'dev';
  if (f.kind === 'bounded_window') return 'bounded';
  const v = f.verdict ?? f.status ?? '';
  if (/^dev-only\b/i.test(v)) return 'dev';
  if (/^(time-bounded|bounded)\b/i.test(v)) return 'bounded';
  if (/^transient\b/i.test(v)) return 'transient';
  if (/^artifact\b/i.test(v)) return 'artifact';
  return null;
}

function shapeClass(shape: GrowthShapeResult): GateClass {
  switch (shape.shape) {
    case 'step→flat':
    case 'late-step':
      return 'one-time';
    case 'transient':
    case 'drains-at-settle':
      return 'transient';
    case 'flat':
      return 'flat';
    default:
      return 'unknown';
  }
}

const SHAPE_WHY: Record<string, string> = {
  'step→flat': 'all growth in the first interval, then flat',
  'late-step': 'one late jump, flat otherwise',
  transient: 'rose and gave most of it back',
  'drains-at-settle': 'gone at settle',
  flat: 'no growth',
  unknown: 'the intervals do not grow at one rate (or too few rungs)',
};

const pct = (x: number) => `${Math.round(Math.max(0, x) * 100)}%`;

// A failure here decides the class first: a dev-only or capped population is
// that, whatever its shape.
const PRIORITY: GateCheckId[] = [
  'production',
  'known_family',
  'bound',
  'settle',
  'shape',
  'last_interval',
  'aggregate',
  'artifact',
];
// With no owner read (a population that left no instance to trace), the
// missing owner says nothing about what the row is; its Shape does.
const PRIORITY_NO_OWNER: GateCheckId[] = [
  'known_family',
  'bound',
  'settle',
  'shape',
  'last_interval',
  'production',
  'aggregate',
  'artifact',
];

export function leakGate(i: GateInput): GateResult {
  const s = i.shape;
  const checks: GateCheck[] = [];
  const add = (c: GateCheck) => checks.push(c);
  add({
    id: 'last_interval',
    label: 'last-interval Δ > 0',
    ok: s.lastDelta != null && s.lastDelta > 0,
    detail:
      s.lastDelta == null
        ? 'fewer than two readings'
        : `last-interval Δ ${s.lastDelta > 0 ? '+' : ''}${s.lastDelta}`,
    failClass: s.shape === 'step→flat' ? 'one-time' : 'flat',
  });
  // Read from the share kept, not only the Shape: a row whose Shape was
  // forced to `unknown` (ids renumbered, a rung unread) printed "survives
  // settle ✅ 0% of the growth kept at settle".
  const drained =
    s.shape === 'drains-at-settle' ||
    (s.settleKept != null && s.settleKept <= SETTLE_DRAIN_THRESHOLD);
  add({
    id: 'settle',
    label: 'survives settle',
    ok: i.settle != null && !drained,
    detail:
      i.settle == null
        ? 'no settle rung: survival is unknown'
        : s.settleKept != null
          ? `${pct(s.settleKept)} of the growth kept at settle`
          : `settle reading ${i.settle}`,
    failClass: i.settle == null ? 'unknown' : 'transient',
  });
  add({
    id: 'shape',
    label: 'Shape `linear`',
    ok: s.shape === 'linear',
    detail:
      s.shape === 'linear'
        ? 'every interval grows at a similar or rising rate'
        : `Shape \`${s.shape}\`${s.shape === 'drains-at-settle' ? ` (driven: ${s.driven})` : ''}: ${SHAPE_WHY[s.shape] ?? s.shape}`,
    failClass: shapeClass(s),
  });
  add({
    id: 'production',
    label: 'production-reachable after the dev cut',
    ok:
      i.ownerKind === 'production' || i.ownerKind === 'production-dev-shortest',
    detail:
      i.ownerKind === 'dev-only'
        ? 'dev-only: no path from a GC root once every dev edge is cut'
        : i.ownerKind === 'unknown'
          ? 'no owner read (no example node, or no path)'
          : i.ownerKind === 'production-dev-shortest'
            ? 'a production path survives the cut (the dev path is only the shortest)'
            : 'held on a production path',
    failClass: i.ownerKind === 'dev-only' ? 'dev' : 'unknown',
  });
  const fc = familyClass(i.family);
  add({
    id: 'known_family',
    label: 'no bounded / transient / dev-only known family',
    ok: fc == null,
    detail:
      i.family == null
        ? 'no known family matches'
        : `known family \`${i.family.label}\`: ${i.family.verdict ?? i.family.kind ?? i.family.status ?? 'recorded'}`,
    failClass: fc ?? 'unknown',
  });
  add({
    id: 'artifact',
    label: 'no artifact class',
    ok: i.artifact == null,
    detail: i.artifact == null ? 'none' : `artifact class: ${i.artifact}`,
    failClass: 'artifact',
  });
  if (i.kind === 'class') {
    const agg = isAggregateClass(i.type ?? '', i.name ?? '');
    add({
      id: 'aggregate',
      label: 'a specific population, not an aggregate engine class',
      ok: !agg,
      detail: agg
        ? 'aggregate engine class — name a population/owner instead (a collection, a shape, a closure, the owner of the newest instances)'
        : 'a specific class',
      failClass: 'aggregate',
    });
  }
  if (i.bound != null) {
    const bounded = /^bounded/i.test(i.bound.verdict);
    add({
      id: 'bound',
      label: 'no bound evidence',
      ok: !bounded,
      detail: `${i.bound.verdict}${i.bound.detail !== '' ? `: ${i.bound.detail}` : ''}`,
      failClass: 'bounded',
    });
  }
  const order = i.ownerKind === 'unknown' ? PRIORITY_NO_OWNER : PRIORITY;
  const reasons = checks
    .filter(c => !c.ok)
    .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  return {
    pass: reasons.length === 0,
    classification: reasons.length === 0 ? 'leak' : reasons[0].failClass,
    checks,
    reasons,
  };
}

/** `PASS`, or `FAIL one-time: Shape \`step→flat\` (+2)`, for a table cell. */
export function gateCell(g: GateResult): string {
  if (g.pass) return '**PASS**';
  const first = g.reasons[0];
  const more = g.reasons.length > 1 ? ` (+${g.reasons.length - 1})` : '';
  let why: string;
  if (first.id === 'shape') {
    why = `Shape \`${first.detail.match(/`([^`]+)`/)?.[1] ?? '?'}\``;
  } else if (first.id === 'aggregate') {
    why = 'aggregate engine class';
  } else {
    // The detail up to its explanation: `dev-only`, `known family \`x\``.
    why = first.detail.split(':')[0];
  }
  return `FAIL ${g.classification}: ${why}${more}`;
}

/** The gate as JSON, for `structuredContent`. */
export function gateJson(g: GateResult): Record<string, unknown> {
  return {
    verdict: g.pass ? 'PASS' : 'FAIL',
    classification: g.classification,
    reasons: g.reasons.map(r => ({id: r.id, detail: r.detail})),
  };
}

/**
 * A not_problem line that cites a gate FAIL (`FAIL one-time: …`,
 * `validate_finding FAIL`, a check id) closes the lead it names.
 */
export const GATE_FAIL_RE =
  /\bFAIL\b\s*[:(]?\s*(one-time|transient|bounded|dev|flat|aggregate|artifact|unknown|last[_ -]interval|settle|shape|production|known[_ ]family|bound)\b|validate(_finding)?\b[^\n]{0,40}\bFAIL\b/i;

/** The rule a PASS means, printed with the gate. */
export const GATE_RULE =
  'PASS = Shape `linear` with a non-zero last-interval Δ, kept at settle, production-reachable after the dev cut, no bounded / transient / dev-only known family, no artifact class, not an aggregate engine class, and no bound evidence. Only a PASS may be written up as a production leak or "unbounded"; a FAIL is reported as its class (one-time, transient, bounded, dev, flat, aggregate, artifact or unknown).';
