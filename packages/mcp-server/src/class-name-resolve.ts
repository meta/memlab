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
 * A class name a caller typed, resolved to the one the snapshot uses.
 *
 * Native classes carry a prefix nobody guesses (`system / JSArrayBufferData`,
 * not `JSArrayBufferData`), and a name copied from prose often differs only
 * in case or in the spaces around `/`. When the exact name is absent and
 * exactly ONE name in the snapshot is such a near miss, a tool uses it and
 * says so; when several are, it resolves nothing and the tool keeps its own
 * not-found report.
 */

import type {IHeapNode, IHeapSnapshot} from '@memlab/core';

export interface ClassNameResolution {
  /** The name to search for: the resolved one, else the requested one. */
  name: string;
  /** True when `name` differs from the requested name. */
  resolved: boolean;
  /** The near-miss names when there were several (nothing resolved). */
  ambiguous: string[];
}

const MAX_NAME = 200;

/**
 * Node types whose name is their value, not a class: a string's name is its
 * content, so a string equal to the request would count as the class.
 */
export const VALUE_NAME_TYPES: ReadonlySet<string> = new Set([
  'string',
  'concatenated string',
  'sliced string',
  'number',
  'regexp',
]);

/** Lower case, spaces around `/` made one each side, trimmed. */
function fold(name: string): string {
  return name
    .trim()
    .replace(/\s*\/\s*/g, ' / ')
    .toLowerCase();
}

/**
 * Resolve `requested` against the class names in `snapshot`, as `labelOf`
 * reads them (default: the node name). An exact match wins at once. Else,
 * in order, a name equal to it but for case and spacing around `/`, then a
 * name whose LAST ` / ` segment is it (`system / JSArrayBufferData` for
 * `JSArrayBufferData`); the first tier with exactly one distinct name
 * resolves, a tier with several stops (ambiguous). Nodes of a
 * {@link VALUE_NAME_TYPES} type take no part, and with `nodeType` only nodes
 * of that type do.
 */
export function resolveClassName(
  snapshot: IHeapSnapshot,
  requested: string,
  labelOf: (node: IHeapNode) => string = node => node.name,
  nodeType?: string,
): ClassNameResolution {
  const want = fold(requested);
  const suffix = ` / ${want}`;
  const caseOnly = new Set<string>();
  const segment = new Set<string>();
  let exact = false;
  if (want === '') return {name: requested, resolved: false, ambiguous: []};
  snapshot.nodes.forEach(node => {
    if (VALUE_NAME_TYPES.has(node.type)) return;
    if (nodeType != null && node.type !== nodeType) return;
    const label = labelOf(node);
    if (label === requested) {
      exact = true;
      return false;
    }
    if (label.length > MAX_NAME) return;
    const folded = fold(label);
    if (folded === want) caseOnly.add(label);
    else if (folded.endsWith(suffix)) segment.add(label);
  });
  if (exact) return {name: requested, resolved: false, ambiguous: []};
  for (const tier of [caseOnly, segment]) {
    if (tier.size === 1) {
      return {name: [...tier][0], resolved: true, ambiguous: []};
    }
    if (tier.size > 1) {
      return {
        name: requested,
        resolved: false,
        ambiguous: [...tier].sort().slice(0, 8),
      };
    }
  }
  return {name: requested, resolved: false, ambiguous: []};
}

/** `resolved "X" → "Y" (the only near-miss class name).` */
export function resolvedNote(requested: string, name: string): string {
  return `_Resolved class name "${requested}" → "${name}" (the only near-miss name in this snapshot)._`;
}
