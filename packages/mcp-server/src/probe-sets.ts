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
 * Named probe sets, kept on disk across sessions.
 *
 * A hunt on one app measures the same handful of populations every round
 * (a collection count, duplicate models, a listener-record count). Each round
 * re-typed them into `ladder_probe` and `ab_compare`, and the battery could not
 * run them at all. A set is saved once, under a name, with an optional `match`
 * against the round's URL filter so the ladder tools pick it up by themselves.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

export type ProbeExpectation =
  'flat' | 'bounded' | 'grows' | 'absent' | 'present' | 'any';

/** Every {@link ProbeExpectation}, for the tool schemas. */
export const PROBE_EXPECTATIONS = [
  'flat',
  'bounded',
  'grows',
  'absent',
  'present',
  'any',
] as const;

export interface SavedProbe {
  code: string;
  /** The size a fix bounds the population at (see `memlab_ab_compare`). */
  cap?: number;
  expect?: ProbeExpectation;
  note?: string;
}

export interface ProbeSet {
  /** Substring of the round's URL filter that selects this set. */
  match?: string;
  /** Source run before every probe of the set. */
  prelude?: string;
  /** The round `memlab_eval_across({use: [set]})` runs on when given none. */
  run_dir?: string;
  probes: Record<string, SavedProbe>;
}

interface ProbeStore {
  version: 1;
  sets: Record<string, ProbeSet>;
}

export function probeStorePath(): string {
  const dir =
    process.env.MEMLAB_STATE_DIR ?? path.join(os.homedir(), '.memlab');
  return path.join(dir, 'probes.json');
}

export function readProbeSets(): Record<string, ProbeSet> {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(probeStorePath(), 'utf8'),
    ) as ProbeStore;
    if (parsed?.version === 1 && parsed.sets != null) return parsed.sets;
  } catch {
    // Missing or corrupt: no sets, rather than failing the tool reading them.
  }
  return {};
}

export function writeProbeSets(sets: Record<string, ProbeSet>): void {
  const file = probeStorePath();
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const store: ProbeStore = {version: 1, sets};
  // Write then rename: a torn write would read back as no sets, and the next
  // save would overwrite every saved set with that.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, file);
}

/** The URL strings a round records, lower-cased, for `match`. */
function roundUrls(runDir: string): string[] {
  try {
    const run = JSON.parse(
      fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'),
    ) as {
      config?: {url_filter?: unknown; url?: unknown};
      environment?: {url?: unknown};
    };
    return [run.config?.url_filter, run.config?.url, run.environment?.url]
      .filter((v): v is string => typeof v === 'string' && v !== '')
      .map(v => v.toLowerCase());
  } catch {
    return [];
  }
}

/**
 * The set to use: `name` when given (an unknown name throws; `"none"` or `""`
 * means no set), else the one set
 * with probes whose `match` appears in the round's URLs. None when nothing
 * matches or when two sets do, since guessing between them would measure the
 * wrong app.
 */
export function resolveProbeSet(
  name: string | undefined,
  runDir: string | undefined,
): {name: string; set: ProbeSet; auto: boolean} | null {
  if (name != null && (name === '' || name.toLowerCase() === 'none')) {
    return null;
  }
  const sets = readProbeSets();
  if (name != null) {
    const set = sets[name];
    if (set == null) {
      const known = Object.keys(sets);
      throw new Error(
        `No probe set named "${name}". ${known.length > 0 ? `Saved sets: ${known.join(', ')}.` : 'None are saved yet: `memlab_probes({mode: "save", …})`.'}`,
      );
    }
    return {name, set, auto: false};
  }
  if (runDir == null || runDir === '') return null;
  const urls = roundUrls(runDir);
  if (urls.length === 0) return null;
  const hits = Object.entries(sets).filter(
    ([, s]) =>
      Object.keys(s.probes ?? {}).length > 0 &&
      s.match != null &&
      s.match !== '' &&
      urls.some(u => u.includes((s.match as string).toLowerCase())),
  );
  if (hits.length !== 1) return null;
  const [setName, set] = hits[0];
  return {name: setName, set, auto: true};
}

/**
 * Whether a per-rung series meets its expectation. `flat`: the last rung is
 * within max(1, 5%) of the first, either way (a population that collapsed is
 * as suspect as one that grew: often the probe stopped finding it). `bounded`: under `cap` when one is given,
 * else the second half of the ladder grew at most a quarter as fast as the
 * first. `grows`: up at every step. `absent`: 0 at every rung. `present`:
 * above 0 at the last rung.
 */
export function judgeExpectation(
  series: Array<number | null>,
  expect: ProbeExpectation | undefined,
  cap: number | undefined,
): string | null {
  if (expect == null || expect === 'any') return null;
  const vals = series.filter((v): v is number => v != null);
  if (expect === 'absent' || expect === 'present') {
    if (vals.length === 0) return 'CANNOT JUDGE (no readable rung)';
    // -1 is "holder not found", not a count: no verdict from it.
    if (vals.some(v => v < 0)) {
      return 'CANNOT JUDGE (holder not found at some rung, -1)';
    }
    const peak = Math.max(...vals);
    const end = vals[vals.length - 1];
    if (expect === 'absent') {
      return vals.every(v => v === 0)
        ? 'OK (absent: 0 at every rung)'
        : `VIOLATED (expected absent, peaked at ${peak})`;
    }
    return end > 0
      ? `OK (present: ${end} at the last rung)`
      : 'VIOLATED (expected present, 0 at the last rung)';
  }
  if (vals.length < 2) return 'CANNOT JUDGE (fewer than 2 readable rungs)';
  if (vals.some(v => v === -1)) {
    return 'CANNOT JUDGE (holder not found at some rung, -1)';
  }
  const first = vals[0];
  const last = vals[vals.length - 1];
  if (expect === 'grows') {
    const stall = vals.findIndex((v, i) => i > 0 && v <= vals[i - 1]);
    return stall < 0
      ? `OK (grows: +${last - first} over ${vals.length - 1} step(s))`
      : `VIOLATED (expected grows, step ${stall} went ${vals[stall - 1]} → ${vals[stall]})`;
  }
  if (expect === 'flat') {
    const slack = Math.max(1, Math.abs(first) * 0.05);
    const moved = last - first;
    return Math.abs(moved) <= slack
      ? 'OK (flat)'
      : moved > 0
        ? `VIOLATED (expected flat, grew +${moved})`
        : `VIOLATED (expected flat, dropped ${moved})`;
  }
  if (cap != null) {
    const peak = Math.max(...vals);
    return peak <= cap
      ? `OK (bounded, peak ${peak} ≤ cap ${cap})`
      : `VIOLATED (expected ≤ ${cap}, peaked at ${peak})`;
  }
  if (vals.length < 3) {
    return 'CANNOT JUDGE (bounded without a cap needs 3 rungs)';
  }
  const mid = Math.floor((vals.length - 1) / 2);
  const early = vals[mid] - first;
  const late = last - vals[mid];
  // No growth in the first half (early <= 0) leaves a floor of 1: any later
  // growth is then growth that has not stopped, which is what VIOLATED means.
  return late <= Math.max(1, early * 0.25)
    ? 'OK (bounded: growth slowed)'
    : `VIOLATED (expected bounded, still growing: +${early} then +${late})`;
}

/** The set `memlab_eval({save_metric})` saves into. */
export const SAVED_METRICS_SET = 'metrics';

/**
 * Save `code` (with its `prelude` inlined, so it runs alone) as a named
 * metric, referenced as `@name` wherever a probe's code is accepted.
 */
export function saveMetric(name: string, code: string, prelude?: string): void {
  if (!/^[A-Za-z_][\w-]*$/.test(name)) {
    throw new Error(
      `save_metric: "${name}" is not a metric name (letters, digits, _ and -).`,
    );
  }
  const sets = readProbeSets();
  const set = sets[SAVED_METRICS_SET] ?? {probes: {}};
  set.probes[name] = {
    code:
      prelude != null && prelude.trim() !== ''
        ? `${prelude}\n;\n${code}`
        : code,
  };
  sets[SAVED_METRICS_SET] = set;
  writeProbeSets(sets);
}

/**
 * The probe `@name` (a saved metric) or `@set.probe` names, as code that runs
 * alone (the set's prelude inlined) and its `cap`. Not a reference: null.
 */
export function resolveMetricRef(
  value: string,
): {code: string; cap?: number} | null {
  const m = /^@([\w-]+)(?:\.([\w-]+))?$/.exec(value.trim());
  if (m == null) return null;
  const sets = readProbeSets();
  const [setName, probeName] =
    m[2] != null ? [m[1], m[2]] : [SAVED_METRICS_SET, m[1]];
  const set = sets[setName];
  const probe = set?.probes[probeName];
  if (set == null || probe == null) {
    const known = Object.entries(sets).flatMap(([s, v]) =>
      Object.keys(v.probes).map(p =>
        s === SAVED_METRICS_SET ? `@${p}` : `@${s}.${p}`,
      ),
    );
    throw new Error(
      `No saved metric ${value.trim()}. ` +
        (known.length > 0
          ? `Saved: ${known.slice(0, 20).join(', ')}.`
          : 'Save one with memlab_eval({code, save_metric: "name"}).'),
    );
  }
  const code =
    set.prelude != null && set.prelude.trim() !== ''
      ? `${set.prelude}\n;\n${probe.code}`
      : probe.code;
  return {code, ...(probe.cap != null ? {cap: probe.cap} : {})};
}

/** `metrics` with every `@ref` value replaced by the saved code. */
export function expandMetricRefs<
  T extends string | {code: string; cap?: number},
>(metrics: Record<string, T> | undefined): Record<string, T> | undefined {
  if (metrics == null) return metrics;
  const out: Record<string, T> = {};
  for (const [name, spec] of Object.entries(metrics)) {
    const code = typeof spec === 'string' ? spec : spec.code;
    const ref = resolveMetricRef(code);
    if (ref == null) {
      out[name] = spec;
    } else if (typeof spec === 'string') {
      out[name] = ref.code as T;
    } else {
      const obj = spec as {code: string; cap?: number};
      out[name] = {...obj, code: ref.code, cap: obj.cap ?? ref.cap} as T;
    }
  }
  return out;
}
