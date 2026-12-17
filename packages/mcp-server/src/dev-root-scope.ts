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
 * A round's run.json `dev_roots` (node-name regexes of the app's own
 * dev-only objects), in force for one call that reads that round.
 *
 * Only the tools the battery passed `dev_roots` to used them, so the leak
 * gate (`memlab_verdict_table`) and the leak report judged a population held
 * by a declared dev root as production. The guardrail opens a scope with the
 * round's patterns for every call that names a round, and the dev cut reads
 * them from there unless the call passes its own `dev_roots`.
 */

import {AsyncLocalStorage} from 'node:async_hooks';
import {loadRunManifest} from './run-manifest.js';
import {resolveRoundDir} from './round-index.js';

const scope = new AsyncLocalStorage<readonly string[]>();

/** Run `fn` with `roots` as the round's dev roots; unchanged when empty. */
export function withRunDevRoots<T>(
  roots: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  return roots.length > 0 ? scope.run(roots, fn) : fn();
}

/** The dev roots of the round the current call reads, if any. */
export function scopedDevRoots(): readonly string[] | undefined {
  return scope.getStore();
}

/**
 * The valid `dev_roots` of the round a call's `run_dir` (else `round`)
 * names; none when it names no readable round. A pattern that is not a
 * regex is left out here: the tools that take `dev_roots` refuse it.
 */
export function runDevRootsOf(params: unknown): string[] {
  if (params == null || typeof params !== 'object') return [];
  const p = params as {run_dir?: unknown; round?: unknown};
  const ref = [p.run_dir, p.round].find(
    r => typeof r === 'string' && r !== '',
  ) as string | undefined;
  if (ref == null) return [];
  try {
    return loadRunManifest(resolveRoundDir(ref)).devRoots.filter(r => {
      try {
        new RegExp(r);
        return true;
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}
