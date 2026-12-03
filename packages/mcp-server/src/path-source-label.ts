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
 * The shortest-path owner label (`module:<Name>.<export>`, `global:<name>`),
 * and, where that finds no owner (`root`), the source position of the
 * nearest closure on the path: `script:<file>:<line>:<col>`. On a minified
 * build that is often the only name a holder has.
 */

import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import {cachedPathLabeler} from './heap-families.js';
import {closurePosition} from './source-position.js';
import {sourceOfNode} from './tools/module-attribution.js';

export function pathLabelWithSource(
  snapshot: IHeapSnapshot,
  node: IHeapNode,
): string {
  const label = cachedPathLabeler(snapshot).labelOf(node);
  if (label !== 'root') return label;
  const via = sourceOfNode(snapshot, node, 20).via;
  const closure = via != null ? snapshot.getNodeById(via.id) : null;
  const where =
    closure != null && closure.type === 'closure'
      ? closurePosition(closure)
      : null;
  return where != null ? `script:${where}` : label;
}
