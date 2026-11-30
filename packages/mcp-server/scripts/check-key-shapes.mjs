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
 * Unit tests for the collection key profile (key-shapes.ts) and its use in
 * `memlab_collection_diff` (`profileRowKeys`): keys unique per request (URLs
 * with a query string, ids, timestamps) and append logs are flagged; a small
 * stable key set is not.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/, on strings and fake nodes.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
for (const f of ['key-shapes.js', 'tools/collection-diff.js']) {
  if (!fs.existsSync(path.join(dist, f))) {
    console.error(`check-key-shapes: dist/${f} is missing; build first.`);
    process.exit(1);
  }
}
const {classifyKeys, keyClass, keyCell, sampleKeys} = await import(
  pathToFileURL(path.join(dist, 'key-shapes.js')).href
);
const {profileRowKeys, keyAdviceLines} = await import(
  pathToFileURL(path.join(dist, 'tools', 'collection-diff.js')).href
);

test('key classes: URL with a query, ids, timestamps, plain words', () => {
  assert.equal(keyClass('https://x.example/y?id=123&t=9'), 'urls with query');
  assert.equal(keyClass('/media/thumb?size=96'), 'urls with query');
  assert.equal(keyClass('1764151200000'), 'timestamps');
  assert.equal(keyClass('msg-48213377'), 'ids');
  assert.equal(keyClass('3f2a9c0d4e5b6a7f8091'), 'ids');
  assert.equal(keyClass('2b1c7e9a-0d3f-4a6b-9c8e-1f2a3b4c5d6e'), 'ids');
  assert.equal(keyClass('open'), null);
  assert.equal(keyClass('https://x.example/static/app.js'), null);
});

test('per-request keys are UNIQUE; a small stable set is not', () => {
  const urls = Array.from(
    {length: 64},
    (_, i) => `https://x.example/media?id=${1000 + i}&t=${17e11 + i}`,
  );
  const p = classifyKeys(urls);
  assert.equal(p.unique, 'urls with query');
  assert.equal(p.distinct, 64);
  assert.equal(p.families, 1);
  assert.match(keyCell(p, null), /^UNIQUE KEYS \(urls with query\) 64\/64$/);

  const words = Array.from(
    {length: 30},
    (_, i) => ['open', 'close', 'error'][i % 3],
  );
  const w = classifyKeys(words);
  assert.equal(w.unique, null);
  assert.equal(keyCell(w, null), '3 distinct of 30, 3 families');

  // Distinct keys that differ only in a counter.
  const numbered = Array.from({length: 20}, (_, i) => `${i + 1}_host.example`);
  const n = classifyKeys(numbered);
  assert.equal(n.unique, 'numbered');
  assert.equal(keyCell(n, null), 'UNIQUE KEYS (numbered) 20/20');
  // Repeated ids: not unique per request.
  const repeated = Array.from(
    {length: 20},
    (_, i) => `user-${100000 + (i % 4)}`,
  );
  assert.equal(classifyKeys(repeated).unique, null);
  // Mostly words, a few ids: no class covers half.
  const mixed = [...words.slice(0, 3), 'a1', 'b2', 'c3', 'id-1234567'];
  assert.equal(classifyKeys(mixed).unique, null);
  assert.equal(classifyKeys(['a', 'b']), null);
  assert.equal(keyCell(null, null), '—');
});

let nextId = 100;
const obj = (name, type = 'object') => ({
  id: nextId++,
  name,
  type,
  isString: type === 'string',
  references: [],
  toStringNode() {
    return {stringValue: name};
  },
});
function link(from, name, to, type = 'property') {
  from.references.push({type, name_or_index: name, fromNode: from, toNode: to});
  return to;
}

/** A Map with string keys, in the 4-bucket table layout V8 writes. */
function map(keys) {
  const table = obj('system / OrderedHashMap', 'array');
  link(table, 'map', obj('system / Map', 'hidden'), 'internal');
  keys.forEach((k, i) => {
    link(table, String(7 + 3 * i), obj(k, 'string'), 'internal');
    link(table, String(8 + 3 * i), obj('Object'), 'internal');
  });
  const m = obj('Map');
  link(m, 'table', table, 'internal');
  return m;
}

function heapNumber(v) {
  const n = obj('heap number', 'number');
  link(n, 'value', obj(String(v), 'string'));
  return n;
}

/** An array of `{event, timestamp}` records. */
function log(n) {
  const a = obj('Array');
  for (let i = 0; i < n; i++) {
    const r = obj('Object');
    link(r, 'event', obj('flush', 'string'));
    link(r, 'timestamp', heapNumber(17e11 + i));
    link(a, i, r, 'element');
  }
  return a;
}

test('sampleKeys: the newest Map keys, and an array of timestamped records', () => {
  const m = map(Array.from({length: 5}, (_, i) => `/q?id=${i}`));
  assert.deepEqual(sampleKeys(m, 3).values, ['/q?id=2', '/q?id=3', '/q?id=4']);
  assert.equal(sampleKeys(log(10)).appendLog, '{event, timestamp}');
  assert.equal(
    keyCell(null, '{event, timestamp}'),
    'APPEND LOG {event, timestamp}',
  );
  // Records with no clock field: not an append log.
  const a = obj('Array');
  for (let i = 0; i < 6; i++) {
    const r = obj('Object');
    link(r, 'name', obj('x', 'string'));
    link(a, i, r, 'element');
  }
  assert.equal(sampleKeys(a).appendLog, null);
});

test('profileRowKeys pools the largest instances on the last rung', () => {
  const memo = map(Array.from({length: 12}, (_, i) => `https://x/y?u=${i}`));
  const enums = map(['open', 'close', 'error', 'idle', 'busy']);
  const buf = log(8);
  const nodes = new Map([memo, enums, buf].map(n => [n.id, n]));
  const snapshot = {getNodeById: id => nodes.get(id) ?? null};
  const stat = id => ({ids: [{id, entries: 10}]});
  const last = new Map([
    ['Cache.uriMap', stat(memo.id)],
    ['State.byName', stat(enums.id)],
    ['Stats.log', stat(buf.id)],
  ]);
  const rows = [
    {sig: 'Cache.uriMap'},
    {sig: 'State.byName'},
    {sig: 'Stats.log'},
    {sig: 'Gone.map'},
  ];
  profileRowKeys(rows, last, snapshot);
  assert.equal(rows[0].keys, 'UNIQUE KEYS (urls with query) 12/12');
  assert.equal(rows[0].uniqueKeys, true);
  assert.equal(rows[1].keys, '5 distinct of 5, 5 families');
  assert.equal(rows[1].uniqueKeys, false);
  assert.equal(rows[2].keys, 'APPEND LOG {event, timestamp}');
  // An append log is not keyed by request values: its own flag and advice.
  assert.equal(rows[2].uniqueKeys, false);
  assert.equal(rows[2].appendLog, true);
  const advice = keyAdviceLines(
    rows.slice(0, 3).map(r => ({...r, moduleLabel: null})),
  ).join('\n');
  assert.match(
    advice,
    /\*\*1 growing collection\(s\) keyed by per-request values\*\* \(`Cache\.uriMap`\)/,
  );
  assert.match(
    advice,
    /\*\*1 growing append log\(s\)\*\* \(`Stats\.log`\): .*needs a cap/,
  );
  assert.doesNotMatch(advice.split('append log')[0], /Stats\.log/);
  assert.equal(rows[3].keys, undefined);
  // A flagged row that shrank at some rung already drops entries.
  assert.deepEqual(
    keyAdviceLines(
      rows.slice(0, 3).map(r => ({...r, moduleLabel: null, monotonic: false})),
    ),
    [],
  );
});

test('a URL key whose query starts past 200 characters is still a URL with a query', () => {
  const base = `https://x.example/${'p'.repeat(250)}`;
  const memo = map(Array.from({length: 12}, (_, i) => `${base}?u=${i}`));
  const {values} = sampleKeys(memo);
  const p = classifyKeys(values);
  assert.equal(p.distinct, 12);
  assert.equal(p.unique, 'urls with query');
});
