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
 * quoted strings, tokens, UUIDs, long hex runs and identifiers carrying a
 * digit run. A hash is the same in every session, so two notes that quote the
 * same value still match. A long digit run or a phone number is replaced by
 * its digit count instead. Class names, edge names, code identifiers, counts
 * and diff numbers stay readable, and so does a quoted code name inside
 * backticks (`keptInCode`).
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
  // A snapshot, screenshot or home path names the person and the round: one
  // under a home, temp, data or scratch root, a relative `./` or `../` one, or
  // a Windows one (`C:\…` or `C:/…`).
  {
    kind: 'path',
    pattern:
      // eslint-disable-next-line no-control-regex -- stops at a placeholder's delimiter
      /(?<![\w.~/-])(?:~|\.\.?|\/(?:tmp|home|data|Users|var|private|root|mnt|run|opt|scratch|srv|Volumes|workspace))\/[^\s<>"'`()[\],;\u0000]*|(?<![\w\\])[A-Za-z]:[\\/][^\s<>"'`()[\],;\u0000]*/g,
  },
  {kind: 'email', pattern: /[\w.%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g},
  // A JSON Web Token: base64url segments, the first an encoded `{"`.
  {kind: 'token', pattern: /\beyJ[\w-]{6,}\.[\w-]{6,}(?:\.[\w-]+)?/g},
  {
    kind: 'uuid',
    pattern:
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  },
  // A base64 or base62 token: 20 or more characters mixing upper and lower
  // case with at least two digits. A class or edge name rarely has two digits
  // in it, and `$` or `.` ends the run, so a React key's suffix is not one.
  {
    kind: 'token',
    pattern:
      /(?<![\w+/-])(?=[\w+/-]*\d[\w+/-]*\d)(?=[\w+/-]*[A-Z])(?=[\w+/-]*[a-z])[\w+/-]{20,}={0,2}(?![\w+/=-])/g,
  },
  {kind: 'value', pattern: /\b[A-Za-z][A-Za-z0-9]*[_-]\d{4,}\w*/g},
  // Not the digits after a decimal point: `0.025000005960464478` is a
  // number's value, never an id. A run with a letter in it is never a
  // fraction, so it is hashed after `2.` too, unless the letter is a float's
  // exponent (`1.7976931348623157e+308`).
  // A run of digits alone is left to the number rule, which counts it.
  {
    kind: 'hex',
    pattern:
      /(?<!\d\.)\b(?=\d*[a-f])[0-9a-f]{16,}\b|\b(?!\d*e[+-]?\d{1,3}\b)(?=\d*[a-f])[0-9a-f]{16,}\b/gi,
  },
  // A phone number as written: with a `+` country code (any grouping of 8
  // or more digits), a `(area)` code, or `-` or `.` before its last group,
  // a bare country code allowed (`1-650-555-1234`). Spaces alone do not make
  // one: `128 256 1024` is a series of sizes.
  {
    kind: 'phone',
    pattern:
      /(?<![\w+.-])(?:\+\d{1,3}[ .-]?(?:\(\d{3}\)|\d{3})[ .-]?\d{3}[ .-]?\d{4}|\+(?=(?:[ .()-]{0,2}\d){8})\d{1,3}(?:[ .-](?:\(\d{1,4}\)|\d{1,5})){2,5}|\(\d{3}\)[ .-]?\d{3}[ .-]\d{4}|(?:\d{1,3}[.-])?\d{3}([.-])\d{3}\1\d{4}|(?:\d{1,3} )?\d{3} \d{3}-\d{4})(?![\w-]|\.\d)/g,
  },
  {kind: 'number', pattern: /(?<!\d\.)\b\d{9,}\b/g},
];

/**
 * A quoted code name inside an inline code span (`class_name: "Foo"`), which
 * the quote rules leave alone: one token of word characters, `$`, `.`, `:` or
 * `-`, starting with a letter, `_` or `$`, at most 80 characters and with no
 * run of 4 digits. It carries no more than the same name written bare, which
 * already stays; the rules after the quote rules still see it, so an id or a
 * token in it is still hashed. A phrase (anything with a space) or a quote
 * outside a code span is hashed as before.
 */
const CODE_TOKEN = /^[A-Za-z_$][\w$.:-]{0,79}$/;

function keptInCode(match: string, offset: number, whole: string): boolean {
  const inner = match.slice(1, -1);
  if (!CODE_TOKEN.test(inner) || /\d{4}/.test(inner)) return false;
  const lineStart = whole.lastIndexOf('\n', offset - 1) + 1;
  const ticks = whole.slice(lineStart, offset).split('`').length - 1;
  if (ticks % 2 === 0) return false;
  const end = offset + match.length;
  const lineEnd = whole.indexOf('\n', end);
  return whole
    .slice(end, lineEnd === -1 ? whole.length : lineEnd)
    .includes('`');
}

/**
 * Kinds replaced by their digit count, not a hash: a 9 to 12 digit value is
 * recovered from its hash by trying every one. So is an identifier carrying
 * such a run (`uid_100012345678`, or `ownerUserId_100012345678`, which reads
 * as a token): its prefix is easily guessed.
 */
const COUNTED = new Set(['number', 'phone']);
const COUNTED_WITH_LONG_RUN = new Set(['value', 'token']);

function placeholder(kind: string, match: string): string {
  return COUNTED.has(kind) ||
    (COUNTED_WITH_LONG_RUN.has(kind) && /\d{9}/.test(match))
    ? `(${kind} ${match.replace(/\D/g, '').length} digits)`
    : `(${kind} ${shortHash(match)})`;
}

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
    out = out.replace(
      pattern,
      (match: string, offset: number, whole: string) => {
        if (kind === 'string' && keptInCode(match, offset, whole)) return match;
        replacements.push(placeholder(kind, match));
        return `\u0000${replacements.length - 1}\u0000`;
      },
    );
  }
  // eslint-disable-next-line no-control-regex -- the placeholder's delimiters
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i: string) => replacements[+i]);
  const scrubbed = replacements.length;
  const truncated = out.length > maxChars;
  if (truncated) out = `${out.slice(0, maxChars - 1)}…`;
  return {text: out.trim(), scrubbed, truncated};
}
