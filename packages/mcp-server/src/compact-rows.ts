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
 * `detail: "rows"`: one verdict row per finding, the prose left out.
 *
 * The first-pass and ladder reports explain every table they print, and an
 * agent that only needs the rows (key, shape, last-interval Δ, family,
 * owner) pays for the explanation on every call. A rows reply is the same
 * findings as one table with the columns some row fills, plus one line on
 * how to read it and where the prose is (`detail: "full"`).
 */

import {z} from 'zod';
import {compactMarkdownTable} from './terse-output.js';
import {sanitizeForTable} from './utils.js';

export interface CompactRow {
  kind: string;
  key: string;
  /** The count (or size) per rung, oldest first, as printed. */
  perRung?: string;
  shape?: string;
  lastDelta?: string;
  /** Bytes: retained, or Δ bytes on a ladder. */
  bytes?: string;
  family?: string | null;
  owner?: string;
  /** The leak gate's cell, when cheap enough to read. */
  validate?: string;
  /** The tool to drill with. */
  next?: string;
}

const COLUMNS: Array<[keyof CompactRow, string]> = [
  ['kind', 'Kind'],
  ['key', 'Key'],
  ['perRung', 'Per rung'],
  ['shape', 'Shape'],
  ['lastDelta', 'Last-interval Δ'],
  ['bytes', 'Bytes'],
  ['family', 'Known family'],
  ['owner', 'Owner / holder'],
  ['validate', 'Validate'],
  ['next', 'Next'],
];

const RIGHT = new Set(['lastDelta', 'bytes']);

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** The rows as one table, with only the columns some row fills. */
export function compactTable(rows: readonly CompactRow[]): string {
  const cols = COLUMNS.filter(([k]) =>
    rows.some(r => r[k] != null && r[k] !== ''),
  );
  const right = new Set<number>();
  cols.forEach(([k], i) => {
    if (RIGHT.has(k)) right.add(i);
  });
  // Unpadded: the alignment padding is most of a wide table's bytes.
  return compactMarkdownTable(
    cols.map(([, h]) => h),
    rows.map(r =>
      cols.map(([k]) => {
        const v = r[k];
        if (v == null || v === '') return '—';
        const t = sanitizeForTable(String(v));
        return k === 'key' || k === 'owner' ? clip(t, 90) : t;
      }),
    ),
    right,
  );
}

/** The line under a rows table: how many, and where the prose is. */
export function rowsFooter(
  tool: string,
  shown: number,
  total?: number,
): string {
  return `_${shown}${total != null && total > shown ? ` of ${total}` : ''} row(s); \`detail: "rows"\` leaves out the explanations, next-step calls and per-section notes: \`${tool}({..., detail: "full"})\` prints them._`;
}

/** The `detail` parameter of a tool whose default stays the full report. */
export function detailParam(fullName = 'full') {
  return z
    .enum(['rows', fullName] as [string, ...string[]])
    .optional()
    .describe(
      `"rows": one verdict row per finding (kind, key, per-rung count, Shape, last-interval Δ, bytes, known family, owner), the explanations left out: a fraction of the size. "${fullName}" (default): the full report.`,
    );
}
