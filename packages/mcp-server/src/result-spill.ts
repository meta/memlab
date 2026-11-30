/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Full results that were too large to print. `memlab_eval` and
 * `memlab_eval_across` print a summary of an over-budget result and write the
 * whole value here, so the caller reads the rest from the file instead of
 * re-running the code with a larger budget.
 */

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Larger values are not written: a file nobody can open in one read. */
const MAX_SPILL_BYTES = 256 * 1024 * 1024;

/** `$MEMLAB_STATE_DIR/results`, default `~/.memlab/results`. */
export function resultsDir(): string {
  const base =
    process.env.MEMLAB_STATE_DIR ?? path.join(os.homedir(), '.memlab');
  return path.join(base, 'results');
}

let pruned = false;

/** Drop files older than a week, once per process. */
function pruneOnce(dir: string): void {
  if (pruned) return;
  pruned = true;
  const now = Date.now();
  try {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      try {
        if (now - fs.statSync(p).mtimeMs > MAX_AGE_MS) fs.rmSync(p);
      } catch {
        // Raced with another process; nothing to do.
      }
    }
  } catch {
    // No directory yet.
  }
}

export type SpillOutcome = {path: string; bytes: number} | {error: string};

/**
 * Write `value` as JSON to a new file under `resultsDir()`, named
 * `<time>-<label>-<hash>.json`. Never throws: a result that cannot be written
 * is still printed, so the failure is returned as text for the footer.
 */
export function spillResult(label: string, value: unknown): SpillOutcome {
  let text: string;
  try {
    text = JSON.stringify(value) ?? 'null';
  } catch (e) {
    return {error: `not serializable (${(e as Error).message})`};
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_SPILL_BYTES) {
    return {error: `${Math.round(bytes / 1048576)} MB, over the 256 MB cap`};
  }
  const dir = resultsDir();
  try {
    // Heap strings (URLs, tokens, user text): readable by this user only.
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    fs.chmodSync(dir, 0o700);
    pruneOnce(dir);
    const hash = crypto.createHash('sha1').update(text).digest('hex');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(
      dir,
      `${stamp}-${label.replace(/[^\w-]/g, '_')}-${hash.slice(0, 8)}.json`,
    );
    fs.writeFileSync(file, text, {mode: 0o600});
    return {path: file, bytes};
  } catch (e) {
    return {error: (e as Error).message};
  }
}
