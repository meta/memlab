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
 * The falsification step before a leak claim: the strongest reasons the
 * claim is wrong, ranked.
 *
 * The leak gate says PASS or FAIL. A PASS is still a claim, and the cheapest
 * way to lose one is a reason nobody looked for: growth that slows towards a
 * plateau, a path that is production only because one dev edge was missed, a
 * cap the capture cannot show. This reads the same rows as the gate (shape,
 * settle, dev cut, known family, bound evidence, aggregate and artifact
 * classes) and lists every reason against the claim, strongest first, or
 * says that none was found and what was checked.
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {structuredResult} from '../structured.js';
import {clampLabel, errorResult, formatNumber} from '../utils.js';
import {evidenceGate, gateParamsShape} from './validate-finding.js';
import type {VerdictRow} from './verdict-table.js';

export type Strength = 'strong' | 'medium' | 'weak';

export interface Counter {
  id: string;
  strength: Strength;
  detail: string;
}

/** What a counterevidence read looks at, in the order it is checked. */
export const CHECKED = [
  'settle (drains or shrinks once the app is idle)',
  'shape (step→flat, late-step, transient, flat)',
  'last-interval Δ',
  'rate trend (slowing towards a plateau)',
  'known family (bounded, transient, dev-only)',
  'dev cut (dev-only, or production only beside a shorter dev path)',
  'bound evidence (cleanup timer, cap, LRU; numbers captured)',
  'aggregate engine class / artifact class',
  'ladder length',
];

const RANK: Record<Strength, number> = {strong: 0, medium: 1, weak: 2};

function pct(x: number): string {
  return `${Math.round(x * 100)}%`;
}

/** The rate per interval: first vs last, when both grew. */
function slowing(r: VerdictRow): Counter | null {
  const rates = r.shape.intervalRates;
  if (rates.length < 2) return null;
  const first = rates[0];
  const last = rates[rates.length - 1];
  if (!(first > 0) || !(last > 0) || last >= 0.5 * first) return null;
  return {
    id: 'slowing',
    strength: 'medium',
    detail: `growth is slowing: the last interval adds ${pct(last / first)} of the first interval's rate${r.shape.perCycle ? ' per cycle' : ''}, the way a fill approaches its plateau; a longer ladder would tell a cap from a leak`,
  };
}

/** Every reason against calling this row a leak, strongest first. */
export function counterevidenceOf(r: VerdictRow): Counter[] {
  const out: Counter[] = [];
  const s = r.shape;
  const add = (c: Counter | null) => {
    if (c != null) out.push(c);
  };
  if (s.shape === 'drains-at-settle') {
    add({
      id: 'drains_at_settle',
      strength: 'strong',
      detail: `drains at settle: ${r.settle != null ? formatNumber(r.settle) : '?'} at settle against ${formatNumber(r.series[r.series.length - 1])} at the last rung${s.settleKept != null ? ` (${pct(s.settleKept)} of the growth kept)` : ''}; in-flight work the app gives back at rest`,
    });
  } else if (s.settleKept != null && s.settleKept < 0.5) {
    add({
      id: 'settle_shrinks',
      strength: 'medium',
      detail: `only ${pct(s.settleKept)} of the growth is kept at settle: most of it is in-flight work`,
    });
  }
  if (s.shape === 'step→flat' || s.shape === 'late-step') {
    add({
      id: 'plateau',
      strength: 'strong',
      detail: `Shape \`${s.shape}\`: the growth came in one step and then stayed flat${s.lastDelta === 0 ? ' (last-interval Δ 0)' : ''}; a one-time fill, not a per-cycle rate`,
    });
  } else if (s.shape === 'transient' || s.shape === 'flat') {
    add({
      id: 'no_growth',
      strength: 'strong',
      detail: `Shape \`${s.shape}\`: it does not grow across the ladder`,
    });
  } else if (s.lastDelta != null && s.lastDelta <= 0) {
    add({
      id: 'last_interval',
      strength: 'strong',
      detail: `last-interval Δ ${s.lastDelta}: it stopped growing before the last rung`,
    });
  }
  if (s.shape === 'linear') add(slowing(r));
  if (s.shape === 'unknown') {
    add({
      id: 'shape_unknown',
      strength: 'medium',
      detail:
        'Shape `unknown`: too few rungs (or ids from two isolates) to tell a rate from a step',
    });
  }
  for (const c of r.gate.reasons) {
    if (c.id === 'known_family') {
      add({id: 'known_family', strength: 'strong', detail: c.detail});
    } else if (c.id === 'production' && r.ownerKind === 'dev-only') {
      add({id: 'dev_only', strength: 'strong', detail: c.detail});
    } else if (c.id === 'production') {
      add({id: 'no_owner', strength: 'medium', detail: c.detail});
    } else if (c.id === 'bound') {
      add({
        id: 'bounded',
        strength: 'strong',
        detail: `bound evidence: ${c.detail}`,
      });
    } else if (c.id === 'aggregate') {
      add({id: 'aggregate', strength: 'strong', detail: c.detail});
    } else if (c.id === 'artifact') {
      add({id: 'artifact', strength: 'strong', detail: c.detail});
    } else if (c.id === 'settle' && r.settle == null) {
      add({
        id: 'no_settle',
        strength: 'medium',
        detail:
          'no settle rung: whether it survives once the app is idle is unknown',
      });
    }
  }
  if (r.ownerKind === 'production-dev-shortest') {
    add({
      id: 'dev_shortest',
      strength: 'weak',
      detail: `its shortest path runs through a dev edge; it is production only by the longer path \`${clampLabel(r.owner, 120)}\`: confirm that path is real app state before filing`,
    });
  }
  if (r.bound != null && r.bound.verdict === 'numbers not captured') {
    add({
      id: 'numbers_not_captured',
      strength: 'weak',
      detail:
        'numbers not captured: a numeric cap or a timer delay cannot be ruled out from this capture',
    });
  }
  if (r.series.length < 3) {
    add({
      id: 'short_ladder',
      strength: 'medium',
      detail: `${r.series.length} driven rung(s): a line through two points cannot tell a rate from a step`,
    });
  }
  return out.sort((a, b) => RANK[a.strength] - RANK[b.strength]);
}

function rowSection(r: VerdictRow): string[] {
  const counters = counterevidenceOf(r);
  const head = [
    `### \`${clampLabel(r.key, 100)}\` (${r.kind}) — gate ${r.gate.pass ? 'PASS' : `FAIL ${r.gate.classification}`}`,
    '',
    `Per rung: ${r.series.map(formatNumber).join(' → ')}${r.settle != null ? ` → settle ${formatNumber(r.settle)}` : ''} · Shape \`${r.shape.shape}\``,
    '',
  ];
  if (counters.length === 0) {
    return [
      ...head,
      `**No counterevidence found.** Checked: ${CHECKED.join('; ')}. The claim still needs its retainer path and a cut (memlab_what_if) before it is filed.`,
    ];
  }
  return [
    ...head,
    `**Strongest: ${counters[0].detail}.**`,
    '',
    ...counters.map((c, i) => `${i + 1}. [${c.strength}] ${c.detail}`),
    '',
    `_Checked: ${CHECKED.join('; ')}._`,
  ];
}

export function registerCounterevidence(server: McpServer): void {
  server.tool(
    'memlab_counterevidence',
    'The falsification step before a leak claim: the strongest reasons the claim is WRONG, ranked strong / medium / weak, for one population of a ladder (`key`, `population` or `node_ids`, as memlab_validate_finding takes them, with `run_dir` or `paths` / `handles`). Reads the same rows as the leak gate and looks for: growth that drains at settle or shrinks once idle; a plateau (`step→flat`, `late-step`) or no growth; a last-interval Δ of 0; growth slowing towards a plateau; a bounded, transient or dev-only known family; dev-only after the dev cut, or production only beside a shorter dev path; bound evidence (a cleanup timer, a cap, an LRU) or a capture without numbers; an aggregate engine class or an artifact class; too few rungs. Prints "No counterevidence found" with what was checked when nothing argues against it. Run it on every row you are about to call a production leak, and quote the strongest reason for every row you call not a leak.',
    gateParamsShape(),
    async params => {
      try {
        const gate = await evidenceGate(params);
        if (gate.rows.length === 0) {
          return structuredResult(gate.lines.join('\n'), {rows: []});
        }
        const lines = [
          `## Counterevidence (${formatNumber(gate.rows.length)} population${gate.rows.length === 1 ? '' : 's'})`,
          '',
          '_Reasons a leak claim on this population would be wrong, strongest first. A strong reason overturns the claim unless the report names evidence against it._',
        ];
        // The exact match did not grow: the growing rows that contain the
        // key are listed too, so a flat class does not read as the answer.
        const widened = gate.lines.find(l =>
          l.includes('The exact match for the key did not grow'),
        );
        if (widened != null) lines.push('', widened);
        for (const r of gate.rows) lines.push('', ...rowSection(r));
        // A key that matched a class exactly may not be the population meant.
        const also = gate.lines.find(l => l.startsWith('_Also containing'));
        if (also != null) lines.push('', also);
        return structuredResult(lines.join('\n'), {
          rows: gate.rows.map(r => ({
            kind: r.kind,
            key: r.key,
            gate: r.gate.pass ? 'PASS' : 'FAIL',
            classification: r.gate.classification,
            counterevidence: counterevidenceOf(r),
            checked: CHECKED,
          })),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
