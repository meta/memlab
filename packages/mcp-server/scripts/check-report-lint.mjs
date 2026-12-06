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
 * `memlab_report_lint` (tools/report-lint.ts): a markdown report's claims
 * (a population in backticks and a classification on its line, or under a
 * heading that names it) are recomputed with the leak gate on the ladder, and
 * every contradiction is flagged.
 *
 *   npm run build-pkg && node scripts/check-report-lint.mjs
 *
 * Runs against the BUILT dist/, on a ladder of four real V8 heap snapshots
 * of this process plus a settle rung: one class grows at a steady rate, one
 * arrives in one step and stays flat.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'report-lint.js'))) {
  console.error('check-report-lint: dist/tools/report-lint.js is missing.');
  process.exit(1);
}
const {parseReportClaims, registerReportLint} = await import(
  pathToFileURL(path.join(dist, 'tools', 'report-lint.js')).href
);
const {z} = await import('zod');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-lint-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class LintLeakFixture {}
class LintStepFixture {}
class LintHolderFixture {
  constructor() {
    this.items = [];
  }
}
const leaks = [];
const steps = [];
const holder = new LintHolderFixture();
globalThis.__reportLintFixture = {leaks, steps, holder};
const rungs = [];
for (let i = 0; i < 4; i++) {
  if (i > 0) for (let k = 0; k < 40; k++) leaks.push(new LintLeakFixture());
  if (i > 0) for (let k = 0; k < 25; k++) holder.items.push({i, k});
  if (i === 1) for (let k = 0; k < 200; k++) steps.push(new LintStepFixture());
  rungs.push(
    v8.writeHeapSnapshot(path.join(dir, `rung_0${i}_c${i * 10}.heapsnapshot`)),
  );
}
const settle = v8.writeHeapSnapshot(
  path.join(dir, 'rung_99_settle.heapsnapshot'),
);

const missing = ['NoSuch', 'Lint', 'Fixture'].join('');
const report = path.join(dir, 'REPORT.md');
fs.writeFileSync(
  report,
  [
    '# Findings',
    '',
    '### `LintLeakFixture`',
    '',
    'A production leak: forty more per interval, held at settle.',
    '',
    '- `LintStepFixture` is unbounded and keeps growing.',
    '- `LintLeakFixture` is dev-only (a devtools artifact).',
    '- `LintStepFixture` is a one-time fill, bounded.',
    // Built here, after the rungs were taken, so no rung holds the name.
    `- \`${missing}\` is a production leak.`,
    '- `LintLeakFixture` is not a leak.',
    '',
    '```',
    '`LintStepFixture` production leak (inside a code block: ignored)',
    '```',
  ].join('\n'),
);

test('parseReportClaims: inline keys, heading keys, negation, code fences', () => {
  const claims = parseReportClaims(fs.readFileSync(report, 'utf8'));
  assert.deepEqual(
    claims.map(c => [c.line, c.key, c.claims]),
    [
      [5, 'LintLeakFixture', ['leak']],
      [7, 'LintStepFixture', ['unbounded']],
      [8, 'LintLeakFixture', ['dev-only']],
      [9, 'LintStepFixture', ['bounded']],
      [10, missing, ['leak']],
      [11, 'LintLeakFixture', ['not-leak']],
    ],
  );
  assert.deepEqual(
    parseReportClaims('Plain text with `Foo` and nothing else.'),
    [],
  );
});

test('parseReportClaims: verdict words in backticks are not populations', () => {
  const claims = parseReportClaims(
    [
      '- `Foo` is unbounded: Shape `linear`, gate `PASS`.',
      '- `Bar` is bounded (`step→flat`, FAIL `one-time`, owner `production`).',
    ].join('\n'),
  );
  assert.deepEqual(
    claims.map(c => [c.key, c.claims]),
    [
      ['Foo', ['unbounded']],
      ['Bar', ['bounded']],
    ],
  );
});

test('parseReportClaims: a negated claim is not the positive claim', () => {
  const of = line => parseReportClaims(line).map(c => c.claims);
  assert.deepEqual(of('`Foo` shows no production leak.'), [['not-leak']]);
  assert.deepEqual(of('`Foo` is not a confirmed leak.'), [['not-leak']]);
  assert.deepEqual(of("`Foo` isn't a real leak."), [['not-leak']]);
  assert.deepEqual(of('`Foo` is not unbounded.'), []);
  assert.deepEqual(of('`Foo` is not dev-only.'), []);
  assert.deepEqual(of('`Foo` is a production leak.'), [['leak']]);
});

test('parseReportClaims: any words between a negation and "leak", and a negated devtools artifact', () => {
  const of = line => parseReportClaims(line).map(c => c.claims);
  assert.deepEqual(of('`Foo` is not a memory leak.'), [['not-leak']]);
  assert.deepEqual(of('`Foo` is not an unbounded leak.'), [['not-leak']]);
  assert.deepEqual(of('`Foo` is not an unbounded production leak.'), [
    ['not-leak'],
  ]);
  assert.deepEqual(of('`Foo` is not leaking.'), [['not-leak']]);
  assert.deepEqual(of('`Foo` is not a devtools artifact.'), []);
  assert.deepEqual(of('`Foo` is a devtools artifact.'), [['dev-only']]);
  assert.deepEqual(of('`Foo` is a production memory leak.'), [['leak']]);
  assert.deepEqual(of('`Foo` is not only a real leak.'), [['leak']]);
  assert.deepEqual(of('No doubt `Foo` is a real leak.'), [['leak']]);
});

test('parseReportClaims: negated leak and dev-artifact phrasings state no positive claim', () => {
  const of = line => parseReportClaims(line).map(c => c.claims);
  assert.deepEqual(of('`Foo` is not a dev artifact.'), []);
  assert.deepEqual(of('`Foo` shows no unbounded leak.'), [['not-leak']]);
  assert.deepEqual(of('`Foo` has no memory leak.'), [['not-leak']]);
  assert.deepEqual(of("`Foo` and `Bar` aren't leaks."), [
    ['not-leak'],
    ['not-leak'],
  ]);
  assert.deepEqual(of('`Foo` is bounded, nor a production leak.'), [
    ['not-leak', 'bounded'],
  ]);
});

test('parseReportClaims: a negation that belongs to an earlier verb is not a not-leak claim', () => {
  const of = line => parseReportClaims(line).map(c => c.claims);
  assert.deepEqual(of('`Foo` is never removed and leaks.'), []);
  assert.deepEqual(of('The cache `Foo` is not bounded and leaks.'), []);
  assert.deepEqual(of('`Foo` is not freed, so it leaks.'), []);
  assert.deepEqual(of('`Foo` is not cleared but leaks.'), []);
  assert.deepEqual(of('`Foo` is never removed and is a production leak.'), [
    ['leak'],
  ]);
  assert.deepEqual(of('`Foo` is not a memory leak.'), [['not-leak']]);
  assert.deepEqual(of('`Foo` is never freed -- leaks.'), []);
  assert.deepEqual(of('`Foo` is never freed - leaks.'), []);
  assert.deepEqual(of('`Foo` is never freed-- leaks.'), []);
  assert.deepEqual(of('`Foo` is never freed- leaks.'), []);
  assert.deepEqual(of('`Foo` is not a -- leak.'), []);
});

test('parseReportClaims: a hyphenated modifier that starts with a stop word keeps the negation', () => {
  const of = line => parseReportClaims(line).map(c => c.claims);
  assert.deepEqual(of('`Foo` is not a so-called leak.'), [['not-leak']]);
  assert.deepEqual(of('`Foo` is not a still-growing leak.'), [['not-leak']]);
  assert.deepEqual(of('`Foo` is not an as-yet-unbounded leak.'), [
    ['not-leak'],
  ]);
  assert.deepEqual(of('`Foo` is not freed, so leaks.'), []);
});

test('each claim is recomputed with the leak gate and contradictions are flagged', async () => {
  let shape;
  let handler;
  registerReportLint({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const res = await handler(
    z.object(shape).parse({path: report, paths: [...rungs, settle]}),
    {},
  );
  const text = res.content.map(c => c.text).join('\n');
  const rows = res.structuredContent.rows;
  const at = line => rows.find(r => r.line === line);
  assert.equal(at(5).verdict, 'ok', text);
  assert.equal(at(5).gate, 'PASS', text);
  assert.equal(at(7).verdict, 'contradiction', text);
  assert.match(
    at(7).why.join(' '),
    /claims unbounded, but the last-interval Δ is 0/,
    text,
  );
  assert.equal(at(8).verdict, 'contradiction', text);
  assert.match(
    at(8).why.join(' '),
    /claims dev-only, but a production path survives the dev cut/,
    text,
  );
  assert.equal(at(9).verdict, 'ok', text);
  assert.equal(at(10).verdict, 'not-found', text);
  assert.equal(at(11).verdict, 'contradiction', text);
  assert.match(
    at(11).why.join(' '),
    /claims not a leak, but the leak gate PASSes/,
    text,
  );
  assert.match(
    text,
    /## Report lint: 6 claim\(s\), 3 contradiction\(s\), 1 not on the ladder/,
  );
  assert.match(
    text,
    /\*\*Fix before filing:\*\* line 7 `LintStepFixture`, line 8 `LintLeakFixture`, line 11 `LintLeakFixture`/,
  );
});

const lintOf = async (body, name) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  let shape;
  let handler;
  registerReportLint({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const res = await handler(
    z.object(shape).parse({path: file, paths: [...rungs, settle]}),
    {},
  );
  return {res, text: res.content.map(c => c.text).join('\n')};
};

test('a key that matches several populations is judged as the gate judges it', async () => {
  const {res, text} = await lintOf(
    [
      '# Report',
      '',
      '- `Lint` is a production leak.',
      '- `Lint` is not a leak.',
    ].join('\n'),
    'AMBIGUOUS.md',
  );
  const rows = res.structuredContent.rows;
  assert.equal(rows.length, 2, text);
  for (const r of rows) {
    assert.equal(r.verdict, 'ambiguous', text);
    assert.match(r.why.join(' '), /matches \d+ populations/, text);
    // No one population's reading stands in for the claim.
    assert.deepEqual(
      [r.matched, r.shape, r.last_delta, r.owner_kind, r.gate],
      [null, null, null, null, null],
      text,
    );
  }
  assert.doesNotMatch(text, /gate PASS[^\n]*AMBIGUOUS/, text);
  assert.match(text, /\| AMBIGUOUS \|/, text);
  assert.match(text, /2 ambiguous/, text);
});

test('a dotted population named without backticks is checked', async () => {
  assert.deepEqual(
    parseReportClaims(
      'LintHolderFixture.items is an unbounded production leak.',
    ).map(c => [c.key, c.claims, c.bare]),
    [['LintHolderFixture.items', ['unbounded', 'leak'], true]],
  );
  const {res, text} = await lintOf(
    [
      '# Report',
      '',
      'LintHolderFixture.items is an unbounded production leak.',
      'Some.Thing is a leak too, but no verdict row has that name.',
      'The cache is bounded.',
    ].join('\n'),
    'BARE.md',
  );
  const rows = res.structuredContent.rows;
  assert.equal(rows.length, 1, text);
  assert.equal(rows[0].key, 'LintHolderFixture.items');
  assert.equal(rows[0].gate, 'PASS', text);
  assert.equal(rows[0].verdict, 'ok', text);
  assert.deepEqual(res.structuredContent.unchecked_lines, [5]);
  assert.match(
    text,
    /1 line\(s\) state a classification but name no population, so they were NOT checked\*\* \(line 5\)/,
  );
});

test('a heading name written without backticks that no row has is prose for the lines under it', async () => {
  const md = ['## Notes on React.memo', '', 'The cache is bounded.'].join('\n');
  assert.deepEqual(
    parseReportClaims(md).map(c => [c.key, c.claims, c.bare]),
    [['React.memo', ['bounded'], true]],
  );
  const {res, text} = await lintOf(md, 'HEADING.md');
  assert.equal(res.structuredContent.claims, 0, text);
  assert.match(text, /^## Report lint: NOTHING WAS CHECKED/);
  assert.deepEqual(res.structuredContent.unchecked_lines, [3]);
  // A heading name a verdict row has is still checked under it.
  const named = await lintOf(
    ['## LintHolderFixture.items', '', 'An unbounded production leak.'].join(
      '\n',
    ),
    'HEADING-ROW.md',
  );
  const rows = named.res.structuredContent.rows;
  assert.equal(rows.length, 1, named.text);
  assert.equal(rows[0].key, 'LintHolderFixture.items');
  assert.deepEqual(named.res.structuredContent.unchecked_lines, []);
});

test('a report with no named claim says nothing was checked', async () => {
  const {res, text} = await lintOf(
    'The heap is a production leak, and the store is unbounded.\n',
    'NONE.md',
  );
  assert.equal(res.structuredContent.claims, 0);
  assert.match(text, /^## Report lint: NOTHING WAS CHECKED/);
  assert.match(text, /wrap each population name in backticks/);
  assert.deepEqual(res.structuredContent.unchecked_lines, [1]);
});
