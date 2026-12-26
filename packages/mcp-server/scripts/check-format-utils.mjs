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
 * Unit tests for the report formatters in utils.ts that every tool prints
 * through: sizes, counts, clamped labels, collapsed retainer runs and tables.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/, so it needs the package's dependencies
 * installed, the same as check-fixtures.mjs.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'utils.js');
if (!fs.existsSync(built)) {
  console.error('check-format-utils: dist/utils.js is missing; build first.');
  process.exit(1);
}
const {
  formatBytes,
  formatNumber,
  clampLabelTo,
  collapseRepeatedLabels,
  collapseRepeatedRuns,
  markdownTable,
  queryNodes,
  formatQueryNodesResult,
  formatRetainerTree,
  pathNodeName,
} = await import(pathToFileURL(built).href);

test('formatBytes: binary steps with one decimal, and N/A for non-sizes', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(1024 ** 2), '1.0 MB');
  assert.equal(formatBytes(5.5 * 1024 ** 3), '5.5 GB');
  for (const bad of [-1, NaN, Infinity]) assert.equal(formatBytes(bad), 'N/A');
});

test('formatNumber: groups thousands the same way on every host', () => {
  assert.equal(formatNumber(0), '0');
  assert.equal(formatNumber(1_234_567), '1,234,567');
  assert.equal(formatNumber(-1234), '-1,234');
});

test('clampLabelTo: flattens whitespace and leaves short labels alone', () => {
  assert.equal(clampLabelTo('  a   b\n c ', 10), 'a b c');
  assert.equal(clampLabelTo('abcdefghij', 10), 'abcdefghij');
});

test('clampLabelTo: a cut label says how many characters it dropped', () => {
  assert.equal(clampLabelTo('abcdefghijkl', 10), 'abcdefghi… (+3 chars)');
  assert.equal(clampLabelTo('x'.repeat(2000), 10), 'xxxxxxxxx… (+1,991 chars)');
});

test('collapseRepeatedLabels: folds a run of 3+ into one label with a count', () => {
  assert.deepEqual(collapseRepeatedLabels(['A', 'B', 'B', 'B', 'C']), [
    'A',
    'B ×3',
    'C',
  ]);
  assert.deepEqual(collapseRepeatedLabels(['A', 'B', 'B', 'C']), [
    'A',
    'B',
    'B',
    'C',
  ]);
  assert.deepEqual(collapseRepeatedLabels(['A', 'B']), ['A', 'B']);
});

test('collapseRepeatedLabels: never folds the last label, the target', () => {
  assert.deepEqual(collapseRepeatedLabels(['B', 'B', 'B', 'B']), ['B ×3', 'B']);
  assert.deepEqual(collapseRepeatedLabels(['A', 'B', 'B', 'B', 'B', 'B']), [
    'A',
    'B ×4',
    'B',
  ]);
});

const step = (name, type = 'object') => ({id: 0, name, type});

test('collapseRepeatedRuns: folds same-name, same-type hops and keeps the target', () => {
  assert.deepEqual(
    collapseRepeatedRuns([
      step('Root'),
      step('Node'),
      step('Node'),
      step('Node'),
      step('Leaf'),
    ]),
    [step('Root'), {...step('Node'), repeatCount: 3}, step('Leaf')],
  );
  assert.deepEqual(
    collapseRepeatedRuns([
      step('Node'),
      step('Node'),
      step('Node'),
      step('Node'),
    ]),
    [{...step('Node'), repeatCount: 3}, step('Node')],
  );
});

test('collapseRepeatedRuns: a different type breaks the run', () => {
  const steps = [
    step('Node'),
    step('Node', 'closure'),
    step('Node'),
    step('X'),
  ];
  assert.deepEqual(collapseRepeatedRuns(steps), steps);
});

test('pathNodeName: a long class name loses its middle; a string keeps its head', () => {
  const long = `ModuleRegistry_${'x'.repeat(100)}_TailThatDiffers`;
  const clipped = pathNodeName(long, 'object', 0, 40);
  assert.equal(clipped.length, 40);
  assert.ok(clipped.startsWith('ModuleRegistry_'), clipped);
  assert.ok(clipped.endsWith('_TailThatDiffers'), clipped);
  assert.ok(clipped.includes('…'), clipped);
  assert.equal(pathNodeName('Short', 'object', 0, 40), 'Short');
  const text = `head ${'y'.repeat(200)} tail`;
  const str = pathNodeName(text, 'string', 0, 40);
  assert.ok(str.startsWith('head y'), str);
  assert.match(str, /… \(\+\d+ chars\)$/);
});

test('formatRetainerTree: a long node name on a path keeps its end', () => {
  const tail = 'Handler_EndsHere';
  const steps = [
    {id: 1, name: 'Window', type: 'object', selfSize: 10},
    {
      id: 2,
      name: `Registry${'Z'.repeat(150)}${tail}`,
      type: 'closure',
      selfSize: 10,
      edgeName: 'registry',
    },
  ];
  const out = formatRetainerTree(steps);
  const line = out.split('\n')[1];
  assert.ok(line.includes(`${tail} (closure)`), line);
  assert.ok(line.includes('Registry'), line);
  assert.ok(line.includes('…'), line);
});

test('markdownTable: pads every column and right-aligns the ones asked for', () => {
  assert.equal(
    markdownTable(
      ['Name', 'Count'],
      [
        ['a', '1'],
        ['longer', '12,345'],
      ],
      new Set([1]),
    ),
    [
      '| Name   |  Count |',
      '|--------|-------:|',
      '| a      |      1 |',
      '| longer | 12,345 |',
    ].join('\n'),
  );
});

test('markdownTable: separators are at least three dashes, even for an empty header', () => {
  assert.equal(markdownTable(['N'], [['a']]), '| N |\n|---|\n| a |');
  assert.equal(markdownTable([''], [['']]), '|  |\n|---|\n|  |');
  assert.equal(markdownTable(['A', 'B'], []), '| A | B |\n|---|---|');
});

function fakeSnapshot(sizes) {
  const counter = {reads: 0};
  const nodes = sizes.map((size, i) => ({
    id: i + 1,
    get retainedSize() {
      counter.reads++;
      return size;
    },
  }));
  return {
    counter,
    snapshot: {
      nodes: {
        forEach(cb) {
          for (const n of nodes) if (cb(n) === false) break;
        },
      },
    },
  };
}

test('queryNodes: ranks by retained size, ties in scan order, and pages', () => {
  const sizes = [5, 9, 1, 9, 7, 5, 3];
  const {snapshot} = fakeSnapshot(sizes);
  const page = (offset, limit) =>
    queryNodes(snapshot, () => true, {offset, limit, outputMode: 'ids'});
  assert.deepEqual(page(0, 3), {
    total_count: 7,
    ids: [2, 4, 5],
    timed_out: undefined,
  });
  assert.deepEqual(page(3, 3).ids, [1, 6, 7]);
  assert.deepEqual(page(6, 3).ids, [3]);
  assert.deepEqual(page(9, 3).ids, []);
});

test('queryNodes: ranking a large match set reads each size once, not once per comparison', () => {
  const n = 20000;
  const {snapshot, counter} = fakeSnapshot(
    Array.from({length: n}, (_, i) => i),
  );
  const result = queryNodes(snapshot, () => true, {
    offset: 0,
    limit: 5,
    outputMode: 'ids',
  });
  assert.equal(result.total_count, n);
  assert.deepEqual(result.ids, [n, n - 1, n - 2, n - 3, n - 4]);
  assert.ok(counter.reads <= n, `read retainedSize ${counter.reads} times`);
});

test('formatQueryNodesResult: a timed-out scan states its total as a lower bound up front', () => {
  const partial = {total_count: 1234, timed_out: true};
  const node = {
    id: 7,
    name: 'Foo',
    type: 'object',
    self_size: 16,
    retained_size: 32,
  };
  const full = formatQueryNodesResult({...partial, nodes: [node]}, 0, 20);
  assert.match(full.split('\n')[0], /^Total: at least 1,234 nodes/);
  const ids = formatQueryNodesResult({...partial, ids: [7]}, 0, 20);
  assert.match(ids.split('\n')[0], /^Total: at least 1,234 \|/);
  assert.match(
    formatQueryNodesResult(partial),
    /^Total matching nodes: at least 1,234/,
  );
  assert.match(
    formatQueryNodesResult({...partial, total_count: 0, nodes: []}, 0, 20),
    /^No matching nodes found \(total: at least 0\)/,
  );
  const exact = formatQueryNodesResult({total_count: 1, nodes: [node]}, 0, 20);
  assert.match(exact.split('\n')[0], /^Total: 1 nodes/);
});
