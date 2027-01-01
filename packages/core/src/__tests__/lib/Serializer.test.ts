/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {AnyValue, IHeapEdge} from '../../lib/Types';

import fs from 'fs';
import os from 'os';
import path from 'path';
import config from '../../lib/Config';
import serializer from '../../lib/Serializer';
import {takeNodeMinimalHeap} from '../../lib/NodeHeap';

beforeEach(() => {
  config.isTest = true;
});

test(
  'a serialized trace expands at most maxLevelsOfTraceToJSONify levels below a node',
  async () => {
    let text = 'start-';
    for (let i = 0; i < 60; i++) {
      text = text + 'piece' + i + '-';
    }
    const holder = {serializerDepthTestString: text};
    (globalThis as AnyValue).__serializerDepthTestHolder = holder;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-serializer-'));
    const savedSequenceFile = config.snapshotSequenceFile;
    config.snapshotSequenceFile = path.join(dir, 'snap-seq.json');
    fs.writeFileSync(config.snapshotSequenceFile, '[]');
    try {
      const heap = await takeNodeMinimalHeap();
      let edge: IHeapEdge | null = null;
      heap.nodes.forEach(node => {
        for (const ref of node.references) {
          if (ref.name_or_index === 'serializerDepthTestString') {
            edge = ref;
            return false;
          }
        }
      });
      expect(edge).not.toBe(null);
      const holderEdge = edge as unknown as IHeapEdge;
      expect(holderEdge.toNode.type).toBe('concatenated string');

      const json = serializer.JSONifyPath(
        {
          node: holderEdge.fromNode,
          edge: holderEdge,
          next: {node: holderEdge.toNode},
        },
        heap,
        {},
      ) as AnyValue;
      const stringKey = Object.keys(json).find(key => key.startsWith('1:'));
      let levels = 0;
      let value = json[stringKey as string];
      while (value != null && typeof value === 'object') {
        ++levels;
        const firstKey = Object.keys(value).find(key =>
          key.startsWith('first'),
        );
        value = firstKey == null ? null : value[firstKey];
      }
      expect(levels).toBeGreaterThan(1);
      expect(levels).toBeLessThanOrEqual(config.maxLevelsOfTraceToJSONify + 1);
    } finally {
      config.snapshotSequenceFile = savedSequenceFile;
      delete (globalThis as AnyValue).__serializerDepthTestHolder;
      fs.rmSync(dir, {recursive: true, force: true});
    }
  },
  5 * 60 * 1000,
);
