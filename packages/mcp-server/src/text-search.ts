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
 * Word search over short free-text records (finding titles, notes,
 * signatures). A query is split into words; a record scores the fraction of
 * them it contains. A word of FUZZY_MIN_LENGTH or more characters also matches
 * a record word one edit away, so a one-letter typo still finds the record.
 */

export const FUZZY_MIN_LENGTH = 5;
/** Shorter words ("in", "a") match whole words only, not inside others. */
export const SUBSTRING_MIN_LENGTH = 3;

/** Lower-case words, split on anything that is not a letter or digit. */
export function searchTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(t => t !== '');
}

/** Whether `a` and `b` differ by at most one insertion, deletion or substitution. */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  if (short.length === long.length) {
    return short.slice(i + 1) === long.slice(i + 1);
  }
  return short.slice(i) === long.slice(i + 1);
}

function tokenFound(token: string, words: Set<string>, text: string): boolean {
  // A substring hit keeps camelCase and dotted names matchable by a part of
  // them ("timings" in `ResourceTimingsStore.timings`).
  if (token.length < SUBSTRING_MIN_LENGTH) return words.has(token);
  if (text.includes(token)) return true;
  if (token.length < FUZZY_MIN_LENGTH) return false;
  for (const w of words) {
    if (withinOneEdit(token, w)) return true;
  }
  return false;
}

/** Fraction (0..1) of the query's words found in `fields`. */
export function searchScore(
  queryTokens: string[],
  fields: Array<string | null | undefined>,
): number {
  if (queryTokens.length === 0) return 0;
  const text = fields
    .filter((f): f is string => f != null)
    .join(' ')
    .toLowerCase();
  const words = new Set(searchTokens(text));
  const found = queryTokens.filter(t => tokenFound(t, words, text)).length;
  return found / queryTokens.length;
}
