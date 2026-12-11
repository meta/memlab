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
 * Tiny hand-built heap snapshots with exact sizes, for checks whose expected
 * numbers must be known to the byte.
 */
import fs from 'fs';

const MB = 1024 * 1024;

const NODE_TYPES = [
  'hidden',
  'array',
  'string',
  'object',
  'code',
  'closure',
  'regexp',
  'number',
  'native',
  'synthetic',
  'concatenated string',
  'sliced string',
  'symbol',
  'bigint',
  'object shape',
];
const EDGE_TYPES = [
  'context',
  'element',
  'property',
  'internal',
  'hidden',
  'shortcut',
  'weak',
];

/**
 * Write a snapshot from `[type, name, selfSize, childIndexes]` rows; row 0 is
 * the root. Types: 3 object, 8 native, 9 synthetic. Every edge is a property.
 */
export function writeTinySnapshot(file, rows) {
  const strings = [''];
  const str = s => {
    const i = strings.indexOf(s);
    return i >= 0 ? i : strings.push(s) - 1;
  };
  const nodes = [];
  const edges = [];
  rows.forEach(([type, name, size, kids], i) => {
    nodes.push(type, str(name), i * 2 + 1, size, kids.length, 0, 0);
    kids.forEach((k, j) => edges.push(2, str(`p${j}`), k * 7));
  });
  const meta = {
    node_fields: [
      'type',
      'name',
      'id',
      'self_size',
      'edge_count',
      'trace_node_id',
      'detachedness',
    ],
    node_types: [
      NODE_TYPES,
      'string',
      'number',
      'number',
      'number',
      'number',
      'number',
    ],
    edge_fields: ['type', 'name_or_index', 'to_node'],
    edge_types: [EDGE_TYPES, 'string_or_number', 'node'],
    trace_function_info_fields: [],
    trace_node_fields: [],
    sample_fields: [],
    location_fields: [],
  };
  fs.writeFileSync(
    file,
    JSON.stringify({
      snapshot: {
        meta,
        node_count: rows.length,
        edge_count: edges.length / 3,
        trace_function_count: 0,
      },
      nodes,
      edges,
      trace_function_infos: [],
      trace_tree: [],
      samples: [],
      locations: [],
      strings,
    }),
  );
  return file;
}

/**
 * Root → page global → `StoreFixture`, which holds `items` 1 MB
 * `ItemFixture`s, optionally a 20 MB `BufferFixture`, and optionally a
 * detached tree: a 3 MB `Detached <div>` holding three 2 MB
 * `Detached <span>`s (9 MB deduped; 15 MB as a per-node sum).
 */
export function storeFixtureRows({items, buffer, detached}) {
  const rows = [
    [9, '', 0, [1]],
    [3, 'Window / https://app.example.test/', 64, [2]],
    [3, 'StoreFixture', 100, []],
  ];
  const store = rows[2][3];
  for (let i = 0; i < items; i++) {
    store.push(rows.length);
    rows.push([3, 'ItemFixture', MB, []]);
  }
  if (buffer) {
    store.push(rows.length);
    rows.push([3, 'BufferFixture', 20 * MB, []]);
  }
  if (detached) {
    store.push(rows.length);
    const div = rows.length;
    rows.push([8, 'Detached <div>', 3 * MB, []]);
    for (let i = 0; i < 3; i++) {
      rows[div][3].push(rows.length);
      rows.push([8, 'Detached <span>', 2 * MB, []]);
    }
  }
  return rows;
}
