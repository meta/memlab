/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import {createHash} from 'crypto';

/**
 * Prose written about a finding (an explanation, a root cause, a fix's
 * rationale, a round write-up) leaves the host in a record, so it is scrubbed
 * first. What an agent quotes from a heap or a page is replaced by a short
 * hash: URLs, file paths under a home or temp directory, email addresses,
 * quoted strings, long digit and hex runs (ids, tokens) and identifiers
 * carrying such a run. A hash is the same in every
 * session, so two notes that quote the same value still match. Class names,
 * edge names, code identifiers, counts and diff numbers stay readable.
 *
 * The plugin's `run_record.py` applies the same rules to round write-ups;
 * `note-scrub-vectors.json` holds the cases both must agree on.
 */

/** Characters kept per field. */
export const MAX_NOTE_CHARS = 8000;

function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

const RULES: ReadonlyArray<{kind: string; pattern: RegExp}> = [
  // Quoted spans first, of any length on one line, so a quoted URL or path is
  // hashed by its own text.
  {kind: 'string', pattern: /"[^"\n]+"/g},
  {kind: 'string', pattern: /“[^”\n]+”/g},
  // A single-quoted span opens and closes between word boundaries, and an
  // apostrophe between two letters inside it (`'don't'`) does not close it,
  // so a lone apostrophe (the app's state) is left alone.
  {kind: 'string', pattern: /(?<![\w'])'(?:[^'\n]|(?<=\w)'(?=\w))+'(?![\w'])/g},
  {
    kind: 'url',
    pattern:
      // eslint-disable-next-line no-control-regex -- stops at a placeholder's delimiter
      /\b(?:https?|wss?|ftp|file|blob|data|mailto|javascript|chrome-extension):[^\s<>"'`)\]\u0000]+/gi,
  },
  // A snapshot, screenshot or home path names the person and the round.
  {
    kind: 'path',
    pattern:
      // eslint-disable-next-line no-control-regex -- stops at a placeholder's delimiter
      /(?<![\w.~/-])(?:~|\/(?:tmp|home|data|Users|var|private|root|mnt|run|opt))\/[^\s<>"'`()[\],;\u0000]*/g,
  },
  {kind: 'email', pattern: /[\w.%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g},
  {kind: 'value', pattern: /\b[A-Za-z][A-Za-z0-9]*[_-]\d{4,}\w*/g},
  // Not the digits after a decimal point: `0.025000005960464478` is a
  // number's value, never an id. A run with a letter in it is never a
  // fraction, so it is hashed after `2.` too, unless the letter is a float's
  // exponent (`1.7976931348623157e+308`).
  {
    kind: 'hex',
    pattern:
      /(?<!\d\.)\b[0-9a-f]{16,}\b|\b(?!\d*e(?:[+-]?\d+)?\b)(?=\d*[a-f])[0-9a-f]{16,}\b/gi,
  },
  {kind: 'number', pattern: /(?<!\d\.)\b\d{9,}\b/g},
];

// Control characters other than tab and newline.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export interface ScrubbedNote {
  text: string;
  /** How many spans were replaced by a hash. */
  scrubbed: number;
  truncated: boolean;
}

/**
 * `text` fit to leave the host: quoted values hashed, control characters
 * dropped, cut to `maxChars`.
 */
export function scrubNote(
  text: string,
  maxChars: number = MAX_NOTE_CHARS,
): ScrubbedNote {
  // A replacement waits as a placeholder until every rule has run, so a later
  // rule never rewrites the hash of an earlier one.
  const replacements: string[] = [];
  let out = text.replace(CONTROL, '').replace(/\r\n?/g, '\n');
  for (const {kind, pattern} of RULES) {
    out = out.replace(pattern, match => {
      replacements.push(`(${kind} ${shortHash(match)})`);
      return `\u0000${replacements.length - 1}\u0000`;
    });
  }
  // eslint-disable-next-line no-control-regex -- the placeholder's delimiters
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i: string) => replacements[+i]);
  const scrubbed = replacements.length;
  const truncated = out.length > maxChars;
  if (truncated) out = `${out.slice(0, maxChars - 1)}…`;
  return {text: out.trim(), scrubbed, truncated};
}
