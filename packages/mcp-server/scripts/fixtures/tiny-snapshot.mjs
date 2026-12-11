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
 * A minimal hand-written V8 heap snapshot, for checks that need a known
 * dominator tree without capturing a real heap.
 */
import fs from 'fs';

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
 * A snapshot from `[{name, type, self, edges: [[edgeName, toIndex]]}]`; the
 * first entry is the root.
 */
export function writeTinySnapshot(file, spec) {
  const strings = [''];
  const str = s => {
    const i = strings.indexOf(s);
    return i >= 0 ? i : strings.push(s) - 1;
  };
  const nodes = [];
  const edges = [];
  spec.forEach((n, i) => {
    nodes.push(
      NODE_TYPES.indexOf(n.type),
      str(n.name),
      i === 0 ? 1 : 2 * i + 3,
      n.self,
      n.edges.length,
      0,
      0,
    );
    for (const [name, to] of n.edges) {
      edges.push(EDGE_TYPES.indexOf('property'), str(name), 7 * to);
    }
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
        node_count: spec.length,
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
