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
 * Hand-built browser heap snapshots holding detached DOM islands, for the
 * detached-DOM checks. Each island is a root detached `HTMLDivElement` with
 * `nodes - 1` child `HTMLSpanElement`s (each pointing back at it), held by an
 * application object on the window (none when `holder` is null); `extraDoor`
 * adds a second holder, and `ownedViaLive` hangs one more detached span off a
 * live object the root div owns. `links` joins island `from` to island `to`
 * through a live object named `via` (root div -> via -> the other island).
 * `globalEdge` names the window's edge to the holder, `chain` puts that many
 * plain objects between the holder and the island, and `byRoot` hangs the
 * holder off the GC root instead of the window.
 * `filler` plain objects sit between the islands, in node order, so a scan
 * that stops early has seen some islands and not others.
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
 * @param {string} file
 * @param {{islands: Array<{nodes: number, holder: string | null,
 *   self?: number, extraDoor?: string, ownedViaLive?: string,
 *   fillerBefore?: number, globalEdge?: string, chain?: number,
 *   byRoot?: boolean}>, fillerAfter?: number,
 *   links?: Array<{from: number, to: number, via: string}>}} plan
 * @returns {string} the file written
 */
export function writeDetachedSnapshot(file, plan) {
  const strings = [''];
  const sidx = new Map([['', 0]]);
  const s = str => {
    if (!sidx.has(str)) {
      sidx.set(str, strings.length);
      strings.push(str);
    }
    return sidx.get(str);
  };
  const nodes = [];
  const mk = (type, name, self, detached = 0) => {
    const n = {
      type,
      name,
      id: nodes.length === 0 ? 1 : nodes.length * 2 + 1,
      self,
      detached,
      edges: [],
    };
    nodes.push(n);
    return n;
  };
  const link = (from, to, etype, name) => from.edges.push({etype, name, to});

  const url = 'https://app.example.test';
  const root = mk('synthetic', '', 0);
  const win = mk('native', `Window / ${url}`, 32);
  const global = mk('object', `Window [JSGlobalObject] / ${url}`, 64);
  link(root, win, 'element', 1);
  link(root, global, 'element', 2);
  link(win, global, 'property', 'global');
  const filler = n => {
    for (let i = 0; i < n; i++) {
      link(global, mk('object', 'FillerObject', 24), 'property', `f${i}`);
    }
  };
  const tops = [];
  plan.islands.forEach((island, k) => {
    filler(island.fillerBefore ?? 0);
    let parent = null;
    if (island.holder != null) {
      const holder = mk('object', island.holder, 40);
      if (island.byRoot === true) link(root, holder, 'element', 3 + k);
      else link(global, holder, 'property', island.globalEdge ?? `holder${k}`);
      parent = holder;
      for (let i = 0; i < (island.chain ?? 0); i++) {
        const next = mk('object', 'ChainLinkFixture', 24);
        link(parent, next, 'property', 'next');
        parent = next;
      }
    }
    const self = island.self ?? 100;
    const top = mk('native', 'HTMLDivElement', self, 2);
    tops.push(top);
    if (parent != null) link(parent, top, 'property', 'element');
    const kids = [];
    for (let i = 1; i < island.nodes; i++) {
      const kid = mk('native', 'HTMLSpanElement', self, 2);
      link(top, kid, 'element', i);
      link(kid, top, 'property', 'parentNode');
      kids.push(kid);
    }
    if (island.extraDoor != null) {
      const cache = mk('object', island.extraDoor, 40);
      link(global, cache, 'property', `cache${k}`);
      link(cache, kids[0] ?? top, 'property', 'lastNode');
    }
    if (island.ownedViaLive != null) {
      const owned = mk('object', island.ownedViaLive, 40);
      link(top, owned, 'property', 'expando');
      const span = mk('native', 'HTMLSpanElement', self, 2);
      link(owned, span, 'property', 'node');
      link(span, top, 'property', 'parentNode');
    }
  });
  for (const {from, to, via} of plan.links ?? []) {
    const live = mk('closure', via, 32);
    link(tops[from], live, 'property', 'listener');
    link(live, tops[to], 'property', 'target');
  }
  filler(plan.fillerAfter ?? 0);

  const index = new Map(nodes.map((n, i) => [n, i]));
  const flatNodes = [];
  const flatEdges = [];
  for (const n of nodes) {
    flatNodes.push(
      NODE_TYPES.indexOf(n.type),
      s(n.name),
      n.id,
      n.self,
      n.edges.length,
      0,
      n.detached,
    );
    for (const e of n.edges) {
      flatEdges.push(
        EDGE_TYPES.indexOf(e.etype),
        e.etype === 'element' || e.etype === 'hidden' ? e.name : s(e.name),
        index.get(e.to) * 7,
      );
    }
  }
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
        node_count: nodes.length,
        edge_count: flatEdges.length / 3,
        trace_function_count: 0,
      },
      nodes: flatNodes,
      edges: flatEdges,
      trace_function_infos: [],
      trace_tree: [],
      samples: [],
      locations: [],
      strings,
    }),
  );
  return file;
}
