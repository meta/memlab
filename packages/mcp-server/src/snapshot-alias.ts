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
 * The names a resident snapshot answers to besides its handle and its path,
 * the same for every tool that takes a snapshot: `r<N>` (its rung number, the
 * `NN` of `rung_NN_…`), `first` / `last` (the lowest / highest driven rung),
 * `settle` (the settle rung), and its file stem (`rung_01_c43` for
 * `rung_01_c43.heapsnapshot.gz`). Each resolves only when it names exactly
 * one resident: two rounds both holding a `rung_00_…` make `r0` ambiguous,
 * rungs of two round directories make `first` / `last` / `settle`
 * ambiguous, and an ambiguous name is refused rather than guessed.
 */

export interface AliasCandidate {
  handle: string;
  fileName: string;
  /** The rung's own path (not a decompressed temporary copy's). */
  filePath: string;
}

/** A snapshot file name without `.heapsnapshot` / `.heaptimeline` / `.gz`. */
export function snapshotStem(name: string): string {
  return name
    .replace(/^.*[/\\]/, '')
    .replace(/\.gz$/i, '')
    .replace(/\.(heapsnapshot|heaptimeline)$/i, '');
}

const RUNG_NUMBER = /^rung_(\d+)_/i;
const RUNG_ALIAS = /^r(?:ung)?_?(\d+)$/i;
const SETTLE_STEM = /^rung_\d+_settle\b/i;

function rungNumber(c: AliasCandidate): number | null {
  const m = RUNG_NUMBER.exec(snapshotStem(c.fileName));
  return m == null ? null : Number(m[1]);
}

const isSettle = (c: AliasCandidate): boolean =>
  SETTLE_STEM.test(snapshotStem(c.fileName));

/** True for a `rung_NN_…` snapshot file name. */
export function isRungFile(fileName: string): boolean {
  return RUNG_NUMBER.test(snapshotStem(fileName));
}

/** The directory a path is in. */
export function dirOf(filePath: string): string {
  return filePath.replace(/[/\\][^/\\]*$/, '');
}

/** The directories holding rung files, when more than one does. */
function roundDirs(all: readonly AliasCandidate[]): string[] {
  const dirs = [
    ...new Set(
      all.filter(c => isRungFile(c.fileName)).map(c => dirOf(c.filePath)),
    ),
  ];
  return dirs.length > 1 ? dirs.sort() : [];
}

function only(hits: AliasCandidate[]): string | null {
  return hits.length === 1 ? hits[0].handle : null;
}

/**
 * The driven rungs, oldest first, when no rung number is held twice (two
 * rounds' rungs: which one is `first` is a guess).
 */
function drivenRungs(all: AliasCandidate[]): AliasCandidate[] | null {
  const numbered = all.filter(c => rungNumber(c) != null && !isSettle(c));
  if (numbered.length === 0) {
    const plain = all.filter(c => !isSettle(c));
    return plain.length > 0 ? plain : null;
  }
  if (new Set(numbered.map(rungNumber)).size < numbered.length) return null;
  return [...numbered].sort(
    (a, b) => (rungNumber(a) as number) - (rungNumber(b) as number),
  );
}

/**
 * The handle `ref` names by alias or stem among `all` (load order), or null
 * when it names none or more than one.
 */
export function aliasHandle(
  ref: string,
  all: readonly AliasCandidate[],
): string | null {
  const want = ref.trim();
  const lower = want.toLowerCase();
  const list = [...all];
  const rung = RUNG_ALIAS.exec(want);
  if (rung != null) {
    const n = Number(rung[1]);
    if (list.some(c => rungNumber(c) != null)) {
      return only(list.filter(c => rungNumber(c) === n));
    }
    // No rung-numbered file is resident: `rN` is the N-th in load order.
    return list[n]?.handle ?? null;
  }
  if (
    (lower === 'first' || lower === 'last' || lower === 'settle') &&
    roundDirs(list).length > 0
  ) {
    return null;
  }
  if (lower === 'first' || lower === 'last') {
    const driven = drivenRungs(list);
    if (driven == null) return null;
    return (lower === 'first' ? driven[0] : driven[driven.length - 1]).handle;
  }
  if (lower === 'settle') return only(list.filter(isSettle));
  const stem = snapshotStem(want);
  const byHandle = list.filter(c => snapshotStem(c.handle) === stem);
  if (byHandle.length > 0) return only(byHandle);
  return only(list.filter(c => snapshotStem(c.fileName) === stem));
}

/**
 * Why `ref` (`first` / `last` / `r<N>`) names no single resident when more
 * than one could be meant, e.g. "rung 1 is resident from 2 files (a, b)";
 * null when it is not ambiguous.
 */
export function aliasAmbiguity(
  ref: string,
  all: readonly AliasCandidate[],
): string | null {
  const want = ref.trim().toLowerCase();
  const rung = RUNG_ALIAS.exec(want);
  const numbered = all.filter(c => rungNumber(c) != null && !isSettle(c));
  const byNumber = new Map<number, AliasCandidate[]>();
  for (const c of numbered) {
    const n = rungNumber(c) as number;
    byNumber.set(n, [...(byNumber.get(n) ?? []), c]);
  }
  const twice = [...byNumber.entries()].filter(
    ([n, cs]) => cs.length > 1 && (rung == null || n === Number(rung[1])),
  );
  const advice =
    ". Name the rung by its handle or path, or unload the other round's rungs.";
  if (
    twice.length > 0 &&
    (rung != null || want === 'first' || want === 'last')
  ) {
    const files = (cs: AliasCandidate[]): string =>
      cs.map(c => c.filePath).join(', ');
    return (
      `\`${ref}\` is ambiguous: ` +
      twice
        .map(
          ([n, cs]) =>
            `rung ${n} is resident from ${cs.length} files (${files(cs)})`,
        )
        .join('; ') +
      advice
    );
  }
  const dirs = roundDirs(all);
  if (
    dirs.length > 0 &&
    (want === 'first' || want === 'last' || want === 'settle')
  ) {
    return `\`${ref}\` is ambiguous: the resident rungs come from ${dirs.length} round directories (${dirs.join(', ')})${advice}`;
  }
  return null;
}

/** The aliases each resident answers to, as `handle (r3, last)`. */
export function aliasesOf(all: readonly AliasCandidate[]): string[] {
  const list = [...all];
  const names = ['first', 'last', 'settle'];
  return list.map(c => {
    const own: string[] = [];
    const n = rungNumber(c);
    const rName = n != null ? `r${n}` : `r${list.indexOf(c)}`;
    if (aliasHandle(rName, list) === c.handle) own.push(rName);
    for (const a of names) {
      if (aliasHandle(a, list) === c.handle) own.push(a);
    }
    return own.length > 0 ? `${c.handle} (${own.join(', ')})` : c.handle;
  });
}

/** For an error: what a snapshot reference may be, and what is resident. */
export function snapshotRefHelp(all: readonly AliasCandidate[]): string {
  const resident =
    all.length > 0
      ? `Resident: ${aliasesOf(all).join(', ')}.`
      : 'No snapshot is resident.';
  return (
    `${resident} A snapshot is named by its handle, its file stem or path ` +
    '(`.heapsnapshot` / `.heapsnapshot.gz` either way), `r<N>` (its rung number, `rung_NN_…`; the N-th loaded when no rung files are resident), ' +
    'or `first` / `last` / `settle`.'
  );
}
