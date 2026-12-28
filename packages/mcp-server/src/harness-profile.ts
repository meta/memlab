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
 * Harness profiles and scaffold groups.
 *
 * A scaffold is guidance a weaker model needs and a stronger one may not:
 * specialist tools on by default, next-call pointers, digests of repeated
 * notes, forced background-job polling, and refusals that guard a
 * measurement inside a tool rather than in the claim check. Each group can
 * be turned off on its own, so its value can be measured per model by
 * removing it (an ablation), and a profile turns a set of groups off at once:
 *
 * - `full` (default): every scaffold on, today's harness.
 * - `lean`: every scaffold off; boundaries, the heap engine, full artifacts
 *   on disk, the claim checks and a per-call meter stay.
 *
 * `MEMLAB_HARNESS_PROFILE` names the profile; `MEMLAB_SCAFFOLDS_OFF` and
 * `MEMLAB_SCAFFOLDS_ON` (comma lists of groups) turn single groups off or back
 * on over it. Boundaries (privacy scrubbing, recording, budget caps, the port
 * lock) are not scaffolds and no setting here changes them.
 */

export const DEFAULT_HARNESS_PROFILE = 'full';

export const SCAFFOLD_GROUPS = [
  'specialists',
  'pointers',
  'digests',
  'job_polling',
  'process_refusals',
] as const;
export type ScaffoldGroup = (typeof SCAFFOLD_GROUPS)[number];

type Env = Record<string, string | undefined>;

const PROFILE_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** The groups each profile turns off. An unknown profile behaves as `full`. */
const PROFILE_OFF: ReadonlyMap<string, readonly ScaffoldGroup[]> = new Map<
  string,
  readonly ScaffoldGroup[]
>([
  ['full', []],
  ['lean', SCAFFOLD_GROUPS],
]);

/**
 * `MEMLAB_HARNESS_PROFILE` as an id: lowercased, spaces and `_` as `-`;
 * unset is `full`, and a value that is not an id is `other`.
 */
export function harnessProfile(env: Env = process.env): string {
  const raw = env.MEMLAB_HARNESS_PROFILE;
  if (raw == null || raw.trim() === '') return DEFAULT_HARNESS_PROFILE;
  const id = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  return PROFILE_ID.test(id) ? id : 'other';
}

function groups(raw: string | undefined): ScaffoldGroup[] {
  return (raw ?? '')
    .split(',')
    .map(s => s.trim().toLowerCase().replace(/-/g, '_'))
    .filter((s): s is ScaffoldGroup =>
      (SCAFFOLD_GROUPS as readonly string[]).includes(s),
    );
}

/** The scaffold groups turned off, in `SCAFFOLD_GROUPS` order. */
export function scaffoldsOff(env: Env = process.env): ScaffoldGroup[] {
  const off = new Set<ScaffoldGroup>([
    ...(PROFILE_OFF.get(harnessProfile(env)) ?? []),
    ...groups(env.MEMLAB_SCAFFOLDS_OFF),
  ]);
  for (const g of groups(env.MEMLAB_SCAFFOLDS_ON)) off.delete(g);
  return SCAFFOLD_GROUPS.filter(g => off.has(g));
}

/** Whether a scaffold group is on for this process. */
export function scaffoldOn(
  group: ScaffoldGroup,
  env: Env = process.env,
): boolean {
  return !scaffoldsOff(env).includes(group);
}

/**
 * The per-call meter (time, server memory, resident snapshots) closes every
 * answer under `lean`, or with `MEMLAB_METER=1`: a model that manages its own
 * budget needs to see what each call cost.
 */
export function meterOn(env: Env = process.env): boolean {
  return (
    harnessProfile(env) === 'lean' ||
    /^(1|true|yes)$/i.test(env.MEMLAB_METER ?? '')
  );
}
