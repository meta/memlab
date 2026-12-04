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
 * Eval code as a session record carries it: a hash that two equivalent
 * snippets share, and the code's first characters with every quoted value
 * hashed. Across sessions, the most repeated eval shapes are the questions
 * the fixed tools do not answer yet.
 */

/** Characters of the code kept in a record. */
export const CODE_HEAD_CHARS = 200;

type TokenKind =
  'comment' | 'space' | 'string' | 'regexp' | 'number' | 'word' | 'punct';

interface Token {
  kind: TokenKind;
  text: string;
}

const isIdent = (c: string | undefined): boolean =>
  c != null && /[\w$]/.test(c);

/** Words after which a `/` starts a regular expression, not a division. */
const REGEXP_AFTER_WORD = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);

function regexpAllowed(prev: Token | undefined): boolean {
  if (prev == null) return true;
  if (prev.kind === 'word') return REGEXP_AFTER_WORD.has(prev.text);
  if (prev.kind === 'punct') return !/^[)\]}]$/.test(prev.text);
  return false;
}

/** Index just past a regular expression literal opening at `i`, or -1. */
function regexpEnd(code: string, i: number): number {
  let inClass = false;
  for (let j = i + 1; j < code.length; j++) {
    const c = code[j];
    if (c === '\n') return -1;
    if (c === '\\') {
      j++;
    } else if (c === '[') {
      inClass = true;
    } else if (c === ']') {
      inClass = false;
    } else if (c === '/' && !inClass) {
      let k = j + 1;
      while (k < code.length && /[a-z]/i.test(code[k])) k++;
      return k;
    }
  }
  return -1;
}

/** Index just past the comment, string or regexp opening at `i`, or -1. */
function literalEnd(
  code: string,
  i: number,
  prev: Token | undefined,
): {kind: TokenKind; end: number} | null {
  const c = code[i];
  const next = code[i + 1];
  if (c === '/' && next === '/') {
    const nl = code.indexOf('\n', i);
    return {kind: 'comment', end: nl < 0 ? code.length : nl};
  }
  if (c === '/' && next === '*') {
    const end = code.indexOf('*/', i + 2);
    return {kind: 'comment', end: end < 0 ? code.length : end + 2};
  }
  if (c === '"' || c === "'" || c === '`') {
    let j = i + 1;
    while (j < code.length && code[j] !== c) j += code[j] === '\\' ? 2 : 1;
    return {kind: 'string', end: Math.min(j + 1, code.length)};
  }
  if (c === '/' && regexpAllowed(prev)) {
    const end = regexpEnd(code, i);
    if (end > 0) return {kind: 'regexp', end};
  }
  return null;
}

/**
 * The code as tokens: comments, whitespace runs, string / template and
 * regular expression literals, numbers, words and single punctuators. A
 * `/` is read as a regular expression where an operand is expected, so a
 * `//` inside `/https?:\/\//` is not a comment.
 */
function tokenize(code: string): Token[] {
  const out: Token[] = [];
  let prev: Token | undefined;
  let i = 0;
  const push = (kind: TokenKind, end: number): void => {
    const t = {kind, text: code.slice(i, end)};
    out.push(t);
    if (kind !== 'comment' && kind !== 'space') prev = t;
    i = end;
  };
  while (i < code.length) {
    const c = code[i];
    const lit = literalEnd(code, i, prev);
    if (lit != null) {
      push(lit.kind, lit.end);
      continue;
    }
    let j = i + 1;
    if (/\s/.test(c)) {
      while (j < code.length && /\s/.test(code[j])) j++;
      push('space', j);
    } else if (/\d/.test(c)) {
      // A digit never continues a word here: a word is read whole below.
      while (j < code.length && /[\w.]/.test(code[j])) j++;
      push('number', j);
    } else if (isIdent(c)) {
      while (j < code.length && isIdent(code[j])) j++;
      push('word', j);
    } else {
      push('punct', j);
    }
  }
  return out;
}

/**
 * The code with comments dropped, whitespace kept only where it separates two
 * words, and every numeric literal read as `0` (node ids and limits differ
 * between two runs of the same question). String, template and regular
 * expression literals are kept as written: a class name is part of the
 * question.
 */
export function normalizeEvalCode(code: string): string {
  let out = '';
  let pendingSpace = false;
  for (const t of tokenize(code)) {
    if (t.kind === 'comment' || t.kind === 'space') {
      pendingSpace = true;
      continue;
    }
    const text = t.kind === 'number' ? '0' : t.text;
    if (pendingSpace && isIdent(out[out.length - 1]) && isIdent(text[0])) {
      out += ' ';
    }
    pendingSpace = false;
    out += text;
  }
  return out;
}

const shortHash = (text: string): string =>
  createHash('sha256').update(text).digest('hex').slice(0, 12);

/**
 * A literal's body that is a code name (a class, edge or helper name) and so
 * stays readable: one word-like token, no digit run that reads as an id.
 */
const isCodeName = (body: string): boolean =>
  /^[A-Za-z_$#][\w$#.:-]{0,79}$/.test(body) && !/\d{4,}/.test(body);

/**
 * The code fit to leave the host: a string, template or regular expression
 * literal that is not a plain code name, every comment, and any number of
 * nine or more digits are replaced by a short hash. Eval code quotes what
 * it searches for (a URL, a message, an id), and that is snapshot content.
 */
export function scrubEvalCode(code: string): string {
  let out = '';
  for (const t of tokenize(code)) {
    if (t.kind === 'comment') {
      out += `/* (comment ${shortHash(t.text)}) */`;
    } else if (t.kind === 'string' || t.kind === 'regexp') {
      const body =
        t.kind === 'string'
          ? t.text.slice(1, -1)
          : t.text.slice(1, t.text.lastIndexOf('/'));
      out += isCodeName(body)
        ? t.text
        : `(${t.kind === 'string' ? 'string' : 'regexp'} ${shortHash(t.text)})`;
    } else if (t.kind === 'number' && /\d{9,}/.test(t.text)) {
      out += `(number ${shortHash(t.text)})`;
    } else {
      out += t.text;
    }
  }
  return out;
}

/** `code_hash` (12 hex of the normalized code) and `code_head` for a record. */
export function evalCodeFields(code: string): {
  code_hash: string;
  code_head: string;
  code_chars: number;
} {
  return {
    code_hash: shortHash(normalizeEvalCode(code)),
    code_head: scrubEvalCode(code).slice(0, CODE_HEAD_CHARS),
    code_chars: code.length,
  };
}
