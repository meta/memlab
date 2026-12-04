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
 * Numeric values in a heap snapshot.
 *
 * A capture taken with numeric values on (`captureNumericValue` over CDP,
 * `exposeNumericValues` in `v8.writeHeapSnapshot`) gives every number node,
 * Smi and heap number alike, an internal `value` edge to a string node whose
 * name is the number's text. Without it the edge is absent, a Smi property
 * often has no node at all, and no value can be read. A cap (`maxSize: 1000`)
 * or a timer delay is exactly such a number, so whether a population is
 * bounded can only be read from a capture that has them.
 */

import type {IHeapNode, IHeapSnapshot} from '@memlab/core';

export function isNumberNode(node: IHeapNode): boolean {
  return (
    node.type === 'number' ||
    node.name === 'heap number' ||
    node.name === 'smi number'
  );
}

/** The captured value of a number node, or null (not a number, not captured). */
export function numberValue(node: IHeapNode | null | undefined): number | null {
  if (node == null || !isNumberNode(node)) return null;
  for (const e of node.references) {
    if (e.name_or_index !== 'value') continue;
    const t = e.toNode;
    if (t.type !== 'string') continue;
    const v = Number(t.name);
    return Number.isNaN(v) && t.name !== 'NaN' ? null : v;
  }
  return null;
}

/** The captured numeric value of `owner[prop]`, or null. */
export function propertyNumber(owner: IHeapNode, prop: string): number | null {
  for (const e of owner.references) {
    if (e.type !== 'property' && e.type !== 'context') continue;
    if (String(e.name_or_index) !== prop) continue;
    return numberValue(e.toNode);
  }
  return null;
}

const captured = new WeakMap<IHeapSnapshot, boolean>();

/**
 * Whether the capture recorded numeric values: some JS number node (`heap
 * number`, `smi number`) carries a `value` edge. A browser's own `int` and
 * `bool` fields carry one in every capture, so they say nothing about it.
 */
export function numbersCaptured(snapshot: IHeapSnapshot): boolean {
  const hit = captured.get(snapshot);
  if (hit != null) return hit;
  let answer = false;
  let numbers = 0;
  snapshot.nodes.forEach((n: IHeapNode) => {
    if (n.name !== 'heap number' && n.name !== 'smi number') return;
    numbers++;
    if (numberValue(n) != null) {
      answer = true;
      return false;
    }
    // Enough number nodes without a value: the capture has none.
    if (numbers >= 2000) return false;
  });
  captured.set(snapshot, answer);
  return answer;
}

/** The sentence a tool prints when the capture has no numbers. */
export const NUMBERS_NOT_CAPTURED =
  'numbers not captured: this snapshot was taken without numeric values (CDP `captureNumericValue: true`, or `v8.writeHeapSnapshot(file, {exposeNumericValues: true})`), so caps, limits and timer delays cannot be read';
