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
 * The numeric claims of a draft write-up, checked against one or two
 * snapshots: the heap grew or shrank (and by how much), a class's bytes or
 * object count (or its change), and the detached-DOM total. A report whose
 * own numbers say the heap shrank and whose prose calls it "a growing leak"
 * is the failure this catches.
 *
 * Only structured forms are read (a subject and a number in one sentence or
 * table row); anything else is listed as not checked, never guessed at.
 */

import type {IHeapSnapshot} from '@memlab/core';
import memlabCore from '@memlab/core';
import {ScanTimeoutError, tickAnalysis} from '../analysis-budget.js';
import {normalizeClassName} from '../snapshot-index.js';
import {
  boundedDominatorRetainedSize,
  clampLabel,
  formatBytes,
  formatNumber,
} from '../utils.js';
import {type DetachedTotals, detachedTotals} from './detached-totals.js';
import {buildHistogram, splitClassKey} from './sequence-analysis.js';
const {NumericSet} = memlabCore;

export type NumericClaimKind =
  | 'heap-change'
  | 'heap-total'
  | 'class-bytes'
  | 'class-count'
  | 'class-change'
  | 'detached-bytes'
  | 'detached-count'
  | 'detached-change';

export type Direction = 'up' | 'down' | 'flat' | 'not-up';
export type Bound = 'about' | 'at-least' | 'at-most';

export interface NumericClaim {
  line: number;
  kind: NumericClaimKind;
  /** `heap`, `detached DOM`, or the class name as written. */
  subject: string;
  direction?: Direction;
  /** A size in bytes: a total, or the magnitude of a change. */
  bytes?: number;
  /** An object count: a total, or the magnitude of a change. */
  count?: number;
  /** "from A to B" on the heap, in bytes. */
  from?: number;
  to?: number;
  /** Half the last written digit: "5.29 MB" is ±0.005 MB. */
  precision: number;
  bound: Bound;
  /** class-bytes: the size the sentence means. */
  measure?: 'self' | 'retained' | 'either';
  /** The figure as written ("+12 MB", "12,345 objects", "grows"). */
  says: string;
  text: string;
}

const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
// memlab prints KB / MB / GB in powers of 1024; the tolerance covers a
// reader who meant powers of 1000.
const UNIT_BYTES: Record<string, number> = {
  b: 1,
  byte: 1,
  bytes: 1,
  kb: 1024,
  kib: 1024,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
};
// A minus sign touches its number; "`Foo` - 12 MB" is a separator.
const BYTES_RE = new RegExp(
  String.raw`(?<![\w.@#$/])(?:([+±])\s?|([\-−]))?(${NUM})\s?(bytes?|[KMG]i?B|B)\b`,
  'gi',
);
const COUNT_NOUN = String.raw`instances?|objects?|nodes?|copies|elements?|subtrees?|trees?|divs?|allocations?`;
const COUNT_AFTER_RE = new RegExp(
  String.raw`(?<![\w.@#$/])([+\-−±])?(${NUM})\s?([kKM])?\s+(?:(?:\x60[^\x60]+\x60|(?![\d,.]+[kKM]?\s)[\w<>/-]+)\s+){0,3}?(?:${COUNT_NOUN})\b`,
  'g',
);
const COUNT_TIMES_RE = new RegExp(
  String.raw`(?:(?<![\w])[×x]\s?|\bcount(?:\s+of|\s*[=:])?\s*)([+\-−±])?(${NUM})\s?([kKM])?\b(?!\s?(?:[KMG]i?B|B|bytes?)\b)`,
  'gi',
);
const COUNT_SUFFIX: Record<string, number> = {k: 1e3, K: 1e3, M: 1e6};
// A number that ranks or labels, not a size: "top 30", "rung 4", "R1".
// The "s" of "it's" is not a label.
const NOT_A_FIGURE =
  /(?:\btop|\bfirst|\blast|\brank|\brow|\bline|\bstep|\bcycle|\brung|\bround|\bsnapshot|\bevery|\bper|\beach|#|\bR|(?<!['’])\bs)\s*$/i;

// "2 KB per cycle" is a rate, not a size or a change between two snapshots.
const RATE_AFTER =
  /^\s*(?:\/|per\b|each\b|every\b|a\b)\s*(?:cycle|iteration|interaction|rung|step|round|click|navigation|open|run|second|minute|s\b)/i;
const FLAT_RE =
  /\b(?:flat|stable|unchanged|steady|plateau(?:s|ed)?|did(?:n['’]?t| not) change|does(?:n['’]?t| not) change)\b/gi;
const UP_RE =
  /\b(?:grew|grows|grow|growing|grown|growth|increas(?:e|es|ed|ing)|rose|rises|rising|went up|balloon(?:s|ed|ing)?|climb(?:s|ed|ing)?)\b/gi;
const DOWN_RE =
  /\b(?:shr[aiu]nk(?:s|ing)?|shrink|decreas(?:e|es|ed|ing)|dropped|drops|fell|falls|went down)\b/gi;
// "hasn't grown": the heap did not grow, which a shrink also satisfies.
const NOT_UP_RE =
  /(?:\b(?:has|have|had|is|are|was|were|did|does|do)(?:n['’]?t| not)|\bnever|\bno longer)\s+(?:(?:really|yet|significantly|much|been)\s+)?(?:grown|grow|grew|grows|growing|increased|increase|increasing|risen|rise|rising)\b|\bno (?:net )?growth\b|\bnot (?:grow|growing|increasing)\b/gi;
// Any other negated direction ("did not shrink", "not a growing leak") says
// too little to check, so it is read as no direction at all.
const NEGATION_BEFORE = String.raw`(?:\b(?:not|never|no|nor|without)|n['’]t)\s+(?:[\w-]+\s+){0,2}?`;
const NEGATED_RE = new RegExp(
  NEGATION_BEFORE + String.raw`(?:${UP_RE.source}|${DOWN_RE.source})`,
  'gi',
);
const NEGATED_LEAK_BEFORE = new RegExp(NEGATION_BEFORE + '$', 'i');
const HEAP_RE =
  /\b(?:(?:js|v8|total|the)\s+)?heap(?:\s+size)?\b|\bmemory (?:usage|footprint)\b|\btotal (?:self )?size\b/i;
const HEAP_PHRASES_RE = new RegExp(HEAP_RE.source, 'gi');
const HEAP_KV_RE = /\bheap[_ ]grew\s*[=:]\s*(yes|no|true|false)\b/i;
const GROWING_LEAK_RE =
  /\b(?:growing|unbounded) (?:memory |heap )?leaks?\b|\bleaks? (?:that )?(?:keeps? )?(?:grow|grows|growing)\b/i;
const DETACHED_RE = /\bdetached\b/i;
const DETACHED_RES = new RegExp(DETACHED_RE.source, 'gi');
// A hypothetical or a saving is not a measurement of this heap.
const HYPOTHETICAL_RE =
  /\b(?:would|could|might|if (?:we|you|it|they)|saves?|saving|savings)\b/i;
const RETAINED_WORDS =
  /\b(?:retain(?:s|ed|ing)?|holds?|holding|keeps? alive|dominat\w*)\b/i;
const SELF_WORDS = /\b(?:self|shallow)\b/i;
const DELTA_BEFORE =
  /(?:\bby|Δ|\bdelta|\bgrew|\bgrows|\bgrowth(?: of)?|\bincreased?|\brose|\bshr[aiu]nk|\bdecreased?|\bdropped|\bfell|\bgained?|\blost|\bnet|\bchanged? by)\s*(?:of\s*)?(?:~|≈|about\s+|around\s+|roughly\s+|nearly\s+)?$/i;
const AT_LEAST_BEFORE = /(?:\bover|\bmore than|\babove|\bat least|>=?|≥)\s*$/i;
const AT_MOST_BEFORE = /(?:\bunder|\bless than|\bbelow|\bat most|<=?|≤)\s*$/i;
// Between the heap and its size: "heap is 120 MB", "heap size: 120 MB".
const HEAP_TOTAL_GAP =
  /^\s*(?:size|total|usage)?\s*(?:is|was|of|at|=|:|totals?|reached|now|stood at)?\s*(?:~|≈|about\s+|around\s+|roughly\s+)?$/i;
const MAX_GAP = 60;

interface Span {
  start: number;
  end: number;
}
interface Figure extends Span {
  value: number;
  kind: 'bytes' | 'count';
  sign: '' | '+' | '-' | '±';
  precision: number;
  raw: string;
}
interface Subject extends Span {
  kind: 'heap' | 'class' | 'detached';
  name: string;
}

const gap = (a: Span, b: Span) =>
  a.end <= b.start ? b.start - a.end : b.end <= a.start ? a.start - b.end : 0;

function precisionOf(num: string, unit: number): number {
  const dot = num.indexOf('.');
  const decimals = dot < 0 ? 0 : num.length - dot - 1;
  return (unit * 10 ** -decimals) / 2;
}

const signOf = (s: string | undefined): Figure['sign'] =>
  s == null || s === '' ? '' : s === '±' ? '±' : s === '+' ? '+' : '-';

function figuresOf(masked: string): Figure[] {
  const out: Figure[] = [];
  const taken: Span[] = [];
  for (const m of masked.matchAll(BYTES_RE)) {
    const unit = UNIT_BYTES[m[4].toLowerCase()];
    if (unit == null) continue;
    const start = m.index ?? 0;
    if (NOT_A_FIGURE.test(masked.slice(Math.max(0, start - 12), start))) {
      continue;
    }
    if (RATE_AFTER.test(masked.slice(start + m[0].length))) continue;
    const num = m[3].replace(/,/g, '');
    const f: Figure = {
      start,
      end: start + m[0].length,
      value: Number(num) * unit,
      kind: 'bytes',
      sign: signOf(m[1] ?? m[2]),
      precision: precisionOf(num, unit),
      raw: m[0].trim(),
    };
    out.push(f);
    taken.push(f);
  }
  const counts = (re: RegExp) => {
    for (const m of masked.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (taken.some(t => gap(t, {start, end}) === 0)) continue;
      const before = masked.slice(Math.max(0, start - 12), start);
      if (re === COUNT_AFTER_RE && NOT_A_FIGURE.test(before)) continue;
      if (
        /^\s*%/.test(masked.slice(end)) ||
        RATE_AFTER.test(masked.slice(end))
      ) {
        continue;
      }
      const num = m[2].replace(/,/g, '');
      const mult = m[3] != null ? (COUNT_SUFFIX[m[3]] ?? 1) : 1;
      const f: Figure = {
        start,
        end,
        value: Math.round(Number(num) * mult),
        kind: 'count',
        sign: signOf(m[1]),
        precision: Math.max(0.5, precisionOf(num, mult)),
        raw: m[0].trim(),
      };
      out.push(f);
      taken.push(f);
    }
  };
  counts(COUNT_AFTER_RE);
  counts(COUNT_TIMES_RE);
  return out.sort((a, b) => a.start - b.start);
}

/** A backtick span that names a class, not a tool, path, number or code. */
function isClassToken(span: string): boolean {
  const s = span.trim();
  if (s.length < 2 || s.length > 120) return false;
  if (/^memlab_|^[\d.,\s%+\-−→]+$|^[/~]|[(){};=]|=>|\.\w/.test(s)) {
    return false;
  }
  return !/\b(?:heap_grew|true|false|null|undefined)\b/.test(s);
}

interface DirectionHit extends Span {
  dir: Direction;
  word: string;
}

function directionsOf(masked: string): DirectionHit[] {
  const hits: DirectionHit[] = [];
  const negated: Span[] = [];
  const add = (re: RegExp, dir: Direction | null) => {
    for (const m of masked.matchAll(re)) {
      const start = m.index ?? 0;
      const span = {start, end: start + m[0].length};
      if (hits.some(h => gap(h, span) === 0)) continue;
      if (negated.some(n => gap(n, span) === 0)) continue;
      if (dir == null) negated.push(span);
      else hits.push({...span, dir, word: m[0]});
    }
  };
  // "did not grow" is not-up in every spelling, so it is read before "flat".
  add(NOT_UP_RE, 'not-up');
  add(FLAT_RE, 'flat');
  add(NEGATED_RE, null);
  add(UP_RE, 'up');
  add(DOWN_RE, 'down');
  return hits;
}

/** Each direction word goes to its nearest subject, within reach. */
function assignDirections(
  hits: DirectionHit[],
  subjects: Subject[],
): Map<Subject, DirectionHit> {
  const reach = (s: Subject) => (s.kind === 'heap' ? 200 : 50);
  const best = new Map<Subject, DirectionHit>();
  for (const h of hits) {
    let to: Subject | null = null;
    for (const s of subjects) {
      if (gap(h, s) > reach(s)) continue;
      if (to == null || gap(h, s) < gap(h, to)) to = s;
    }
    if (to == null) continue;
    const prev = best.get(to);
    if (prev == null || gap(h, to) < gap(prev, to)) best.set(to, h);
  }
  return best;
}

/**
 * Sentences of one line: split after ". ", "! ", "? " or "; " when the next
 * sentence starts like one. "5.3 MB" has no space after its dot.
 */
function sentencesOf(line: string): string[] {
  return line
    .split(/(?<=[.!?])\s+(?=[A-Z`*_([#-])|;\s+/)
    .map(s => s.trim())
    .filter(Boolean);
}

/** Every claim one sentence makes. */
export function claimsOfSentence(
  sentence: string,
  line: number,
  isClass: (name: string) => boolean = () => false,
): NumericClaim[] {
  const text = sentence
    .replace(/\*\*|__/g, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '');
  const masked = text.replace(/`[^`\n]*`/g, m => ' '.repeat(m.length));
  const hypothetical = HYPOTHETICAL_RE.test(masked);
  const subjects: Subject[] = [];
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    if (!isClassToken(m[1])) continue;
    const start = m.index ?? 0;
    subjects.push({
      kind: 'class',
      name: m[1].trim(),
      start,
      end: start + m[0].length,
    });
  }
  // Bare class names: two-hump CamelCase ("FiberNode"), `system / X` or a
  // detached element's `Detached X` that the snapshot has. "Object" and
  // "Array" need backticks.
  for (const m of masked.matchAll(
    /(?<![\w$])(system \/ [\w$ ]+?|Detached [A-Za-z][\w$]*|[A-Z][a-z0-9$]+[A-Z][\w$]*)(?![\w$])/g,
  )) {
    let name = m[1];
    let start = m.index ?? 0;
    if (!isClass(name) && name.startsWith('Detached ')) {
      name = name.slice('Detached '.length);
      start += 'Detached '.length;
      if (!/^[A-Z][a-z0-9$]+[A-Z]/.test(name)) continue;
    }
    if (!isClass(name)) continue;
    subjects.push({kind: 'class', name, start, end: start + name.length});
  }
  const classSubjects = subjects.length > 0;
  // "detached" inside a `Detached X` class name is not the detached total.
  const detached =
    [...masked.matchAll(DETACHED_RES)].find(
      d =>
        !subjects.some(
          c => (d.index ?? 0) >= c.start && (d.index ?? 0) < c.end,
        ),
    ) ?? null;
  if (detached != null) {
    subjects.push({
      kind: 'detached',
      name: 'detached DOM',
      start: detached.index ?? 0,
      end: (detached.index ?? 0) + detached[0].length,
    });
  }
  // Read in `text`: the tool documents the backticked `heap_grew=yes`.
  const kv = HEAP_KV_RE.exec(text);
  // Next to a class, "40% of the heap" and a "Total size" column are about
  // the class, not a heap total; a later heap phrase still counts.
  const heap =
    [...masked.matchAll(HEAP_PHRASES_RE)].find(
      m =>
        !classSubjects ||
        (/heap/i.test(m[0]) &&
          !/\bof(?:\s+(?:the|a|an|this|that|its))?\s*$/i.test(
            masked.slice(0, m.index),
          )),
    ) ?? null;
  const leakPhrase = GROWING_LEAK_RE.exec(masked);
  const growingLeak =
    leakPhrase != null &&
    !NEGATED_LEAK_BEFORE.test(masked.slice(0, leakPhrase.index))
      ? leakPhrase
      : null;
  const heapAt =
    heap ??
    kv ??
    (growingLeak != null && !classSubjects && detached == null
      ? growingLeak
      : null);
  if (heapAt != null && !hypothetical) {
    subjects.push({
      kind: 'heap',
      name: 'heap',
      start: heapAt.index,
      end: heapAt.index + heapAt[0].length,
    });
  }
  if (subjects.length === 0) return [];
  const figures = figuresOf(masked);
  const dirs = assignDirections(directionsOf(masked), subjects);
  const byKey = new Map<Subject, Figure[]>();
  for (const f of figures) {
    let best: Subject | null = null;
    for (const s of subjects) {
      if (gap(s, f) > MAX_GAP) continue;
      if (f.kind === 'count' && s.kind === 'heap') continue;
      if (best == null || gap(s, f) < gap(best, f)) best = s;
    }
    if (best == null) continue;
    byKey.set(best, [...(byKey.get(best) ?? []), f]);
  }
  const out: NumericClaim[] = [];
  const base = {line, text: clampLabel(text, 160)};
  const boundOf = (f: Figure): Bound => {
    const pre = masked.slice(Math.max(0, f.start - 14), f.start);
    return AT_LEAST_BEFORE.test(pre)
      ? 'at-least'
      : AT_MOST_BEFORE.test(pre)
        ? 'at-most'
        : 'about';
  };
  const isDelta = (f: Figure) =>
    f.sign === '+' ||
    f.sign === '-' ||
    DELTA_BEFORE.test(masked.slice(Math.max(0, f.start - 25), f.start));
  const signDir = (f: Figure): Direction | undefined =>
    f.sign === '+' ? 'up' : f.sign === '-' ? 'down' : undefined;
  for (const s of subjects) {
    const figs = byKey.get(s) ?? [];
    const fromLeak = s.kind === 'heap' && heap == null && kv == null;
    const dir: Direction | undefined =
      s.kind === 'heap' && kv != null
        ? /yes|true/i.test(kv[1])
          ? 'up'
          : 'not-up'
        : fromLeak
          ? 'up'
          : dirs.get(s)?.dir;
    const dirSays =
      kv != null && s.kind === 'heap'
        ? kv[0]
        : fromLeak && growingLeak != null
          ? growingLeak[0]
          : (dirs.get(s)?.word ?? (dir != null ? dirWord(dir) : ''));
    let changed = false;
    if (s.kind === 'heap') {
      const range = new RegExp(
        String.raw`\bfrom\s+(?:~|about\s+)?(${NUM})\s?([KMG]i?B|B|bytes?)\s+to\s+(?:~|about\s+)?(${NUM})\s?([KMG]i?B|B|bytes?)\b`,
        'i',
      ).exec(masked);
      if (range != null) {
        const ua = UNIT_BYTES[range[2].toLowerCase()] ?? 1;
        const ub = UNIT_BYTES[range[4].toLowerCase()] ?? 1;
        const a = Number(range[1].replace(/,/g, '')) * ua;
        const b = Number(range[3].replace(/,/g, '')) * ub;
        out.push({
          ...base,
          kind: 'heap-change',
          subject: 'heap',
          direction: dir ?? (b > a ? 'up' : b < a ? 'down' : 'flat'),
          from: a,
          to: b,
          precision: Math.max(
            precisionOf(range[1].replace(/,/g, ''), ua),
            precisionOf(range[3].replace(/,/g, ''), ub),
          ),
          bound: 'about',
          says: range[0],
        });
        changed = true;
      }
      for (const f of changed ? [] : figs) {
        if (isDelta(f)) {
          const d = signDir(f) ?? dir;
          if (d == null) continue;
          out.push({
            ...base,
            kind: 'heap-change',
            subject: 'heap',
            direction: d,
            bytes: f.value,
            precision: f.precision,
            bound: boundOf(f),
            says: f.raw,
          });
          changed = true;
        } else if (
          HEAP_TOTAL_GAP.test(masked.slice(s.end, f.start)) &&
          f.start > s.end
        ) {
          out.push({
            ...base,
            kind: 'heap-total',
            subject: 'heap',
            bytes: f.value,
            precision: f.precision,
            bound: boundOf(f),
            says: f.raw,
          });
        }
      }
      if (!changed && dir != null && !/^growth$/i.test(dirSays)) {
        out.push({
          ...base,
          kind: 'heap-change',
          subject: 'heap',
          direction: dir,
          precision: 0,
          bound: 'about',
          says: dirSays,
        });
      }
      continue;
    }
    if (hypothetical) continue;
    const pre = s.kind === 'class' ? 'class' : 'detached';
    for (const f of figs) {
      if (isDelta(f)) {
        out.push({
          ...base,
          kind: `${pre}-change`,
          subject: s.name,
          direction: signDir(f) ?? dir,
          ...(f.kind === 'bytes' ? {bytes: f.value} : {count: f.value}),
          precision: f.precision,
          bound: boundOf(f),
          says: f.raw,
        });
        changed = true;
        continue;
      }
      const retainedSaid = RETAINED_WORDS.test(masked);
      const selfSaid = SELF_WORDS.test(masked);
      const measure =
        retainedSaid && !selfSaid
          ? 'retained'
          : selfSaid && !retainedSaid
            ? 'self'
            : 'either';
      out.push({
        ...base,
        kind:
          f.kind === 'bytes'
            ? (`${pre}-bytes` as NumericClaimKind)
            : (`${pre}-count` as NumericClaimKind),
        subject: s.name,
        ...(f.kind === 'bytes' ? {bytes: f.value} : {count: f.value}),
        ...(s.kind === 'class' && f.kind === 'bytes' ? {measure} : {}),
        precision: f.precision,
        bound: boundOf(f),
        says: f.raw,
      });
    }
    if (!changed && dir != null && !/^growth$/i.test(dirSays)) {
      out.push({
        ...base,
        kind: `${pre}-change`,
        subject: s.name,
        direction: dir,
        precision: 0,
        bound: 'about',
        says: dirSays,
      });
    }
  }
  return out;
}

const dirWord = (d: Direction) =>
  d === 'up'
    ? 'grows'
    : d === 'down'
      ? 'shrinks'
      : d === 'flat'
        ? 'flat'
        : 'did not grow';

const cellsOf = (row: string) =>
  row
    .replace(/^\s*\||\|\s*$/g, '')
    .split(/(?<!\\)\|/)
    .map(c => c.trim());

/**
 * A table row as one sentence per numeric cell, "<subject> <header> <cell>",
 * so a `| Class | Count | Self |` table reads like prose. A row with no class,
 * heap or detached subject is skipped.
 */
function tableRowSentences(
  header: string[],
  cells: string[],
  isClass: (name: string) => boolean,
): string[] {
  const subjectAt = cells.findIndex(
    c =>
      /`[^`]+`/.test(c) || isClass(c) || HEAP_RE.test(c) || DETACHED_RE.test(c),
  );
  if (subjectAt < 0) return [];
  const subject = isClass(cells[subjectAt])
    ? `\`${cells[subjectAt]}\``
    : cells[subjectAt];
  const out: string[] = [];
  cells.forEach((cell, i) => {
    if (i === subjectAt || !/\d/.test(cell)) return;
    const h = (header[i] ?? '').replace(/\*\*/g, '');
    const plain = /^\s*[+\-−]?[\d,.]+\s*[kKM]?\s*$/.test(cell);
    const unit = /\b(bytes?|[KMG]i?B)\b/i.exec(h)?.[1];
    const counted = /count|instances|objects|^#$|^n$/i.test(h);
    // A plain cell takes its header's unit; with none, a delta is skipped.
    const unitOfPlain = unit ?? (counted ? 'objects' : null);
    if (/Δ|delta|change|growth|diff|grew/i.test(h)) {
      if (!plain) out.push(`${subject} ${h} changed by ${cell}`);
      else if (unitOfPlain != null) {
        out.push(`${subject} ${h} changed by ${cell} ${unitOfPlain}`);
      }
    } else if (counted && unit == null) {
      if (plain) out.push(`${subject} ${h}: ${cell} objects`);
    } else {
      out.push(
        `${subject} ${h}: ${cell}${plain && unit != null ? ` ${unit}` : ''}`,
      );
    }
  });
  return out;
}

/**
 * Every numeric claim in a markdown draft. Fenced code is skipped; a table
 * row is read cell by cell under its header.
 */
export function extractNumericClaims(
  markdown: string,
  isClass: (name: string) => boolean = () => false,
): NumericClaim[] {
  const out: NumericClaim[] = [];
  let inFence = false;
  let header: string[] | null = null;
  const lines = markdown.split('\n');
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (line.startsWith('```')) {
      inFence = !inFence;
      return;
    }
    if (inFence || line === '') {
      header = null;
      return;
    }
    if (line.startsWith('|')) {
      if (/^\|[\s:|-]+\|?$/.test(line)) {
        header = cellsOf(lines[i - 1] ?? '');
        return;
      }
      const next = (lines[i + 1] ?? '').trim();
      if (/^\|[\s:|-]+\|?$/.test(next)) return;
      if (header == null) return;
      for (const s of tableRowSentences(header, cellsOf(line), isClass)) {
        out.push(...claimsOfSentence(s, i + 1, isClass));
      }
      return;
    }
    header = null;
    for (const s of sentencesOf(line)) {
      out.push(...claimsOfSentence(s, i + 1, isClass));
    }
  });
  return out;
}

// ---------------------------------------------------------------------------
// Measuring and judging
// ---------------------------------------------------------------------------

export interface ClassFacts {
  count: number;
  self: number;
}

/** What one snapshot says, for the claims at hand. */
export interface SnapshotFacts {
  label: string;
  /** Sum of every node's self size. */
  total: number;
  /** By class name, summed over node types. */
  classes: Map<string, ClassFacts>;
  /** Dominator-deduped retained size, for the classes a claim needs. */
  retained: Map<string, number>;
  /** Null when no claim needs it, or `detachedSkipped` says why. */
  detached: DetachedTotals | null;
  detachedSkipped?: string;
  /** Set when the retained-size scan ran past its budget. */
  retainedSkipped?: string;
}

// Lowercased class name -> the snapshot's name, built once per class map.
const lowerIndexes = new WeakMap<
  ReadonlyMap<string, unknown>,
  Map<string, string>
>();

/** The snapshot's name for a class as a report wrote it, or null. */
export function resolveClass(
  name: string,
  classes: ReadonlyMap<string, unknown>,
): string | null {
  const n = name.trim();
  if (classes.has(n)) return n;
  const norm = normalizeClassName(n);
  if (classes.has(norm)) return norm;
  if (classes.has(`system / ${n}`)) return `system / ${n}`;
  let index = lowerIndexes.get(classes);
  if (index == null) {
    index = new Map();
    for (const k of classes.keys()) {
      const lower = k.toLowerCase();
      if (!index.has(lower)) index.set(lower, k);
    }
    lowerIndexes.set(classes, index);
  }
  return index.get(n.toLowerCase()) ?? null;
}

export function classesOf(s: IHeapSnapshot): {
  classes: Map<string, ClassFacts>;
  total: number;
} {
  const {hist, totalSize} = buildHistogram(s);
  const classes = new Map<string, ClassFacts>();
  for (const [key, v] of hist) {
    const {name} = splitClassKey(key);
    const c = classes.get(name);
    if (c == null) classes.set(name, {count: v.count, self: v.selfSize});
    else {
      c.count += v.count;
      c.self += v.selfSize;
    }
  }
  return {classes, total: totalSize};
}

/** Measure one snapshot for `claims` (`classes` from {@link classesOf}). */
export function measureSnapshot(
  s: IHeapSnapshot,
  label: string,
  base: {classes: Map<string, ClassFacts>; total: number},
  claims: readonly NumericClaim[],
  opts: {retained: boolean},
): SnapshotFacts {
  const facts: SnapshotFacts = {
    label,
    total: base.total,
    classes: base.classes,
    retained: new Map(),
    detached: null,
  };
  if (opts.retained) {
    const wanted = new Set<string>();
    for (const c of claims) {
      if (c.kind !== 'class-bytes' || c.measure === 'self') continue;
      const k = resolveClass(c.subject, base.classes);
      if (k != null) wanted.add(k);
    }
    if (wanted.size > 0) {
      try {
        const ids = new Map<string, number[]>();
        s.nodes.forEach(n => {
          tickAnalysis();
          const k = normalizeClassName(n.name);
          if (!wanted.has(k) || n.id <= 3) return;
          const list = ids.get(k);
          if (list == null) ids.set(k, [n.id]);
          else list.push(n.id);
        });
        for (const [k, list] of ids) {
          facts.retained.set(
            k,
            boundedDominatorRetainedSize(new NumericSet(list), s).retained,
          );
        }
      } catch (e) {
        if (!(e instanceof ScanTimeoutError)) throw e;
        facts.retainedSkipped =
          'the retained-size scan ran past its budget (raise `timeout_ms`)';
      }
    }
  }
  if (claims.some(c => c.kind.startsWith('detached-'))) {
    try {
      facts.detached = detachedTotals(s);
    } catch (e) {
      if (!(e instanceof ScanTimeoutError)) throw e;
      facts.detachedSkipped =
        'the detached-DOM scan ran past its budget (raise `timeout_ms`)';
    }
  }
  return facts;
}

export type ClaimVerdict = 'confirmed' | 'refuted' | 'unverifiable';

export interface CheckedClaim {
  claim: NumericClaim;
  verdict: ClaimVerdict;
  /** The measured number(s), as printed. */
  measured: string;
  why: string;
}

function near(
  claimed: number,
  measured: number,
  bound: Bound,
  precision: number,
  kind: 'bytes' | 'count',
): boolean {
  const rel = kind === 'bytes' ? 0.15 : 0.1;
  const slack = Math.max(rel * Math.max(claimed, measured), precision);
  if (bound === 'at-least') return measured >= claimed - slack;
  if (bound === 'at-most') return measured <= claimed + slack;
  return Math.abs(claimed - measured) <= slack;
}

const signed = (b: number) => `${b < 0 ? '−' : '+'}${formatBytes(Math.abs(b))}`;
const signedCount = (n: number) =>
  `${n < 0 ? '−' : '+'}${formatNumber(Math.abs(n))}`;

/** The direction a measured change reads as, with a noise floor. */
function readDirection(delta: number, floor: number): Direction {
  return delta > floor ? 'up' : delta < -floor ? 'down' : 'flat';
}

function directionHolds(claimed: Direction, measured: Direction): boolean {
  if (claimed === 'not-up') return measured !== 'up';
  return claimed === measured;
}

const pastWord = (d: Direction) =>
  d === 'up'
    ? 'grew'
    : d === 'down'
      ? 'shrank'
      : d === 'flat'
        ? 'stayed flat'
        : 'did not grow';

const TWO_SNAPSHOTS = 'a change needs two snapshots: pass `before` and `after`';

/** Judge one claim against the measured snapshot(s). */
export function checkNumericClaim(
  c: NumericClaim,
  after: SnapshotFacts,
  before: SnapshotFacts | null,
): CheckedClaim {
  const res = (
    verdict: ClaimVerdict,
    measured: string,
    why = '',
  ): CheckedClaim => ({claim: c, verdict, measured, why});
  const sizeOk = (claimed: number, measured: number, kind: 'bytes' | 'count') =>
    near(claimed, measured, c.bound, c.precision, kind);
  switch (c.kind) {
    case 'heap-change': {
      if (before == null) return res('unverifiable', '—', TWO_SNAPSHOTS);
      const d = after.total - before.total;
      const measured = `${signed(d)} (${formatBytes(before.total)} → ${formatBytes(after.total)})`;
      const dir = readDirection(d, Math.max(0.01 * before.total, 256 * 1024));
      const problems: string[] = [];
      if (c.direction != null && !directionHolds(c.direction, dir)) {
        problems.push(
          `says the heap ${pastWord(c.direction)}, but it ${pastWord(dir)}`,
        );
      }
      if (c.bytes != null && !sizeOk(c.bytes, Math.abs(d), 'bytes')) {
        problems.push(`the change is ${signed(d)}, not ${c.says}`);
      }
      if (c.from != null && !sizeOk(c.from, before.total, 'bytes')) {
        problems.push(`\`before\` is ${formatBytes(before.total)}`);
      }
      if (c.to != null && !sizeOk(c.to, after.total, 'bytes')) {
        problems.push(`\`after\` is ${formatBytes(after.total)}`);
      }
      return problems.length > 0
        ? res('refuted', measured, problems.join('; '))
        : res('confirmed', measured);
    }
    case 'heap-total': {
      const sides = before != null ? [after, before] : [after];
      const hit = sides.find(f => sizeOk(c.bytes ?? 0, f.total, 'bytes'));
      const measured = sides
        .map(
          f =>
            `${formatBytes(f.total)}${before != null ? ` (${f.label})` : ''}`,
        )
        .join(', ');
      return hit != null
        ? res(
            'confirmed',
            measured,
            before != null ? `matches ${hit.label}` : '',
          )
        : res('refuted', measured, 'total self size of the snapshot');
    }
    case 'class-bytes':
    case 'class-count': {
      const sides = before != null ? [after, before] : [after];
      const k = resolveClass(c.subject, after.classes);
      if (k == null) {
        return res(
          'unverifiable',
          '—',
          `no class named \`${c.subject}\` in ${after.label} (a property path or collection key is checked with a ladder: \`run_dir\` or \`paths\`)`,
        );
      }
      const readings = sides.map(f => {
        const cf = f.classes.get(k) ?? {count: 0, self: 0};
        return {f, cf, retained: f.retained.get(k)};
      });
      if (c.kind === 'class-count') {
        const hit = readings.find(r =>
          sizeOk(c.count ?? 0, r.cf.count, 'count'),
        );
        const measured = readings
          .map(
            r =>
              `${formatNumber(r.cf.count)}${before != null ? ` (${r.f.label})` : ''}`,
          )
          .join(', ');
        return hit != null
          ? res('confirmed', measured, k !== c.subject ? `as \`${k}\`` : '')
          : res(
              'refuted',
              measured,
              `does not match the object count of \`${k}\``,
            );
      }
      const ok = (r: (typeof readings)[number]) =>
        (c.measure !== 'retained' &&
          sizeOk(c.bytes ?? 0, r.cf.self, 'bytes')) ||
        (c.measure !== 'self' &&
          r.retained != null &&
          sizeOk(c.bytes ?? 0, r.retained, 'bytes'));
      const hit = readings.find(ok);
      const measured = readings
        .map(r => {
          const parts = [
            ...(c.measure !== 'retained'
              ? [`self ${formatBytes(r.cf.self)}`]
              : []),
            ...(c.measure !== 'self' && r.retained != null
              ? [`retained ${formatBytes(r.retained)}`]
              : []),
          ];
          return `${parts.join(', ')}${before != null ? ` (${r.f.label})` : ''}`;
        })
        .join('; ');
      if (hit != null) return res('confirmed', measured);
      // Either snapshot can match, so one whose retained scan was cut short
      // leaves the claim open.
      const unmeasured =
        c.measure !== 'self'
          ? readings.find(
              r => r.retained == null && r.f.retainedSkipped != null,
            )
          : undefined;
      if (unmeasured?.f.retainedSkipped != null) {
        return res('unverifiable', measured, unmeasured.f.retainedSkipped);
      }
      if (c.measure === 'retained' && readings.every(r => r.retained == null)) {
        return res('unverifiable', measured, 'retained size not measured');
      }
      return res(
        'refuted',
        measured,
        c.measure === 'either'
          ? `matches neither the self size nor the deduped retained size of \`${k}\``
          : `does not match the ${c.measure} size of \`${k}\``,
      );
    }
    case 'class-change': {
      if (before == null) return res('unverifiable', '—', TWO_SNAPSHOTS);
      const k =
        resolveClass(c.subject, after.classes) ??
        resolveClass(c.subject, before.classes);
      if (k == null) {
        return res(
          'unverifiable',
          '—',
          `no class named \`${c.subject}\` in either snapshot`,
        );
      }
      const a = after.classes.get(k) ?? {count: 0, self: 0};
      const b = before.classes.get(k) ?? {count: 0, self: 0};
      const db = a.self - b.self;
      const dn = a.count - b.count;
      const measured = `${signed(db)}, ${signedCount(dn)} objects (${formatBytes(b.self)} → ${formatBytes(a.self)} self)`;
      const byteDir = readDirection(db, Math.max(0.02 * b.self, 16 * 1024));
      const countDir = readDirection(dn, Math.max(0.01 * b.count, 1));
      const problems: string[] = [];
      if (c.direction != null) {
        const dir =
          c.bytes != null
            ? byteDir
            : c.count != null
              ? countDir
              : c.direction === 'up' && countDir === 'up'
                ? 'up'
                : byteDir;
        if (!directionHolds(c.direction, dir)) {
          problems.push(
            `says \`${k}\` ${pastWord(c.direction)}, but it ${pastWord(dir)}`,
          );
        }
      }
      if (c.bytes != null && !sizeOk(c.bytes, Math.abs(db), 'bytes')) {
        problems.push(`its self size changed by ${signed(db)}, not ${c.says}`);
      }
      if (c.count != null && !sizeOk(c.count, Math.abs(dn), 'count')) {
        problems.push(`its count changed by ${signedCount(dn)}, not ${c.says}`);
      }
      return problems.length > 0
        ? res('refuted', measured, problems.join('; '))
        : res('confirmed', measured);
    }
    case 'detached-bytes':
    case 'detached-count': {
      const d = after.detached;
      if (d == null) {
        return res(
          'unverifiable',
          '—',
          after.detachedSkipped ?? 'detached DOM not measured',
        );
      }
      if (c.kind === 'detached-count') {
        const n = c.count ?? 0;
        const measured = `${formatNumber(d.detached)} detached, ${formatNumber(d.pinned)} with a retainer path, ${formatNumber(d.productionCount)} production`;
        return [d.detached, d.pinned, d.productionCount].some(m =>
          sizeOk(n, m, 'count'),
        )
          ? res('confirmed', measured)
          : res('refuted', measured, 'detached DOM node count');
      }
      const b = c.bytes ?? 0;
      const bound = d.exact ? '' : ' (upper bound)';
      const measured = `${formatBytes(d.production)} reclaimable (production, dominator-deduped)${bound}; ${formatBytes(d.dedupedPinned)} with dev-only and browser-context nodes`;
      if (
        sizeOk(b, d.production, 'bytes') ||
        sizeOk(b, d.dedupedPinned, 'bytes')
      ) {
        return res('confirmed', measured);
      }
      if (
        sizeOk(b, d.naiveSum, 'bytes') &&
        d.naiveSum > d.dedupedPinned * 1.15
      ) {
        return res(
          'refuted',
          measured,
          `${c.says} is the per-node sum (${formatBytes(d.naiveSum)}), which counts nested detached subtrees once per ancestor: quote the deduped figure`,
        );
      }
      return res('refuted', measured, 'the detached-DOM total');
    }
    case 'detached-change': {
      if (before == null) return res('unverifiable', '—', TWO_SNAPSHOTS);
      const a = after.detached;
      const p = before.detached;
      if (a == null || p == null) {
        return res(
          'unverifiable',
          '—',
          after.detachedSkipped ??
            before.detachedSkipped ??
            'detached DOM not measured',
        );
      }
      const db = a.production - p.production;
      const dn = a.pinned - p.pinned;
      const measured = `${signed(db)} reclaimable, ${signedCount(dn)} pinned nodes (${formatNumber(p.pinned)} → ${formatNumber(a.pinned)})`;
      const dir =
        c.bytes != null
          ? readDirection(db, 16 * 1024)
          : readDirection(dn, Math.max(0.01 * p.pinned, 1));
      const problems: string[] = [];
      if (c.direction != null && !directionHolds(c.direction, dir)) {
        problems.push(
          `says detached DOM ${pastWord(c.direction)}, but it ${pastWord(dir)}`,
        );
      }
      if (c.bytes != null && !sizeOk(c.bytes, Math.abs(db), 'bytes')) {
        problems.push(`the deduped total changed by ${signed(db)}`);
      }
      if (c.count != null && !sizeOk(c.count, Math.abs(dn), 'count')) {
        problems.push(`the pinned count changed by ${signedCount(dn)}`);
      }
      return problems.length > 0
        ? res('refuted', measured, problems.join('; '))
        : res('confirmed', measured);
    }
  }
}

const KIND_LABEL: Record<NumericClaimKind, string> = {
  'heap-change': 'heap change',
  'heap-total': 'heap total',
  'class-bytes': 'class size',
  'class-count': 'class count',
  'class-change': 'class change',
  'detached-bytes': 'detached total',
  'detached-count': 'detached count',
  'detached-change': 'detached change',
};

const VERDICT_CELL: Record<ClaimVerdict, string> = {
  confirmed: 'confirmed',
  refuted: '**REFUTED**',
  unverifiable: 'unverifiable',
};

/** What the claim check does not read: printed with every result. */
export const NOT_CHECKED_NOTE =
  '_Not checked: retainer paths and root causes, leak / not-leak classifications (pass a ladder, `run_dir` or `paths`, for those), one object\'s retained size (`@id`), collection and property sizes, string duplication, savings and what-if figures ("would free"), percentages, per-cycle rates, and any number more than a few words from its subject. Read: the heap grew / shrank / stayed flat (with a size or "from A to B"), `heap_grew=yes|no`, "the heap is N MB", a class in backticks (or a CamelCase class name) with a size, an object count or a change of either, and the detached-DOM size or node count._';

const MAX_ROWS = 60;

/** The claim-check section of the report-lint reply. */
export function renderClaimCheck(
  rows: readonly CheckedClaim[],
  sides: {after: string; before: string | null},
): string[] {
  const esc = (t: string) => t.replace(/\|/g, '\\|');
  const refuted = rows.filter(r => r.verdict === 'refuted');
  const unverifiable = rows.filter(r => r.verdict === 'unverifiable');
  const confirmed = rows.length - refuted.length - unverifiable.length;
  const against =
    sides.before != null
      ? `\`${sides.before}\` → \`${sides.after}\``
      : `\`${sides.after}\` (one snapshot: a change cannot be checked)`;
  if (rows.length === 0) {
    return [
      '## Claim check: NO NUMERIC CLAIM FOUND',
      '',
      `Against ${against}. No sentence or table row pairs a subject (the heap, a class in backticks, detached DOM) with a size, a count or a direction, so nothing was checked.`,
      '',
      NOT_CHECKED_NOTE,
    ];
  }
  const shown = rows.slice(0, MAX_ROWS);
  const lines = [
    `## Claim check: ${formatNumber(rows.length)} numeric claim(s): ${formatNumber(confirmed)} confirmed, ${formatNumber(refuted.length)} refuted, ${formatNumber(unverifiable.length)} unverifiable`,
    '',
    `Against ${against}. Sizes match within 15% (counts 10%) or the precision written; a change smaller than 1% of the heap (at least 256 KB) reads as flat.`,
    '',
    '| Line | Claim | Report says | Measured | Verdict | Why |',
    '| ---: | --- | --- | --- | --- | --- |',
    ...shown.map(
      r =>
        `| ${r.claim.line} | ${KIND_LABEL[r.claim.kind]}${r.claim.subject !== 'heap' && r.claim.subject !== 'detached DOM' ? ` \`${esc(clampLabel(r.claim.subject, 40))}\`` : ''} | ${esc(clampLabel(r.claim.says, 40))} | ${esc(r.measured)} | ${VERDICT_CELL[r.verdict]} | ${esc(r.why || '—')} |`,
    ),
    ...(rows.length > shown.length
      ? [
          `_${formatNumber(rows.length - shown.length)} more claim(s) not shown._`,
        ]
      : []),
  ];
  if (refuted.length > 0) {
    lines.push(
      '',
      `**Fix before finalizing:** ${refuted
        .slice(0, 12)
        .map(r => `line ${r.claim.line} (${KIND_LABEL[r.claim.kind]})`)
        .join(
          ', ',
        )}${refuted.length > 12 ? ', …' : ''}. Change the sentence to the measured number, or drop the claim.`,
    );
  }
  lines.push('', NOT_CHECKED_NOTE);
  return lines;
}
