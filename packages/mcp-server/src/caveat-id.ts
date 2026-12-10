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
 * Counts in a caveat (scanned 12/40, 3 prop(s)) vary per round; the text does
 * not. Digits inside a name (`web_memlab_fixes_4`) are kept: a new prop is a
 * new caveat.
 */
export function caveatKey(caveat: string): string {
  return caveat.replace(/(?<![A-Za-z0-9_])\d+(\.\d+)?/g, '#');
}

/**
 * A short, stable id for a caveat, the same in every round of a sweep: an
 * unchanged caveat is referenced by it after the first round, not reprinted.
 */
export function caveatId(caveat: string): string {
  return crypto
    .createHash('sha1')
    .update(caveatKey(caveat))
    .digest('hex')
    .slice(0, 6);
}

/**
 * A condition of the whole round's measurement (the page, account or session
 * was in one state at every rung), not of one counter or step: every figure
 * of the round is read with it. Marked by an `ENV:` prefix, or worded as
 * spanning the round (`throughout`, `throughout the measured rungs`, but not
 * `throughout rung 3`, `throughout rungs 2-4`, `throughout rungs two to four`,
 * `throughout the later rungs` or `throughout the final measured rungs`).
 */
const UNIT = '(rung|step|cycle|interval|pass|segment|scenario)';
const UNITS = '(rungs|steps|cycles|intervals|passes|segments|scenarios)';
const NUMBER_WORD =
  '(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';
const NUMBER = `(\\d|${NUMBER_WORD}\\b)`;
const SUBSET = `((first|last|later|latter|final|early|earlier|initial|middle|remaining|odd|even|other|some|few|several|\\d+|${NUMBER_WORD})\\s+)+`;
const STEP_SCOPED = `\\s+(the\\s+)?(?!(every|all|each)\\b)(([\\w-]+\\s+)?${UNIT}\\b|${SUBSET}([\\w-]+\\s+)?${UNITS}\\b|([\\w-]+\\s+)?${UNITS}\\s+${NUMBER})`;
const ENVIRONMENT_CAVEAT_RE = new RegExp(
  `^(env|environment)\\s*:|\\b(at|on|in) every (driven |measured )?rung\\b|\\bthroughout\\b(?!${STEP_SCOPED})|\\b(the )?(whole|entire) (round|session)\\b|\\ball round\\b`,
  'i',
);

export function isEnvironmentCaveat(caveat: string): boolean {
  return ENVIRONMENT_CAVEAT_RE.test(caveat);
}

/** `#a1b2c3 DEAD PROP: web_x is read by no…`: a caveat by id, cut short. */
export function caveatRef(caveat: string, width = 70): string {
  const text =
    caveat.length > width ? `${caveat.slice(0, width - 1)}…` : caveat;
  return `\`#${caveatId(caveat)}\` ${text}`;
}

/**
 * Caveats already printed for a sweep, so each is shown once per sweep.
 * `{[sweep dir]: {[caveat key]: first round}}` under MEMLAB_STATE_DIR.
 * One sweep repeated the same 7 lines (DEAD PROP x5, absent ABProps, the
 * served-JS scan) in every round's digest.
 */
const CAVEAT_LEDGER_MAX_SWEEPS = 50;

function caveatLedgerFile(): string {
  return path.join(
    process.env.MEMLAB_STATE_DIR ?? path.join(os.homedir(), '.memlab'),
    'battery-caveats.json',
  );
}

export function splitRepeatedCaveats(
  runDir: string,
  caveats: string[],
  // Match the text as is, figures included; a caveat matches with its
  // numbers masked.
  exact = false,
): {
  fresh: string[];
  repeated: number;
  since: string | null;
  repeatedIds: string[];
  /** The repeated ids by the round each was first shown in, oldest first. */
  repeatedByRound: Array<{round: string; ids: string[]}>;
} {
  const keyOf = exact ? (c: string) => c : caveatKey;
  const self = path.resolve(runDir.replace(/\/$/, ''));
  const sweep = path.dirname(self);
  const round = path.basename(self);
  const file = caveatLedgerFile();
  let ledger: Record<string, Record<string, string>> = {};
  try {
    ledger = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof ledger;
  } catch {
    ledger = {};
  }
  const seen = ledger[sweep] ?? {};
  const fresh: string[] = [];
  const repeatedIds: string[] = [];
  const byRound = new Map<string, string[]>();
  let repeated = 0;
  let since: string | null = null;
  for (const c of caveats) {
    const first = seen[keyOf(c)];
    // Re-analysing the same round shows its caveats again.
    if (first != null && first !== round) {
      repeated++;
      repeatedIds.push(`#${caveatId(c)}`);
      byRound.set(first, [...(byRound.get(first) ?? []), `#${caveatId(c)}`]);
      if (
        since === null ||
        first.localeCompare(since, undefined, {numeric: true}) < 0
      ) {
        since = first;
      }
    } else {
      fresh.push(c);
      seen[keyOf(c)] = round;
    }
  }
  // Re-inserted last, so the oldest sweeps are the ones dropped.
  delete ledger[sweep];
  ledger[sweep] = seen;
  const sweeps = Object.keys(ledger);
  for (const old of sweeps.slice(0, -CAVEAT_LEDGER_MAX_SWEEPS)) {
    delete ledger[old];
  }
  try {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(ledger));
    fs.renameSync(tmp, file);
  } catch {
    // Best effort: a digest that repeats caveats is still correct.
  }
  const repeatedByRound = [...byRound.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], undefined, {numeric: true}))
    .map(([r, ids]) => ({round: r, ids}));
  return {fresh, repeated, since, repeatedIds, repeatedByRound};
}

/**
 * A caveat about the app preset's gating on this build, not about the round
 * (a dead, absent, inert or unserved prop): the same in every round of a
 * sweep that uses the preset, so shown once per sweep.
 */
export function isPresetGatingCaveat(caveat: string): boolean {
  return (
    /^DEAD PROP: /.test(caveat) ||
    /^\d+ ABProp\(s\) absent from this build's registry/.test(caveat) ||
    /^\d+ gating prop\(s\) (found dead or absent on this build|are INERT|read back correctly but do NOT appear)/.test(
      caveat,
    ) ||
    caveat.startsWith(
      'prod-like build: a gating prop the app reads only at startup',
    )
  );
}
