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
import {takeNodeMinimalHeap} from '../../lib/NodeHeap';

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
  location?: {scriptId: number; line: number; column: number};
};

function buildSnapshot(nodeList: TestNode[]): RawHeapSnapshot {
  const strings: string[] = [];
  const str = (s: string): number => {
    const idx = strings.indexOf(s);
    return idx >= 0 ? idx : strings.push(s) - 1;
  };
  const nodes: number[] = [];
  const edges: number[] = [];
  const locations: number[] = [];
  nodeList.forEach((node, idx) => {
    if (node.location) {
      const {scriptId, line, column} = node.location;
      locations.push(idx * NODE_FIELDS.length, scriptId, line, column);
    }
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
    locations,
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

test('a location belongs to the node at its object_index field offset', () => {
  const raw = buildSnapshot([
    {type: 'synthetic', name: ''},
    {type: 'object', name: 'Object'},
    {
      type: 'closure',
      name: 'render',
      location: {scriptId: 7, line: 41, column: 3},
    },
  ]);
  const heap = new HeapSnapshot(raw);
  const closure = heap.nodes.get(2);

  expect(closure?.location?.script_id).toBe(7);
  expect(closure?.location?.line).toBe(41);
  expect(closure?.location?.column).toBe(3);
  expect(closure?.location?.node?.id).toBe(closure?.id);
  expect(heap.nodes.get(0)?.location).toBe(null);
  expect(heap.nodes.get(1)?.location).toBe(null);
});

test(
  'closures in a Node.js heap snapshot get their own source location',
  async () => {
    const heap = await takeNodeMinimalHeap();
    let closures = 0;
    let closuresWithLocation = 0;
    heap.nodes.forEach(node => {
      if (node.type !== 'closure') {
        return;
      }
      ++closures;
      const location = node.location;
      if (location != null) {
        ++closuresWithLocation;
        expect(location.node?.id).toBe(node.id);
      }
    });
    expect(closures).toBeGreaterThan(0);
    expect(closuresWithLocation / closures).toBeGreaterThan(0.5);
  },
  5 * 60 * 1000,
);

test('trace_node_id is 0 when the snapshot has no trace_node_id field', () => {
  const raw = buildSnapshot([
    {type: 'synthetic', name: ''},
    {type: 'native', name: 'Text', detachedness: NodeDetachState.Detached},
    {type: 'object', name: 'Object'},
  ]);
  const meta = raw.snapshot.meta;
  const traceIdOffset = meta.node_fields.indexOf('trace_node_id');
  meta.node_fields = meta.node_fields.filter(
    field => field !== 'trace_node_id',
  );
  raw.nodes = raw.nodes.filter(
    (_value, idx) => idx % NODE_FIELDS.length !== traceIdOffset,
  );
  raw.edges = raw.edges.map((value, idx) =>
    idx % EDGE_FIELDS.length === 2
      ? (value / NODE_FIELDS.length) * (NODE_FIELDS.length - 1)
      : value,
  );
  const heap = new HeapSnapshot(raw);

  for (let idx = 0; idx < 3; ++idx) {
    expect(heap.nodes.get(idx)?.trace_node_id).toBe(0);
  }
});
