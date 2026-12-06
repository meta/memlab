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
  /**
   * For a `)` or a `++` / `--`: whether a `/` after it starts a regular
   * expression. A `)` that closes an `if (…)`, `while (…)`, `for (…)`,
   * `for await (…)` or `with (…)` head ends a statement head, so an operand comes next; a
   * postfix `++` ends an operand, so a `/` after it divides.
   */
  regexpNext?: boolean;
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

/** Words whose `(…)` head is followed by a statement, not an operator. */
const CONTROL_HEADS = new Set(['if', 'while', 'for', 'with']);

function regexpAllowed(prev: Token | undefined): boolean {
  if (prev == null) return true;
  if (prev.kind === 'word') return REGEXP_AFTER_WORD.has(prev.text);
  if (prev.regexpNext != null) return prev.regexpNext;
  if (prev.kind === 'punct') return !/^[\]}]$/.test(prev.text);
  return false;
}

/** Whether a token ends an operand, so a `++` / `--` after it is postfix. */
const endsOperand = (t: Token | undefined): boolean =>
  t != null &&
  (t.kind === 'number' ||
    t.kind === 'string' ||
    t.kind === 'regexp' ||
    (t.kind === 'word' && !REGEXP_AFTER_WORD.has(t.text)) ||
    (t.kind === 'punct' && /^[)\]}]$/.test(t.text)));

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

/** Index just past the `'` or `"` string opening at `i`. */
function quotedEnd(code: string, i: number): number {
  let j = i + 1;
  while (j < code.length && code[j] !== code[i]) {
    j += code[j] === '\\' ? 2 : 1;
  }
  return Math.min(j + 1, code.length);
}

/**
 * Index just past the template literal opening at `i`. A `${…}` substitution
 * is read to its matching `}`, so a string or template nested inside it
 * stays part of this one literal.
 */
function templateEnd(code: string, i: number): number {
  let j = i + 1;
  while (j < code.length) {
    const c = code[j];
    if (c === '\\') {
      j += 2;
    } else if (c === '`') {
      return j + 1;
    } else if (c === '$' && code[j + 1] === '{') {
      j = substitutionEnd(code, j + 2);
    } else {
      j++;
    }
  }
  return code.length;
}

/** Index just past the `}` closing a template substitution whose body starts at `i`. */
function substitutionEnd(code: string, i: number): number {
  let depth = 0;
  let j = i;
  while (j < code.length) {
    const c = code[j];
    if (c === '"' || c === "'") {
      j = quotedEnd(code, j);
    } else if (c === '`') {
      j = templateEnd(code, j);
    } else if (c === '{') {
      depth++;
      j++;
    } else if (c === '}') {
      if (depth === 0) return j + 1;
      depth--;
      j++;
    } else {
      j++;
    }
  }
  return code.length;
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
  if (c === '"' || c === "'") return {kind: 'string', end: quotedEnd(code, i)};
  if (c === '`') return {kind: 'string', end: templateEnd(code, i)};
  if (c === '/' && regexpAllowed(prev)) {
    const end = regexpEnd(code, i);
    if (end > 0) return {kind: 'regexp', end};
  }
  return null;
}

/**
 * The code as tokens: comments, whitespace runs, string / template and
 * regular expression literals, numbers, words and single punctuators (`++`
 * and `--` are one). A `/` is read as a regular expression where an operand
 * is expected, so a `//` inside `/https?:\/\//` is not a comment, and the
 * body of `if (ok) /term/.test(s)` is one regexp, not words.
 */
function tokenize(code: string): Token[] {
  const out: Token[] = [];
  let prev: Token | undefined;
  let beforePrev: Token | undefined;
  // One entry per open `(`: whether it opens a control statement's head.
  const parens: boolean[] = [];
  let i = 0;
  const isWord = (t: Token | undefined, text: string): boolean =>
    t?.kind === 'word' && t.text === text;
  const push = (kind: TokenKind, end: number): void => {
    const t: Token = {kind, text: code.slice(i, end)};
    if (kind === 'punct') {
      if (t.text === '(') {
        parens.push(
          (prev?.kind === 'word' && CONTROL_HEADS.has(prev.text)) ||
            (isWord(prev, 'await') && isWord(beforePrev, 'for')),
        );
      } else if (t.text === ')') {
        t.regexpNext = parens.pop() ?? false;
      } else if (t.text === '++' || t.text === '--') {
        t.regexpNext = !endsOperand(prev);
      }
    }
    out.push(t);
    if (kind !== 'comment' && kind !== 'space') {
      beforePrev = prev;
      prev = t;
    }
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
      if ((c === '+' || c === '-') && code[j] === c) j++;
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
 * A string literal's body that is a code name (a class, edge or helper name)
 * and so stays readable: one identifier-like token, no `.` or `:` (a host
 * name or URL), no digit run that reads as an id.
 */
const isCodeName = (body: string): boolean =>
  /^[A-Za-z_$#][\w$#-]{0,79}$/.test(body) && !/\d{4,}/.test(body);

/** Calls whose first argument is text searched for, not a code name. */
const SEARCH_CALLS = new Set([
  'includes',
  'indexOf',
  'lastIndexOf',
  'startsWith',
  'endsWith',
  'match',
  'matchAll',
  'search',
  'replace',
  'replaceAll',
  'split',
  'localeCompare',
  'countStrings',
  'stringsWithPrefix',
  'RegExp',
]);

const EQUALITY = new Set(['==', '===', '!=', '!==']);

/** `ops`, one punctuator per character, read as an equality operator, or null. */
function equalityOf(ops: Token[]): string | null {
  const text = ops.map(t => t.text).join('');
  return ops.every(t => t.kind === 'punct') && EQUALITY.has(text) ? text : null;
}

const CLOSE: Record<string, string> = {'(': ')', '[': ']'};
const OPEN: Record<string, string> = {')': '(', ']': '['};

/**
 * Where the balanced group opening (or, going back, closing) at `k` ends in
 * `solid`, one past it; -1 when it never does.
 */
function skipGroup(solid: Token[], k: number, step: 1 | -1): number {
  const open = solid[k].text;
  const close = step === 1 ? CLOSE[open] : OPEN[open];
  let depth = 0;
  for (let j = k; j >= 0 && j < solid.length; j += step) {
    if (solid[j].kind !== 'punct') continue;
    if (solid[j].text === open) depth++;
    else if (solid[j].text === close && --depth === 0) return j + step;
  }
  return -1;
}

// Words that end a member and call chain: `return n.name === 'Foo'` compares
// `n.name`, and `if (a.value) n.name === 'Foo'` is two statements.
const CHAIN_KEYWORDS = new Set([
  'await',
  'case',
  'const',
  'delete',
  'do',
  'else',
  'for',
  'if',
  'in',
  'instanceof',
  'let',
  'new',
  'of',
  'return',
  'switch',
  'throw',
  'typeof',
  'var',
  'void',
  'while',
  'yield',
]);

type ChainUnit = 'word' | 'dot' | 'q' | 'group' | 'literal';

// Which unit may follow which, left to right, inside one chain: `a.b`,
// `a(…)`, `a[…]`, `a?.b`, `'x'.trim()`. Two words, or a group and a word,
// side by side are two expressions.
const CHAIN_NEXT: Record<ChainUnit, readonly ChainUnit[]> = {
  word: ['dot', 'group', 'q'],
  group: ['dot', 'group', 'q'],
  literal: ['dot', 'group'],
  dot: ['word', 'group'],
  q: ['dot'],
};

/**
 * The chain unit `solid[k]` is. A keyword right after a `.` (not a spread's
 * `...`) is a property name: `rec.new.value`.
 */
function chainUnit(solid: Token[], k: number, step: 1 | -1): ChainUnit | null {
  const t = solid[k];
  if (t.kind === 'word') {
    const member = solid[k - 1]?.text === '.' && solid[k - 2]?.text !== '.';
    return CHAIN_KEYWORDS.has(t.text) && !member ? null : 'word';
  }
  if (t.kind !== 'punct') return null;
  if (t.text === '.') return 'dot';
  if (t.text === '?') return 'q';
  return (step === 1 ? t.text in CLOSE : t.text in OPEN) ? 'group' : null;
}

/**
 * The member and call chain read from `from` in direction `step`, next to a
 * unit `after` (null: it starts at `from`), as the first and last index it
 * covers; null when there is none.
 */
function chainSpan(
  solid: Token[],
  from: number,
  step: 1 | -1,
  after: ChainUnit | null,
): [number, number] | null {
  let k = from;
  let prev = after;
  let lo = Infinity;
  let hi = -Infinity;
  for (;;) {
    const t = solid[k];
    if (t == null) break;
    const unit = chainUnit(solid, k, step);
    if (unit == null) break;
    if (prev == null) {
      if (unit === 'dot' || unit === 'q') break;
    } else if (
      !(step === 1 ? CHAIN_NEXT[prev] : CHAIN_NEXT[unit]).includes(
        step === 1 ? unit : prev,
      )
    ) {
      break;
    }
    // A `?` not followed by `.` is a conditional, not `?.`.
    if (unit === 'q' && solid[k + 1]?.text !== '.') break;
    const next = unit === 'group' ? skipGroup(solid, k, step) : k + step;
    if (next < 0) break;
    lo = Math.min(lo, k, next - step);
    hi = Math.max(hi, k, next - step);
    prev = unit;
    k = next;
  }
  return lo <= hi ? [lo, hi] : null;
}

/**
 * The operand next to an operator, read from `from` in direction `step` as
 * one member and call chain (`s.value.trim()`, `(t.value)`, `a?.b[0]`).
 * Whether it reads a `.value` member anywhere, parentheses included; the
 * type name `typeof s.value` yields is not one.
 */
function operandReadsValue(
  solid: Token[],
  from: number,
  step: 1 | -1,
): boolean {
  const span = chainSpan(solid, from, step, null);
  if (span == null) return false;
  const [lo, hi] = span;
  if (step === -1 && solid[lo - 1]?.text === 'typeof') return false;
  for (let j = Math.max(lo, 1); j <= hi; j++) {
    if (solid[j].text === 'value' && solid[j - 1].text === '.') return true;
  }
  return false;
}

/**
 * Whether the string literal `solid[at]` (code without comments and spaces)
 * is compared with `==` / `===` / `!=` / `!==` to an operand that reads a
 * `.value`, a string node's text: `s.value === 'x'`,
 * `s.value.toLowerCase() === 'x'`, `'x' === s.value.trim()`,
 * `'x'.toLowerCase() === s.value`. A comparison with a name
 * (`n.name === 'Foo'`) is left to `isCodeName`.
 */
function comparesValue(solid: Token[], at: number): boolean {
  const opAt = (from: number): number => {
    for (const n of [3, 2]) {
      const ops = solid.slice(from, from + n);
      if (from >= 0 && ops.length === n && equalityOf(ops) != null) return n;
    }
    return 0;
  };
  for (const n of [3, 2]) {
    if (opAt(at - n) === n && operandReadsValue(solid, at - n - 1, -1)) {
      return true;
    }
  }
  // Past the literal's own calls: `'x'.toLowerCase() === s.value`.
  const end = chainSpan(solid, at + 1, 1, 'literal')?.[1] ?? at;
  const n = opAt(end + 1);
  return n > 0 && operandReadsValue(solid, end + 1 + n, 1);
}

/**
 * Whether a string literal after these tokens is a search term: the first
 * argument of a string-search call (`s.includes(`, or optional
 * `s.includes?.(`), or a `prefix:` option value.
 */
function isSearchArgument(before: Token[]): boolean {
  const n = before.length;
  const b = before[n - 1];
  if (b?.kind !== 'punct') return false;
  if (b.text === ':') {
    return before[n - 2]?.kind === 'word' && before[n - 2].text === 'prefix';
  }
  if (b.text !== '(') return false;
  const optional = before[n - 2]?.text === '.' && before[n - 3]?.text === '?';
  const callee = before[optional ? n - 4 : n - 2];
  return callee?.kind === 'word' && SEARCH_CALLS.has(callee.text);
}

const hashed = (t: Token): string =>
  `(${t.kind === 'regexp' ? 'regexp' : 'string'} ${shortHash(t.text)})`;

/**
 * The code fit to leave the host: every comment and regular expression
 * literal, every string or template literal that is not a plain code name or
 * that is a search term are replaced by a short hash, and any number of
 * nine or more digits by its length. Eval code quotes what it searches for (a
 * URL, a message, an id), and that is snapshot content.
 */
export function scrubEvalCode(code: string): string {
  let out = '';
  const before: Token[] = [];
  const tokens = tokenize(code);
  const solid = tokens.filter(t => t.kind !== 'comment' && t.kind !== 'space');
  tokens.forEach(t => {
    if (t.kind === 'comment') {
      out += `/* (comment ${shortHash(t.text)}) */`;
    } else if (t.kind === 'regexp') {
      out += hashed(t);
    } else if (t.kind === 'string') {
      const keep =
        isCodeName(t.text.slice(1, -1)) &&
        !isSearchArgument(before) &&
        !comparesValue(solid, before.length);
      out += keep ? t.text : hashed(t);
    } else if (t.kind === 'number' && /\d{9,}/.test(t.text.replace(/_/g, ''))) {
      // No hash: one over a 9 to 12 digit id is reversed by trying every
      // value, and `code_hash` already reads every number as 0.
      out += `(number ${t.text.length} chars)`;
    } else {
      out += t.text;
    }
    if (t.kind !== 'comment' && t.kind !== 'space') before.push(t);
  });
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
