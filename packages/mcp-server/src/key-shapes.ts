/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {IHeapNode} from '@memlab/core';
import {stringFamilyKey} from './string-families.js';
import {enumerateMapEntries, enumerateSetElements} from './utils.js';
import {isTimeName} from './tools/field-fill.js';
import {arrayElements} from './tools/framework-buffers.js';

/**
 * Key profiles for growing collections: whether a Map, Set or array that
 * grows by a few entries per interaction is keyed by a value that is new on
 * every request (a URL with its query string, an id, a timestamp). Such a
 * memo never hits twice for the same key, so it grows without bound unless
 * it is capped or its keys are normalized.
 */

export type KeyClass = 'urls with query' | 'ids' | 'timestamps';

export interface KeyProfile {
  /** Keys sampled. */
  sampled: number;
  distinct: number;
  /** Families after masking digits (`stringFamilyKey`). */
  families: number;
  counts: Record<KeyClass, number>;
  /**
   * Why the keys look unique per request, else null: a class covering at
   * least half of them, or `numbered` for distinct keys that differ only in
   * their digits (`1_host`, `2_host`, …: a request counter in the key).
   */
  unique: KeyClass | 'numbered' | null;
  /** Keys carrying that evidence. */
  uniqueCount: number;
}

const URL_QUERY = /^[a-z][\w+.-]*:\/\/[^?#\s]*[?#]./i;
const QUERY_PAIR = /[?&][\w.-]+=/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const HEX_ID = /^[0-9a-f]{16,}$/i;
const DIGIT_RUN = /\d{6,}/;
// Epoch ms between 2001 and 2286, alone or as the whole key.
const EPOCH_MS = /^1\d{12}(\.\d+)?$/;

/** The class of one key value, or null for a plain word-like key. */
export function keyClass(value: string): KeyClass | null {
  if (URL_QUERY.test(value) || QUERY_PAIR.test(value)) {
    return 'urls with query';
  }
  if (EPOCH_MS.test(value)) return 'timestamps';
  if (UUID.test(value) || HEX_ID.test(value) || DIGIT_RUN.test(value)) {
    return 'ids';
  }
  return null;
}

/** The smallest sample a profile is drawn from. */
const MIN_KEYS = 4;

/**
 * Profile a sample of key values. Unique per request: at least 90% distinct,
 * and either one class covering at least half of them or at most one family
 * per five keys once digits are masked.
 */
export function classifyKeys(values: readonly string[]): KeyProfile | null {
  if (values.length < MIN_KEYS) return null;
  const counts: Record<KeyClass, number> = {
    'urls with query': 0,
    ids: 0,
    timestamps: 0,
  };
  for (const v of values) {
    const c = keyClass(v);
    if (c != null) counts[c]++;
  }
  const distinct = new Set(values).size;
  const families = new Set(values.map(stringFamilyKey)).size;
  let unique: KeyProfile['unique'] = null;
  let uniqueCount = 0;
  if (distinct >= 0.9 * values.length) {
    for (const c of Object.keys(counts) as KeyClass[]) {
      if (counts[c] >= values.length / 2 && counts[c] > uniqueCount) {
        uniqueCount = counts[c];
        unique = c;
      }
    }
    if (unique == null && families <= values.length / 5) {
      unique = 'numbered';
      uniqueCount = distinct;
    }
  }
  return {
    sampled: values.length,
    distinct,
    families,
    counts,
    unique,
    uniqueCount,
  };
}

/**
 * Key text kept per sampled key. It is classified and counted, never shown,
 * so it is cut only where a URL's query or a distinguishing suffix is still
 * inside it.
 */
const KEY_TEXT_MAX = 64 * 1024;

/** A key node's value as text: a string, or a number when it was captured. */
function keyText(node: IHeapNode | null): string | null {
  if (node == null) return null;
  if (node.isString) {
    try {
      return (node.toStringNode()?.stringValue ?? node.name).slice(
        0,
        KEY_TEXT_MAX,
      );
    } catch {
      return null;
    }
  }
  if (node.type === 'number') {
    for (const e of node.references) {
      if (String(e.name_or_index) === 'value') return e.toNode.name;
    }
  }
  return null;
}

function shapeKey(node: IHeapNode): string | null {
  if (node.type !== 'object') return null;
  const names: string[] = [];
  for (const e of node.references) {
    if (e.type !== 'property') continue;
    const name = String(e.name_or_index);
    if (name !== '__proto__' && name !== 'map') names.push(name);
  }
  return names.length > 0 ? names.sort().join(',') : null;
}

export interface CollectionKeys {
  /** Key texts (Map keys, Set elements, array elements), newest last. */
  values: string[];
  /** Array elements: one record shape with a clock field, as `{a, b, ts}`. */
  appendLog: string | null;
}

/** Keys sampled per collection: the newest ones (the tail of slot order). */
export const KEY_SAMPLE = 64;

/**
 * The newest keys of one collection. Map and Set slots keep insertion order,
 * so the tail is the newest; an array's tail is its newest element.
 */
export function sampleKeys(
  node: IHeapNode,
  limit = KEY_SAMPLE,
): CollectionKeys {
  let keys: Array<IHeapNode | null>;
  let elements: IHeapNode[] = [];
  if (node.name === 'Map') {
    keys = enumerateMapEntries(node)
      .slice(-limit)
      .map(e => e.key);
  } else if (node.name === 'Set') {
    keys = enumerateSetElements(node).slice(-limit);
  } else if (node.name === 'Array') {
    elements = arrayElements(node).slice(-limit);
    keys = elements;
  } else {
    keys = [];
  }
  const values: string[] = [];
  for (const k of keys) {
    const t = keyText(k);
    if (t != null) values.push(t);
  }
  let appendLog: string | null = null;
  const objects = elements.filter(e => e.type === 'object');
  if (objects.length >= MIN_KEYS && objects.length >= elements.length / 2) {
    const shapes = new Map<string, number>();
    for (const o of objects) {
      const s = shapeKey(o);
      if (s != null) shapes.set(s, (shapes.get(s) ?? 0) + 1);
    }
    const [top] = [...shapes].sort((a, b) => b[1] - a[1]);
    if (top != null && top[1] >= 0.8 * objects.length) {
      const props = top[0].split(',');
      if (props.some(isTimeName)) {
        const shown = props.slice(0, 4).join(', ');
        appendLog = `{${shown}${props.length > 4 ? ', …' : ''}}`;
      }
    }
  }
  return {values, appendLog};
}

/** The `Keys` cell for one collection row. */
export function keyCell(
  profile: KeyProfile | null,
  appendLog: string | null,
): string {
  if (appendLog != null) return `APPEND LOG ${appendLog}`;
  if (profile == null) return '—';
  if (profile.unique != null) {
    return `UNIQUE KEYS (${profile.unique}) ${profile.uniqueCount}/${profile.sampled}`;
  }
  return `${profile.distinct} distinct of ${profile.sampled}, ${profile.families} famil${profile.families === 1 ? 'y' : 'ies'}`;
}
