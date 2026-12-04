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
 * snippets share, and the code's first characters. Across sessions, the most
 * repeated eval shapes are the questions the fixed tools do not answer yet.
 */

/** Characters of the code kept in a record. */
export const CODE_HEAD_CHARS = 200;

const isIdent = (c: string | undefined): boolean =>
  c != null && /[\w$]/.test(c);

/**
 * The code with comments dropped, whitespace kept only where it separates two
 * words, and every numeric literal read as `0` (node ids and limits differ
 * between two runs of the same question). String and template literals are
 * kept as written: a class name is part of the question.
 */
export function normalizeEvalCode(code: string): string {
  let out = '';
  let i = 0;
  let pendingSpace = false;
  const emit = (text: string): void => {
    if (pendingSpace && isIdent(out[out.length - 1]) && isIdent(text[0])) {
      out += ' ';
    }
    pendingSpace = false;
    out += text;
  };
  while (i < code.length) {
    const c = code[i];
    const next = code[i + 1];
    if (c === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      pendingSpace = true;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end < 0 ? code.length : end + 2;
      pendingSpace = true;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      pendingSpace = true;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < code.length && code[j] !== c) j += code[j] === '\\' ? 2 : 1;
      emit(code.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    // A digit never continues a word here: a word is read whole below.
    if (/\d/.test(c)) {
      let j = i;
      while (j < code.length && /[\w.]/.test(code[j])) j++;
      emit('0');
      i = j;
      continue;
    }
    if (isIdent(c)) {
      let j = i;
      while (j < code.length && isIdent(code[j])) j++;
      emit(code.slice(i, j));
      i = j;
      continue;
    }
    emit(c);
    i++;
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
    code_hash: createHash('sha256')
      .update(normalizeEvalCode(code))
      .digest('hex')
      .slice(0, 12),
    code_head: code.slice(0, CODE_HEAD_CHARS),
    code_chars: code.length,
  };
}
