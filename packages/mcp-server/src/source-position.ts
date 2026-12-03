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
 * Where a function's code is, read from the snapshot alone: the script its
 * SharedFunctionInfo points at and the closure's source position. On a
 * minified build with no module name to show, `bundle.js:1:48213` is what a
 * reader can open; a mangled closure name (`yr`) is not.
 */

import type {IHeapNode} from '@memlab/core';

/**
 * The script URL of a closure (or SharedFunctionInfo, a `code` node), without
 * the prefix. Null for any other node: an object's own `script` property is
 * not its code's script.
 */
export function scriptNameOf(node: IHeapNode): string | null {
  const sfi =
    node.type === 'closure'
      ? node.getReferenceNode('shared')
      : node.type === 'code'
        ? node
        : null;
  if (sfi == null) return null;
  // `script` in Chrome, `script_or_debug_info` in Node.
  for (const e of sfi.references) {
    const n = String(e.name_or_index);
    if (n === 'script' || n === 'script_or_debug_info') {
      const name = e.toNode.name.replace(/^system \/ Script \/ ?/, '');
      return name === '' || name === 'system / Script' ? null : name;
    }
  }
  return null;
}

/** A script URL as a short label: its basename, query and hash trimmed. */
export function scriptFileLabel(script: string, width = 60): string {
  const file = script.replace(/[?#].*$/, '').replace(/\/+$/, '');
  const base = file.replace(/^.*\//, '') || file;
  return base.length > width ? `${base.slice(0, width - 1)}…` : base;
}

/**
 * `<file>:<line>:<col>` (1-based) for a closure: its script's basename and
 * the closure's position. `<file>` alone without a position, `script <id>:L:C`
 * without a script name, null when the snapshot records neither.
 */
export function closurePosition(node: IHeapNode | null): string | null {
  if (node == null) return null;
  const script = scriptNameOf(node);
  const loc = node.location;
  const pos = loc != null ? `:${loc.line + 1}:${loc.column + 1}` : '';
  if (script != null) return `${scriptFileLabel(script)}${pos}`;
  if (loc != null) return `script ${loc.script_id}${pos}`;
  return null;
}
