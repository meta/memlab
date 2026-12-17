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
import fs from 'fs';
import path from 'path';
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
  return runDevRoots(params).roots;
}

/**
 * `runDevRootsOf`, with a note when the named round has a run.json whose
 * `dev_roots` could not all be applied: the file did not load, or a
 * pattern is not a regex. Null when there is nothing to say, including a
 * round with no run.json at all (the tool reading the round reports that).
 */
export function runDevRoots(params: unknown): {
  roots: string[];
  note: string | null;
} {
  const none = {roots: [], note: null};
  if (params == null || typeof params !== 'object') return none;
  const p = params as {run_dir?: unknown; round?: unknown};
  const ref = [p.run_dir, p.round].find(
    r => typeof r === 'string' && r !== '',
  ) as string | undefined;
  if (ref == null) return none;
  let dir: string;
  try {
    dir = resolveRoundDir(ref);
  } catch {
    return none;
  }
  const file = dir.endsWith('.json') ? dir : path.join(dir, 'run.json');
  if (!fs.existsSync(file)) return none;
  let declared: string[];
  try {
    declared = loadRunManifest(dir).devRoots;
  } catch (e: unknown) {
    return {
      roots: [],
      note: `The round's run.json \`dev_roots\` were not applied (${e instanceof Error ? e.message : String(e)}): a population only a dev root holds may read as production.`,
    };
  }
  const roots: string[] = [];
  const bad: string[] = [];
  for (const r of declared) {
    try {
      new RegExp(r);
      roots.push(r);
    } catch {
      bad.push(r);
    }
  }
  return {
    roots,
    note:
      bad.length > 0
        ? `The round's run.json \`dev_roots\` ${bad.map(b => JSON.stringify(b)).join(', ')} ${bad.length === 1 ? 'is not a regex and was' : 'are not regexes and were'} left out: what only they hold may read as production.`
        : null,
  };
}

type TextResult = {
  content?: Array<{type: string; text?: string}>;
  isError?: boolean;
};

/**
 * `result` with `note` added to its first text block: as a `dev_roots_note`
 * field of a JSON object reply, as a text block after any other JSON reply,
 * else as a line above Markdown.
 */
export function withDevRootsNote(
  result: unknown,
  note: string | null,
): unknown {
  const r = result as TextResult;
  if (note == null || !Array.isArray(r?.content)) return result;
  const first = r.content.find(
    c => c.type === 'text' && typeof c.text === 'string',
  );
  if (first == null || first.text == null) return result;
  try {
    const json = JSON.parse(first.text) as unknown;
    if (json != null && typeof json === 'object' && !Array.isArray(json)) {
      first.text = JSON.stringify({dev_roots_note: note, ...json});
    } else {
      r.content.splice(r.content.indexOf(first) + 1, 0, {
        type: 'text',
        text: note,
      });
    }
    return result;
  } catch {
    // Markdown.
  }
  first.text = `${note}\n\n${first.text}`;
  return result;
}
