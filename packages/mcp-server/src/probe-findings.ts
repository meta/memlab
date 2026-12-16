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
 * Probe rows that grow linearly, as findings a fix and the finding index can
 * name.
 *
 * A probe (`memlab_react_update_queues`) measures a population no class
 * histogram ranks: pending update records are small, and the class they show
 * as is shared by every hook in the app. A leak only a probe found therefore
 * had no row in the leak report, so nothing could be registered against it
 * and nothing could say a later round saw it again. Each growing probe row
 * becomes a finding keyed the way `memlab_finding_index` keys a structured
 * finding (`kind` + `keys`), so its fingerprint is the one `check` computes.
 */

import fs from 'fs';
import path from 'path';

import {fingerprintOf, identityOf} from './tools/finding-index.js';
import {linearFit} from './tools/ladder-probe.js';
import {formatBytes, markdownTable} from './utils.js';

export type ProbeFindingKind = 'update-queue' | 'probe';

/** One probe row: a population counted on every rung. */
export interface ProbeRow {
  /** The probe that counted it, e.g. `react_update_queues`. */
  probe: string;
  /** Component (or setter) label the probe names the population by. */
  component: string;
  counts: number[];
  /** 1-based position among the component's stateful hooks, when known. */
  hookOrdinal?: number | null;
  /** The setter's variable name, when known. */
  setter?: string | null;
  /** Bytes the population holds on the last rung, when measured. */
  bytes?: number | null;
  /**
   * A display-only example (the hook of the longest queue), never part of
   * the fingerprint: a component-wide count keyed by one of its hooks would
   * change id whenever another hook's queue becomes the longest.
   */
  example?: string | null;
}

export interface ProbeFinding {
  kind: ProbeFindingKind;
  fingerprint: string;
  keys: Record<string, string>;
  probe: string;
  component: string;
  counts: number[];
  /** Least-squares slope per cycle (per rung without a cycle axis). */
  slope: number;
  r2: number;
  retained_bytes: number | null;
  example: string | null;
}

/** Below this r² a rising series is not called linear. */
export const PROBE_R2_MIN = 0.9;
/** Default slope floor: one record per cycle. */
export const PROBE_SLOPE_MIN = 1;

function keysOf(row: ProbeRow): {
  kind: ProbeFindingKind;
  keys: Record<string, string>;
} {
  if (row.hookOrdinal != null) {
    return {
      kind: 'update-queue',
      keys: {component: row.component, hook_ordinal: String(row.hookOrdinal)},
    };
  }
  if (row.setter != null && row.setter !== '') {
    return {
      kind: 'update-queue',
      keys: {component: row.component, setter: row.setter},
    };
  }
  return {kind: 'probe', keys: {probe: `${row.probe}:${row.component}`}};
}

/**
 * Rows whose counts rise at `slopeMin` or more per unit of `xs` (cycles, else
 * rung index) on a least-squares line with r² ≥ `PROBE_R2_MIN`, over 3 or more
 * rungs, steepest first.
 */
export function probeFindings(
  rows: readonly ProbeRow[],
  slopeMin: number = PROBE_SLOPE_MIN,
  xs?: readonly number[] | null,
): ProbeFinding[] {
  const out: ProbeFinding[] = [];
  for (const row of rows) {
    const n = row.counts.length;
    if (n < 3) continue;
    const axis =
      xs != null && xs.length === n ? [...xs] : row.counts.map((_, i) => i);
    const fit = linearFit(axis, [...row.counts]);
    if (!(fit.slope >= slopeMin) || fit.r2 < PROBE_R2_MIN) continue;
    const {kind, keys} = keysOf(row);
    const id = identityOf({kind, keys});
    if ('problem' in id) continue;
    out.push({
      kind,
      fingerprint: fingerprintOf(id.signature, []),
      keys: id.keys ?? keys,
      probe: row.probe,
      component: row.component,
      counts: [...row.counts],
      slope: Math.round(fit.slope * 1000) / 1000,
      r2: Math.round(fit.r2 * 1000) / 1000,
      retained_bytes: row.bytes ?? null,
      example: row.example ?? null,
    });
  }
  return out.sort((a, b) => b.slope - a.slope);
}

/** `kind` + `keys` as `memlab_finding_index` takes them, as JSON text. */
export function findingIndexArgs(f: ProbeFinding): string {
  return `kind: "${f.kind}", keys: ${JSON.stringify(f.keys)}`;
}

/**
 * The markdown section for a set of probe findings: a bold headline naming
 * the first few by fingerprint (a digest lifts it whole), then a table.
 */
export function probeFindingLines(
  findings: readonly ProbeFinding[],
  perCycle: boolean,
): string[] {
  if (findings.length === 0) return [];
  const unit = perCycle ? '/cycle' : '/rung';
  const keysText = (f: ProbeFinding): string =>
    Object.entries(f.keys)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ');
  const named = findings
    .slice(0, 3)
    .map(f => `\`${f.fingerprint}\` ${f.component} +${f.slope}${unit}`)
    .join('; ');
  return [
    '### Probe findings',
    '',
    `**Probe findings (${findings.length}): ${named}${findings.length > 3 ? '; …' : ''}.**`,
    '',
    markdownTable(
      [
        'Fingerprint',
        'Kind',
        'Keys',
        'Per rung',
        `Slope${unit}`,
        'r²',
        'Bytes (last rung)',
      ],
      findings.map(f => [
        `\`${f.fingerprint}\``,
        f.kind,
        f.example != null ? `${keysText(f)} (${f.example})` : keysText(f),
        f.counts.join(' · '),
        `+${f.slope}`,
        f.r2.toFixed(3),
        f.retained_bytes != null ? formatBytes(f.retained_bytes) : '—',
      ]),
      new Set([4, 5, 6]),
    ),
    '',
    `_A population a probe measured growing linearly (least-squares r² ≥ ${PROBE_R2_MIN}). The fingerprint is the finding id \`memlab_finding_index({action: "check", ${findingIndexArgs(findings[0])}})\` computes, so it can be checked, recorded and named by a fix._`,
    '',
  ];
}

type RungKey = Array<[string, number, number]>;

function rungKeyOf(paths: readonly string[]): RungKey | null {
  try {
    return paths.map(p => {
      const st = fs.statSync(p);
      return [path.resolve(p), st.size, st.mtimeMs];
    });
  } catch {
    return null;
  }
}

const PROBE_FILE = 'probe-findings.json';
const remembered = new Map<string, ProbeFinding[]>();

function probeFile(runDir: string): string {
  return path.join(runDir.replace(/\/$/, ''), 'analysis', PROBE_FILE);
}

/**
 * Keep `findings` for these rungs: in memory for this process and, with a
 * `runDir`, in `<runDir>/analysis/probe-findings.json` for a later session.
 * Best effort: a file that cannot be written is skipped.
 */
export function rememberProbeFindings(
  paths: readonly string[],
  findings: readonly ProbeFinding[],
  runDir?: string | null,
): void {
  const key = rungKeyOf(paths);
  if (key == null) return;
  remembered.set(JSON.stringify(key), [...findings]);
  if (runDir == null || runDir === '') return;
  try {
    const file = probeFile(runDir);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    // One entry per rung set: an A/B round's arms each have theirs, and a
    // single entry kept only the last arm's (often none).
    const sets = savedSets(file).filter(
      s => JSON.stringify(s.rungs) !== JSON.stringify(key),
    );
    sets.push({rungs: key, findings: [...findings]});
    fs.writeFileSync(file, JSON.stringify({version: 2, sets}), 'utf8');
  } catch {
    // The in-memory copy still answers this session.
  }
}

/**
 * The probe findings last computed for exactly these rungs (same files, same
 * size and mtime), or null when no probe has read them.
 */
export function probeFindingsFor(
  paths: readonly string[],
  runDir?: string | null,
): ProbeFinding[] | null {
  const key = rungKeyOf(paths);
  if (key == null) return null;
  const text = JSON.stringify(key);
  const hit = remembered.get(text);
  if (hit != null) return hit;
  if (runDir == null || runDir === '') return null;
  const saved = savedSets(probeFile(runDir)).find(
    s => JSON.stringify(s.rungs) === text,
  );
  return saved != null && Array.isArray(saved.findings) ? saved.findings : null;
}

interface SavedSet {
  rungs?: unknown;
  findings?: ProbeFinding[];
}

/** The rung sets saved in `file`: `{sets}`, or a version-1 single set. */
function savedSets(file: string): SavedSet[] {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as SavedSet & {
      sets?: SavedSet[];
    };
    if (Array.isArray(saved.sets)) return saved.sets;
    return saved.rungs != null
      ? [{rungs: saved.rungs, findings: saved.findings}]
      : [];
  } catch {
    return [];
  }
}
