/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {RawHeapSnapshot} from '../../lib/Types';

import config from '../../lib/Config';
import HeapSnapshot from '../../lib/heap-data/HeapSnapshot';
import {NodeDetachState} from '../../lib/heap-data/HeapUtils';

beforeEach(() => {
  config.isTest = true;
});

const NODE_FIELDS = [
  'type',
  'name',
  'id',
  'self_size',
  'edge_count',
  'trace_node_id',
  'detachedness',
];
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
const EDGE_FIELDS = ['type', 'name_or_index', 'to_node'];
const EDGE_TYPES = [
  'context',
  'element',
  'property',
  'internal',
  'hidden',
  'shortcut',
  'weak',
];

type TestNode = {
  type: string;
  name: string;
  detachedness?: number;
  edges?: Array<{type: string; name: string; to: number}>;
};

function buildSnapshot(nodeList: TestNode[]): RawHeapSnapshot {
  const strings: string[] = [];
  const str = (s: string): number => {
    const idx = strings.indexOf(s);
    return idx >= 0 ? idx : strings.push(s) - 1;
  };
  const nodes: number[] = [];
  const edges: number[] = [];
  nodeList.forEach((node, idx) => {
    const nodeEdges = node.edges ?? [];
    nodes.push(
      NODE_TYPES.indexOf(node.type),
      str(node.name),
      idx * 2 + 1,
      8,
      nodeEdges.length,
      0,
      node.detachedness ?? NodeDetachState.Unknown,
    );
    for (const edge of nodeEdges) {
      edges.push(
        EDGE_TYPES.indexOf(edge.type),
        str(edge.name),
        edge.to * NODE_FIELDS.length,
      );
    }
  });
  return {
    snapshot: {
      meta: {
        node_fields: [...NODE_FIELDS],
        node_types: [[...NODE_TYPES], 'string', 'number', 'number', 'number'],
        edge_fields: [...EDGE_FIELDS],
        edge_types: [[...EDGE_TYPES], 'string_or_number', 'node'],
        location_fields: ['object_index', 'script_id', 'line', 'column'],
      },
      node_count: nodeList.length,
      edge_count: edges.length / EDGE_FIELDS.length,
    },
    nodes,
    edges,
    locations: [],
    strings,
  } as unknown as RawHeapSnapshot;
}

test('detachedness propagates through internal edges, not weak or hidden ones', () => {
  const raw = buildSnapshot([
    {type: 'synthetic', name: '', edges: [{type: 'element', name: '', to: 1}]},
    {
      type: 'native',
      name: 'HTMLDivElement',
      detachedness: NodeDetachState.Detached,
      edges: [
        {type: 'internal', name: 'child', to: 2},
        {type: 'weak', name: 'observer', to: 3},
        {type: 'hidden', name: 'rare', to: 4},
      ],
    },
    {type: 'native', name: 'Text'},
    {type: 'native', name: 'WeakTarget'},
    {type: 'native', name: 'HiddenTarget'},
  ]);
  const heap = new HeapSnapshot(raw);
  const isDetached = (idx: number) => heap.nodes.get(idx)?.is_detached;

  expect(isDetached(1)).toBe(true);
  expect(isDetached(2)).toBe(true);
  expect(isDetached(3)).toBe(false);
  expect(isDetached(4)).toBe(false);
});

test('parsing leaves the snapshot meta as the file declared it', () => {
  const raw = buildSnapshot([{type: 'synthetic', name: ''}]);
  const heap = new HeapSnapshot(raw);

  expect(raw.snapshot.meta.edge_fields).toEqual(EDGE_FIELDS);
  expect(heap._edgeWeakType).toBe(EDGE_TYPES.indexOf('weak'));
  expect(heap._edgeHiddenType).toBe(EDGE_TYPES.indexOf('hidden'));
});
