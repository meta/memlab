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
 * Does the app bound this collection? The evidence a heap snapshot can hold.
 *
 * A collection that grows on every rung is a leak only if nothing caps it.
 * Two bounds are visible in the heap: a pending timer whose callback sees the
 * collection and holds one of its entries (a per-entry expiry: bounded by time), and a cap on its
 * owner (`maxSize`, `limit`, `capacity` next to the collection, or an LRU
 * shape: a Map plus a linked list: bounded by cap). A cap's value, and a
 * timer's delay, are numbers, which only a capture with numeric values on
 * records; without them the answer is "numbers not captured", never "no
 * bound".
 */

import type {IHeapEdge, IHeapNode, IHeapSnapshot} from '@memlab/core';
import {
  isNumberNode,
  numbersCaptured,
  numberValue,
  NUMBERS_NOT_CAPTURED,
} from './numeric-values.js';
import {countEntries} from './tools/collection-trend.js';

export type BoundVerdict =
  | 'bounded-by-time'
  | 'bounded-by-cap'
  | 'no-bound-found'
  | 'numbers not captured';

export interface BoundEvidence {
  verdict: BoundVerdict;
  /** One line per piece of evidence, for the report. */
  lines: string[];
  /** The deciding evidence in a few words (the gate prints it). */
  summary: string;
  collection: IHeapNode | null;
  entries: number | null;
  numbers: boolean;
  timersChecked: number;
}

const COLLECTION_NAMES = new Set(['Map', 'Set', 'Array', 'WeakMap', 'WeakSet']);

// The words of a field name that make it a cap on a collection.
const CAP_WORDS = new Set([
  'max',
  'limit',
  'cap',
  'capacity',
  'threshold',
  'budget',
  'maxsize',
  'maxlength',
  'maxentries',
  'maxcount',
  'maxitems',
  'sizelimit',
]);

/**
 * Whether a field name names a cap, by whole words: `maxSize`, `MAX_ENTRIES`,
 * `cacheLimit`, `capacity`, but not `escapeCount` or `captureId`, which only
 * contain the letters.
 */
export function isCapName(name: string): boolean {
  return nameWords(name).some(w => CAP_WORDS.has(w));
}
// Linked-list fields of an LRU next to its Map.
const LIST_FIELDS = [
  ['head', 'tail'],
  ['first', 'last'],
  ['newest', 'oldest'],
  ['_head', '_tail'],
];

const strong = (e: IHeapEdge) => e.type !== 'weak' && e.type !== 'shortcut';

const label = (e: IHeapEdge) => String(e.name_or_index);

/** The collection a node is, or the nearest one holding it (a few hops up). */
export function collectionFor(node: IHeapNode): IHeapNode | null {
  let cur: IHeapNode | null = node;
  for (let hop = 0; cur != null && hop < 4; hop++) {
    if (cur.type === 'object' && COLLECTION_NAMES.has(cur.name)) return cur;
    let up: IHeapNode | null = null;
    for (const e of cur.referrers) {
      if (!strong(e) || e.fromNode.id <= 3) continue;
      up = e.fromNode;
      break;
    }
    cur = up;
  }
  return null;
}

/** What holds the collection: owner objects and closure scopes. */
function ownersOf(c: IHeapNode): IHeapNode[] {
  const out: IHeapNode[] = [];
  for (const e of c.referrers) {
    if (!strong(e) || e.type === 'internal' || e.type === 'hidden') continue;
    const o = e.fromNode;
    if (o.id <= 3 || out.some(x => x.id === o.id)) continue;
    out.push(o);
    if (out.length >= 8) break;
  }
  return out;
}

interface Field {
  owner: IHeapNode;
  name: string;
  node: IHeapNode;
}

function fieldsOf(owner: IHeapNode): Field[] {
  const out: Field[] = [];
  for (const e of owner.references) {
    if (e.type !== 'property' && e.type !== 'context') continue;
    out.push({owner, name: label(e), node: e.toNode});
  }
  return out;
}

function ownerName(o: IHeapNode): string {
  return o.name.startsWith('system / Context') ? '(closure scope)' : o.name;
}

function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(w => w.toLowerCase());
}

// Words that say what a cap measures in, when it is not entries.
const SIZE_UNIT_WORDS: Record<string, string> = {
  char: 'characters',
  chars: 'characters',
  character: 'characters',
  characters: 'characters',
  byte: 'bytes',
  bytes: 'bytes',
  kb: 'KB',
  kilobytes: 'KB',
  mb: 'MB',
  megabytes: 'MB',
  gb: 'GB',
  gigabytes: 'GB',
};
// A duration is not a cap on how many entries a collection holds.
const TIME_WORDS = new Set([
  'ms',
  'millis',
  'millisecond',
  'milliseconds',
  'sec',
  'secs',
  'second',
  'seconds',
  'min',
  'mins',
  'minute',
  'minutes',
  'hour',
  'hours',
  'day',
  'days',
  'week',
  'weeks',
  'age',
  'ttl',
  'timeout',
  'delay',
  'interval',
]);
// A cap in characters or bytes bounds the collection when its name says it
// caps what is kept (`maxRetainedLogChars`), not one item (`maxMessageBytes`).
const RETAINED_WORDS = new Set([
  'retained',
  'retain',
  'kept',
  'stored',
  'buffered',
  'buffer',
  'total',
  'all',
]);
// Words a cap name and a collection name share without naming one thing.
const GENERIC_WORDS = new Set([
  ...CAP_WORDS,
  'size',
  'count',
  'entries',
  'items',
  'num',
  'total',
  'default',
  'the',
]);

/** `characters` for `maxRetainedLogChars`, else null (entries). */
export function capUnit(name: string): string | null {
  for (const w of nameWords(name)) {
    if (SIZE_UNIT_WORDS[w] != null) return SIZE_UNIT_WORDS[w];
  }
  return null;
}

/**
 * A closure scope's constant caps the collection only when its name shares a
 * word with the name the scope holds the collection under
 * (`MAX_CACHE_SIZE` for `cache`): every constant in an enclosing module
 * scope sits next to every collection in it, and an unrelated
 * `RENDER_INFO_SIZE_LIMIT` read as the cap of a time-bounded collection.
 */
function scopeCapNamesCollection(
  capName: string,
  heldAs: readonly string[],
): boolean {
  const own = nameWords(capName).filter(w => !GENERIC_WORDS.has(w));
  if (own.length === 0) return false;
  return heldAs.some(h =>
    nameWords(h).some(w => !GENERIC_WORDS.has(w) && own.includes(w)),
  );
}

// Words that say a cap counts the collection's entries.
const ENTRY_COUNT_WORDS = new Set([
  'size',
  'count',
  'entries',
  'items',
  'length',
  'len',
  'capacity',
]);

// Words that name a container: `<container> size` counts its entries, where
// `<item> size` (`maxImageSize`) is the size of one item.
const CONTAINER_WORDS = new Set([
  'cache',
  'pool',
  'queue',
  'buffer',
  'map',
  'list',
  'store',
  'registry',
  'set',
  'table',
  'history',
  'stack',
  'ring',
  'backlog',
  'collection',
  'index',
  'lru',
]);

// Entry-count words that never measure one item: `maxSessionCount` counts
// sessions, where `maxImageSize` beside `images` may be one image's size.
const TALLY_WORDS = new Set(['count', 'entries', 'items', 'capacity']);

/**
 * An owner object's field caps the collection only when its name says it
 * counts entries (`limit`, `maxSize`, `capacity`), is the collection's name
 * and nothing else (`maxSessions` beside `sessions`, or `maxSessionCount`,
 * the singular with a word that only counts), or counts the entries of the
 * owner itself (`maxCacheSize` on a `ThumbCache`). Any other limit on the
 * owner (`maxWidth`, `maxRetries`, `rateLimit`), on one item named like it
 * (`maxImageSize` on an `ImageCache` or beside `images`, `maxPhotoWidth`
 * beside `photoCache`), or on another container (`maxRetryQueueSize` on an
 * `UploadQueue`) is not this collection's size, and reading it as one
 * cleared an unbounded collection.
 */
function objectCapNamesCollection(
  capName: string,
  heldAs: readonly string[],
  ownerName: string,
): boolean {
  const words = nameWords(capName);
  const counts = (w: string): boolean =>
    GENERIC_WORDS.has(w) || ENTRY_COUNT_WORDS.has(w);
  if (words.every(counts)) return true;
  const heldWords = heldAs.flatMap(h => nameWords(h));
  const held = new Set(
    words.some(w => TALLY_WORDS.has(w))
      ? heldWords.flatMap(singulars)
      : heldWords,
  );
  if (
    words.some(w => !GENERIC_WORDS.has(w) && held.has(w)) &&
    words.every(w => counts(w) || held.has(w))
  ) {
    return true;
  }
  const owner = new Set(nameWords(ownerName));
  const at = words.findIndex(w => ENTRY_COUNT_WORDS.has(w));
  return (
    at > 0 &&
    CONTAINER_WORDS.has(words[at - 1]) &&
    owner.has(words[at - 1]) &&
    words.every(w => counts(w) || owner.has(w) || held.has(w))
  );
}

/** The edge names `owner` holds `c` under. */
function heldAsNames(owner: IHeapNode, c: IHeapNode): string[] {
  const out: string[] = [];
  for (const e of owner.references) {
    if (e.toNode.id === c.id) out.push(label(e));
  }
  return out;
}

/**
 * Whether a cap in characters or bytes caps what the collection keeps: only
 * when its name says so (`maxRetainedLogChars`, `maxTotalBytes`). A name
 * that only names the collection (`maxMessageBytes` beside `messageQueue`)
 * may as well cap each entry, and reading a per-item limit as the bound
 * clears a growing collection.
 */
function unitCapGoverns(capName: string): boolean {
  return nameWords(capName).some(w => RETAINED_WORDS.has(w));
}

/** A word and the singulars it may be the plural of. */
function singulars(w: string): string[] {
  const out = [w];
  if (w.endsWith('ies')) out.push(`${w.slice(0, -3)}y`);
  if (w.endsWith('es')) out.push(w.slice(0, -2));
  if (w.endsWith('s') && !w.endsWith('ss')) out.push(w.slice(0, -1));
  return out;
}

/** Whether a cap's name shares a word with a name the collection is held as. */
function capNamesCollection(
  capName: string,
  heldAs: readonly string[],
): boolean {
  const own = new Set(
    nameWords(capName)
      .filter(w => !GENERIC_WORDS.has(w) && SIZE_UNIT_WORDS[w] == null)
      .flatMap(singulars),
  );
  return heldAs.some(h =>
    nameWords(h).some(
      w => !GENERIC_WORDS.has(w) && singulars(w).some(x => own.has(x)),
    ),
  );
}

export interface Cap {
  field: Field;
  value: number | null;
  /** What it counts in when not entries (`characters`, `bytes`), else null. */
  unit: string | null;
  /** A unit cap that caps what the collection keeps (always true for entries). */
  governs: boolean;
  /** A unit cap whose name names the collection (it still may cap one entry). */
  names: boolean;
}

/** Cap fields next to the collection, with their values when captured. */
function capsOf(owners: readonly IHeapNode[], c: IHeapNode): Cap[] {
  const out: Cap[] = [];
  for (const o of owners) {
    const scope = o.name.startsWith('system / Context');
    const heldAs = heldAsNames(o, c);
    for (const f of fieldsOf(o)) {
      if (!isNumberNode(f.node) || !isCapName(f.name)) continue;
      if (nameWords(f.name).some(w => TIME_WORDS.has(w))) continue;
      if (scope && !scopeCapNamesCollection(f.name, heldAs)) continue;
      const unit = capUnit(f.name);
      if (
        !scope &&
        unit == null &&
        !objectCapNamesCollection(f.name, heldAs, o.name)
      ) {
        continue;
      }
      out.push({
        field: f,
        value: numberValue(f.node),
        unit,
        governs: unit == null || unitCapGoverns(f.name),
        names: unit != null && capNamesCollection(f.name, heldAs),
      });
    }
  }
  return out;
}

/** A `cap:` line of the evidence; `entries` is null when not counted. */
export function capLine(
  cap: Cap,
  entries: number | null,
  numbers: boolean,
): string {
  const {field, value, unit, governs, names} = cap;
  const head = `cap: \`${ownerName(field.owner)}.${field.name}\` = ${value != null ? fmt(value) : numbers ? '(no value)' : '(value not captured)'}`;
  if (value == null) return head;
  if (unit != null) {
    return (
      `${head} ${unit}` +
      (entries != null
        ? ` (not comparable with the ${fmt(entries)} entries now)`
        : '') +
      (governs
        ? ''
        : names === true
          ? `; names this collection, but a ${unit} cap may be per item, so it is not read as this collection's bound`
          : `; not read as this collection's bound: its name does not say it caps what the collection keeps (a per-item limit)`)
    );
  }
  if (entries == null) return head;
  return value >= entries
    ? `${head} (≥ ${fmt(entries)} entries now)`
    : `${head} (below the ${fmt(entries)} entries now: not enforced on this collection)`;
}

/** Numeric constants in the owning closure scope (any name), for context. */
function scopeNumbers(owners: readonly IHeapNode[]): Field[] {
  const out: Field[] = [];
  for (const o of owners) {
    if (!o.name.startsWith('system / Context')) continue;
    for (const f of fieldsOf(o)) {
      if (isNumberNode(f.node) && numberValue(f.node) != null) out.push(f);
    }
  }
  return out;
}

/** The owner that has a Map and a linked list: an LRU. */
function lruShape(
  c: IHeapNode,
  owners: readonly IHeapNode[],
): {owner: IHeapNode; fields: string[]} | null {
  if (c.name !== 'Map') return null;
  for (const o of owners) {
    const names = new Set(fieldsOf(o).map(f => f.name));
    const pair = LIST_FIELDS.find(([a, b]) => names.has(a) && names.has(b));
    if (pair != null) return {owner: o, fields: pair};
  }
  return null;
}

interface Timer {
  node: IHeapNode;
  callback: IHeapNode;
  delay: number | null;
  repeat: boolean | null;
  kind: string;
}

const timerCache = new WeakMap<IHeapSnapshot, Timer[]>();

const TASK_SHAPE = ['callback', 'priorityLevel', 'startTime', 'expirationTime'];

function prop(node: IHeapNode, name: string): IHeapNode | null {
  for (const e of node.references) {
    if (e.type === 'property' && label(e) === name) return e.toNode;
  }
  return null;
}

/**
 * Pending timers: a Node.js `Timeout` (`_onTimeout`, `_idleTimeout` is the
 * delay, `_repeat` an interval; one that fired or was cleared, `_destroyed`
 * true or `_idleTimeout` -1, is not pending), a scheduler task record (`callback`,
 * `startTime`, `expirationTime`), and a browser's native timer holding its
 * callback.
 */
export function pendingTimers(snapshot: IHeapSnapshot): Timer[] {
  const hit = timerCache.get(snapshot);
  if (hit != null) return hit;
  const out: Timer[] = [];
  snapshot.nodes.forEach((n: IHeapNode) => {
    if (n.type === 'object' && n.name === 'Timeout') {
      const cb = prop(n, '_onTimeout');
      if (cb == null || cb.type !== 'closure') return;
      if (prop(n, '_destroyed')?.name === 'true') return;
      const delay = numberValue(prop(n, '_idleTimeout'));
      if (delay != null && delay < 0) return;
      const rep = prop(n, '_repeat');
      out.push({
        node: n,
        callback: cb,
        delay,
        repeat: rep == null ? null : isNumberNode(rep),
        kind: 'setTimeout',
      });
      return;
    }
    if (n.type === 'object' && n.edge_count >= TASK_SHAPE.length) {
      const cb = prop(n, 'callback');
      if (cb == null || cb.type !== 'closure') return;
      if (!TASK_SHAPE.every(p => prop(n, p) != null)) return;
      const start = numberValue(prop(n, 'startTime'));
      const exp = numberValue(prop(n, 'expirationTime'));
      out.push({
        node: n,
        callback: cb,
        delay: start != null && exp != null ? exp - start : null,
        repeat: null,
        kind: 'scheduler task',
      });
      return;
    }
    if (n.type === 'native' && /^(DOMTimer|ScheduledAction)\b/.test(n.name)) {
      for (const e of n.references) {
        if (e.toNode.type === 'closure') {
          out.push({
            node: n,
            callback: e.toNode,
            delay: null,
            repeat: null,
            kind: 'browser timer',
          });
          break;
        }
      }
    }
  });
  timerCache.set(snapshot, out);
  return out;
}

/** The keys and values a Map, Set or Array holds (node ids), capped. */
function entryIds(c: IHeapNode, cap = 200_000): Set<number> {
  const out = new Set<number>();
  const add = (n: IHeapNode) => {
    for (const e of n.references) {
      if (out.size >= cap) return;
      if (
        e.type === 'element' ||
        e.type === 'internal' ||
        e.type === 'hidden'
      ) {
        const t = e.toNode;
        if (t.name.startsWith('system / ') && t.type !== 'string') continue;
        out.add(t.id);
      }
    }
  };
  for (const e of c.references) {
    const t = e.toNode;
    if (e.name_or_index === 'table' || e.name_or_index === 'elements') add(t);
  }
  return out;
}

/**
 * How a timer callback relates to the collection. `entry`: the callback's
 * own scope (or a bound function's arguments) holds one of the collection's
 * keys or values, the shape of a per-entry expiry or cleanup timer. `scope`:
 * it can only see the collection or its owner through a scope every function
 * there shares (a poller or a flush, not necessarily an eviction). Null when
 * it does not reach them.
 */
function reaches(
  fn: IHeapNode,
  targets: ReadonlySet<number>,
  entries: ReadonlySet<number>,
  seen: Set<number> = new Set(),
  depth = 0,
): 'entry' | 'scope' | null {
  if (seen.has(fn.id) || seen.size >= 8) return null;
  seen.add(fn.id);
  let sees = false;
  const hits = (t: IHeapNode) =>
    targets.has(t.id) || (t.type === 'object' && objectHolds(t, targets));
  const nested = (t: IHeapNode): 'entry' | null => {
    if (t.type !== 'closure' || depth >= 2) return null;
    const r = reaches(t, targets, entries, seen, depth + 1);
    sees ||= r === 'scope';
    return r === 'entry' ? r : null;
  };
  if (fn.name === 'native_bind') {
    let entry = false;
    for (const e of fn.references) {
      const t = e.toNode;
      if (entries.has(t.id)) entry = true;
      else if (hits(t)) sees = true;
      else if (nested(t) != null) return 'entry';
    }
    return entry && sees ? 'entry' : sees ? 'scope' : null;
  }
  let ctx: IHeapNode | null = fn.getReferenceNode('context');
  let entry = false;
  for (let up = 0; ctx != null && up < 3; up++) {
    let previous: IHeapNode | null = null;
    for (const e of ctx.references) {
      const t = e.toNode;
      if (label(e) === 'previous') {
        previous = t;
        continue;
      }
      if (e.type !== 'context') continue;
      if (up === 0 && entries.has(t.id)) entry = true;
      if (hits(t)) sees = true;
      else if (up === 0 && nested(t) != null) return 'entry';
    }
    ctx = previous;
  }
  return entry && sees ? 'entry' : sees ? 'scope' : null;
}

function objectHolds(o: IHeapNode, targets: ReadonlySet<number>): boolean {
  if (targets.has(o.id)) return true;
  for (const e of o.references) {
    if (e.type === 'property' && targets.has(e.toNode.id)) return true;
  }
  return false;
}

const fmt = (n: number) => n.toLocaleString('en-US');

/** The bound evidence for the collection a node is, or is held by. */
export function boundEvidence(
  snapshot: IHeapSnapshot,
  node: IHeapNode,
): BoundEvidence {
  const numbers = numbersCaptured(snapshot);
  const c = collectionFor(node);
  const lines: string[] = [];
  if (c == null) {
    return {
      verdict: numbers ? 'no-bound-found' : 'numbers not captured',
      lines: [
        `@${node.id} is not a Map, Set or Array and no collection holds it within 4 hops, so no cap applies; only timers were checked.`,
      ],
      summary: 'no collection to cap',
      collection: null,
      entries: null,
      numbers,
      timersChecked: 0,
    };
  }
  const entries = countEntries(c);
  const owners = ownersOf(c);
  const targets = new Set<number>([c.id, ...owners.map(o => o.id)]);
  const timers = pendingTimers(snapshot);
  const entries_ = entryIds(c);
  const how = timers.map(t => reaches(t.callback, targets, entries_));
  const holding = timers.filter((_, i) => how[i] === 'entry');
  const sharing = timers.filter((_, i) => how[i] === 'scope');
  for (const t of holding.slice(0, 5)) {
    lines.push(
      `timer: ${t.kind} @${t.node.id} runs \`${t.callback.name || '(anonymous)'}\`, which sees the collection and holds one of its keys or values in its own scope (a per-entry expiry or cleanup)` +
        (t.delay != null
          ? `, delay ${fmt(t.delay)} ms`
          : numbers
            ? ', delay not recorded'
            : ', delay not captured') +
        (t.repeat === true
          ? ' (repeating: a poll bounds it only if it evicts)'
          : ''),
    );
  }
  if (holding.length > 5) lines.push(`… ${holding.length - 5} more timer(s).`);
  if (sharing.length > 0) {
    lines.push(
      `not counted: ${sharing.length} pending timer(s) (${[
        ...new Set(sharing.map(t => t.callback.name || '(anonymous)')),
      ]
        .sort()
        .slice(0, 4)
        .map(n => `\`${n}\``)
        .join(
          ', ',
        )}) see the collection but hold none of its entries (a poller, a flush or a sweep); it bounds the collection only if it evicts: read its source`,
    );
  }
  const caps = capsOf(owners, c);
  for (const cap of caps.slice(0, 5))
    lines.push(capLine(cap, entries, numbers));
  const lru = lruShape(c, owners);
  if (lru != null) {
    lines.push(
      `LRU shape: \`${ownerName(lru.owner)}\` holds this Map and a linked list (\`${lru.fields.join('`, `')}\`)`,
    );
  }
  const consts = scopeNumbers(owners).filter(
    f => !caps.some(x => x.field.node.id === f.node.id),
  );
  if (consts.length > 0) {
    lines.push(
      `numbers in the owning scope: ${consts
        .slice(0, 6)
        .map(f => `\`${f.name}\` = ${fmt(numberValue(f.node) as number)}`)
        .join(', ')}`,
    );
  }
  // A cap in characters or bytes on what the owner keeps bounds it too, but
  // its value says nothing about the entry count.
  const enforced =
    caps.find(
      x =>
        x.value != null &&
        x.unit == null &&
        entries != null &&
        x.value >= entries,
    ) ?? caps.find(x => x.value != null && x.unit != null && x.governs);
  let verdict: BoundVerdict;
  let summary: string;
  if (holding.length > 0) {
    verdict = 'bounded-by-time';
    const t = holding[0];
    summary = `${holding.length} pending timer(s) hold it (\`${t.callback.name || '(anonymous)'}\`${t.delay != null ? `, ${fmt(t.delay)} ms` : ''})`;
  } else if (enforced != null) {
    verdict = 'bounded-by-cap';
    summary = `\`${ownerName(enforced.field.owner)}.${enforced.field.name}\` = ${fmt(enforced.value as number)}${enforced.unit != null ? ` ${enforced.unit}` : ''}`;
  } else if (lru != null) {
    verdict = 'bounded-by-cap';
    summary = `LRU shape on \`${ownerName(lru.owner)}\``;
  } else if (!numbers) {
    verdict = 'numbers not captured';
    summary = `no timer or LRU shape holds it (${fmt(timers.length)} timers checked); a cap cannot be read from a capture without numeric values`;
  } else {
    verdict = 'no-bound-found';
    summary = `no timer holds it (${fmt(timers.length)} checked) and no cap or LRU shape next to it`;
  }
  if (lines.length === 0) {
    lines.push(
      `no pending timer holds it (${fmt(timers.length)} checked), no cap field and no LRU shape on its ${owners.length} owner(s)`,
    );
  }
  if (!numbers) lines.push(NUMBERS_NOT_CAPTURED + '.');
  return {
    verdict,
    lines,
    summary,
    collection: c,
    entries,
    numbers,
    timersChecked: timers.length,
  };
}
