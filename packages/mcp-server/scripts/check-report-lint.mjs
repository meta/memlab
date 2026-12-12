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

// ---------------------------------------------------------------------------
// Numeric claims against one or two snapshots (`text`, `file_path`,
// `before` / `after`).
// ---------------------------------------------------------------------------

const {storeFixtureRows, writeTinySnapshot} =
  await import('./fixtures/tiny-heap.mjs');
const {extractNumericClaims, checkNumericClaim, measureSnapshot, resolveClass} =
  await import(
    pathToFileURL(path.join(dist, 'tools', 'report-claims.js')).href
  );
const {beginAnalysisBudget, endAnalysisBudget} = await import(
  pathToFileURL(path.join(dist, 'analysis-budget.js')).href
);

const MB = 1024 * 1024;

// before: 4 items + a 20 MB buffer; after: 10 items + a 9 MB detached tree.
// The heap SHRINKS by exactly 5 MB while the items grow by 6 MB.
const beforeSnap = writeTinySnapshot(
  path.join(dir, 'claims_before.heapsnapshot'),
  storeFixtureRows({items: 4, buffer: true, detached: false}),
);
const afterSnap = writeTinySnapshot(
  path.join(dir, 'claims_after.heapsnapshot'),
  storeFixtureRows({items: 10, buffer: false, detached: true}),
);

async function lintText(args) {
  let shape;
  let handler;
  registerReportLint({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const res = await handler(z.object(shape).parse(args), {});
  return {res, text: res.content.map(c => c.text).join('\n')};
}

test('numeric claims: the patterns read, and what is not a claim', () => {
  const of = md =>
    extractNumericClaims(md, n => n === 'FiberNode').map(c => [
      c.kind,
      c.subject,
      c.direction ?? null,
      c.bytes ?? c.count ?? null,
    ]);
  assert.deepEqual(of('These are growing leaks.'), [
    ['heap-change', 'heap', 'up', null],
  ]);
  assert.deepEqual(of('heap_grew=no'), [
    ['heap-change', 'heap', 'not-up', null],
  ]);
  assert.deepEqual(of('The heap grew by 12 MB.'), [
    ['heap-change', 'heap', 'up', 12 * MB],
  ]);
  assert.deepEqual(of('The JS heap is 120 MB.'), [
    ['heap-total', 'heap', null, 120 * MB],
  ]);
  assert.deepEqual(of('`Foo` has 12,345 instances, 3.5 MB self.'), [
    ['class-count', 'Foo', null, 12345],
    ['class-bytes', 'Foo', null, 3.5 * MB],
  ]);
  assert.deepEqual(of('FiberNode ×68K'), [
    ['class-count', 'FiberNode', null, 68000],
  ]);
  assert.deepEqual(of('`Foo` grew by +2 MB.'), [
    ['class-change', 'Foo', 'up', 2 * MB],
  ]);
  assert.deepEqual(of('`Foo` grows every cycle.'), [
    ['class-change', 'Foo', 'up', null],
  ]);
  // A per-cycle rate is not a change between two snapshots.
  assert.deepEqual(of('`Foo` grows by ~2 KB per cycle.'), [
    ['class-change', 'Foo', 'up', null],
  ]);
  assert.deepEqual(of('659 detached DOM subtrees (~63 MB).'), [
    ['detached-count', 'detached DOM', null, 659],
    ['detached-bytes', 'detached DOM', null, 63 * MB],
  ]);
  // Not claims: a saving, a rank, a tool name, prose.
  assert.deepEqual(of('Interning `Foo` would save 3 MB.'), []);
  assert.deepEqual(of('The top 30 objects are listed below.'), []);
  assert.deepEqual(of('Run `memlab_detached_dom` with 5 MB.'), []);
  assert.deepEqual(of('Object pooling is a good idea.'), []);
  assert.deepEqual(of('```\nThe heap grew by 12 MB.\n```'), []);
});

test('numeric claims: a table row is read under its header', () => {
  const claims = extractNumericClaims(
    [
      '| Class | Count | Self | Δ bytes |',
      '| --- | ---: | ---: | ---: |',
      '| `Foo` | 10 | 12 MB | +2 MB |',
    ].join('\n'),
  );
  assert.deepEqual(
    claims.map(c => [c.kind, c.subject, c.bytes ?? c.count, c.line]),
    [
      ['class-count', 'Foo', 10, 3],
      ['class-bytes', 'Foo', 12 * MB, 3],
      ['class-change', 'Foo', 2 * MB, 3],
    ],
  );
});

test('numeric claims: negations, heap phrases, separators and table units are not misread', () => {
  const of = md =>
    extractNumericClaims(md).map(c => [
      c.kind,
      c.subject,
      c.direction ?? null,
      c.bytes ?? null,
      c.count ?? null,
    ]);
  const table = (h, cell) =>
    of(
      [`| Class | ${h} |`, '| --- | ---: |', `| \`Foo\` | ${cell} |`].join(
        '\n',
      ),
    );
  // A negated direction is not the opposite claim.
  assert.deepEqual(of('The heap did not shrink.'), []);
  assert.deepEqual(of("The heap hasn't grown."), [
    ['heap-change', 'heap', 'not-up', null, null],
  ]);
  assert.deepEqual(of('This is not a growing leak.'), []);
  assert.deepEqual(of("It isn't a growing leak."), []);
  assert.deepEqual(of('`Foo` did not shrink.'), []);
  // "did not grow" in any spelling is satisfied by a shrink; "did not
  // change" is flat.
  for (const s of [
    'The heap did not grow.',
    "The heap didn't grow.",
    'The heap didn’t grow.',
    'The heap does not grow.',
  ]) {
    assert.deepEqual(of(s), [['heap-change', 'heap', 'not-up', null, null]], s);
  }
  // Without an auxiliary too: "not growing" and "no growth" allow a shrink.
  for (const s of [
    'The heap shows no growth.',
    'No net growth in the heap.',
    'Heap: not growing.',
  ]) {
    assert.deepEqual(of(s), [['heap-change', 'heap', 'not-up', null, null]], s);
  }
  assert.deepEqual(of('The heap did not change.'), [
    ['heap-change', 'heap', 'flat', null, null],
  ]);
  assert.deepEqual(of('The heap didn’t change.'), [
    ['heap-change', 'heap', 'flat', null, null],
  ]);
  // "of the heap" / "Total size" next to a class is the class's figure.
  assert.deepEqual(of('`Foo` retains 40% of the heap: 12 MB.'), [
    ['class-bytes', 'Foo', null, 12 * MB, null],
  ]);
  assert.deepEqual(table('Total size', '12 MB'), [
    ['class-bytes', 'Foo', null, 12 * MB, null],
  ]);
  // A separator dash is not a sign.
  assert.deepEqual(of('`Foo` - 12 MB self'), [
    ['class-bytes', 'Foo', null, 12 * MB, null],
  ]);
  // A count is the number right before its noun, not an earlier one.
  assert.deepEqual(of('Across 3 runs 600 `Foo` objects remain.'), [
    ['class-count', 'Foo', null, null, 600],
  ]);
  // `heap_grew=yes|no` in backticks, as the tool documents it.
  assert.deepEqual(of('Summary: `heap_grew=yes`.'), [
    ['heap-change', 'heap', 'up', null, null],
  ]);
  // The header's unit applies to a plain cell; a delta with no unit and no
  // count word in its header is not read.
  assert.deepEqual(table('Self (bytes)', '12,582,912'), [
    ['class-bytes', 'Foo', null, 12 * MB, null],
  ]);
  assert.deepEqual(table('Δ self (bytes)', '+2048'), [
    ['class-change', 'Foo', 'up', 2048, null],
  ]);
  assert.deepEqual(table('Δ count', '+20'), [
    ['class-change', 'Foo', 'up', null, 20],
  ]);
  assert.deepEqual(table('Δ self', '+2048'), []);
  // A saving is not a measurement, for detached DOM too.
  assert.deepEqual(of('Freeing the detached subtrees would save 9 MB.'), []);
  // A later heap phrase still makes the heap a subject.
  assert.deepEqual(
    of('`Foo` is 40% of the heap, and the heap grew by 20 MB.'),
    [['heap-change', 'heap', 'up', 20 * MB, null]],
  );
  // The "s" of a contraction is not a snapshot label.
  assert.deepEqual(of("`Foo` is large: it's 12 MB."), [
    ['class-bytes', 'Foo', null, 12 * MB, null],
  ]);
  assert.deepEqual(of('Snapshot s 3 MB'), []);
});

test('numeric claims: a `Detached <Class>` name is that class, not the detached-DOM total', () => {
  const isClass = n => n === 'Detached HTMLDivElement';
  const of = md =>
    extractNumericClaims(md, isClass).map(c => [
      c.kind,
      c.subject,
      c.count ?? c.bytes ?? null,
    ]);
  assert.deepEqual(of('Detached HTMLDivElement: 500 nodes'), [
    ['class-count', 'Detached HTMLDivElement', 500],
  ]);
  assert.deepEqual(of('Detached HTMLDivElement ×500, of 659 detached nodes'), [
    ['class-count', 'Detached HTMLDivElement', 500],
    ['detached-count', 'detached DOM', 659],
  ]);
  // A name the snapshot does not have stays a detached-DOM figure.
  assert.deepEqual(of('Detached HTMLSpanElement: 40 nodes'), [
    ['detached-count', 'detached DOM', 40],
  ]);
});

test('numeric claims: a class name is resolved without a scan per lookup', () => {
  class CountingMap extends Map {
    scans = 0;
    keys() {
      this.scans++;
      return super.keys();
    }
    entries() {
      this.scans++;
      return super.entries();
    }
    [Symbol.iterator]() {
      this.scans++;
      return super[Symbol.iterator]();
    }
  }
  const classes = new CountingMap([
    ['Foo', 1],
    ['FOO', 2],
    ['system / Context', 3],
  ]);
  for (let i = 0; i < 50; i++) {
    assert.equal(resolveClass(`NoSuchClass${i}`, classes), null);
  }
  assert.equal(resolveClass('foo', classes), 'Foo');
  assert.equal(resolveClass('Context', classes), 'system / Context');
  assert.ok(classes.scans <= 1, `scanned the classes ${classes.scans} times`);
});

test('numeric claims: a retained-size scan past its budget leaves the claim unverifiable', () => {
  const classes = new Map([['Foo', {count: 2, self: 64}]]);
  const nodes = {
    forEach(cb) {
      for (let i = 0; i < 40_000; i++) cb({name: 'Foo', id: 10 + i});
    },
  };
  const claims = extractNumericClaims('`Foo` retains 12 MB.');
  assert.equal(claims[0].measure, 'retained');
  beginAnalysisBudget(1);
  const t0 = Date.now();
  while (Date.now() - t0 < 5) {
    // let the 1 ms budget run out
  }
  let facts;
  try {
    facts = measureSnapshot({nodes}, 'after', {classes, total: 64}, claims, {
      retained: true,
    });
  } finally {
    endAnalysisBudget();
  }
  assert.match(facts.retainedSkipped, /budget/);
  const checked = checkNumericClaim(claims[0], facts, null);
  assert.equal(checked.verdict, 'unverifiable');
  assert.match(checked.why, /budget/);
});

test('numeric claims: a retained scan cut on one of two snapshots leaves the claim unverifiable', () => {
  const cut = 'the retained-size scan ran past its budget (raise `timeout_ms`)';
  const facts = (label, retained, skipped) => ({
    label,
    total: 100 * MB,
    classes: new Map([['Foo', {count: 2, self: 64}]]),
    retained: new Map(retained),
    detached: null,
    ...(skipped != null ? {retainedSkipped: skipped} : {}),
  });
  const [claim] = extractNumericClaims('`Foo` retains 12 MB.');
  const measured = facts('m', [['Foo', 5 * MB]]);
  for (const [after, before] of [
    [facts('b', [], cut), measured],
    [measured, facts('a', [], cut)],
  ]) {
    const checked = checkNumericClaim(claim, after, before);
    assert.equal(checked.verdict, 'unverifiable', JSON.stringify(checked));
    assert.match(checked.why, /budget/);
  }
  assert.equal(checkNumericClaim(claim, measured, measured).verdict, 'refuted');
});

test('numeric claims: verdicts against synthetic measurements', () => {
  const facts = (label, total, classes, detached = null) => ({
    label,
    total,
    classes: new Map(Object.entries(classes)),
    retained: new Map(),
    detached,
  });
  const before = facts('a', 100 * MB, {Foo: {count: 10, self: 10 * MB}});
  const after = facts(
    'b',
    95 * MB,
    {Foo: {count: 20, self: 12 * MB}},
    {
      detached: 4,
      pinned: 4,
      naiveSum: 15 * MB,
      dedupedPinned: 9 * MB,
      production: 9 * MB,
      productionCount: 4,
      exact: true,
    },
  );
  const verdict = md =>
    extractNumericClaims(md).map(
      c => checkNumericClaim(c, after, before).verdict,
    );
  // The headline case: a growing leak in a heap that shrank.
  assert.deepEqual(verdict('These are growing leaks.'), ['refuted']);
  assert.deepEqual(verdict('The heap shrank by 5 MB.'), ['confirmed']);
  assert.deepEqual(verdict("The heap hasn't grown."), ['confirmed']);
  assert.deepEqual(verdict("The heap didn't grow."), ['confirmed']);
  assert.deepEqual(verdict('The heap shows no growth.'), ['confirmed']);
  assert.deepEqual(verdict('The heap did not change.'), ['refuted']);
  assert.deepEqual(verdict('This is not a growing leak.'), []);
  assert.deepEqual(verdict('The heap grew from 100 MB to 95 MB.'), ['refuted']);
  assert.deepEqual(verdict('The heap went from 100 MB to 95 MB.'), [
    'confirmed',
  ]);
  assert.deepEqual(verdict('`Foo` grew by 2 MB.'), ['confirmed']);
  assert.deepEqual(verdict('`Foo` grew by 9 MB.'), ['refuted']);
  assert.deepEqual(verdict('`Foo` has 20 instances.'), ['confirmed']);
  assert.deepEqual(verdict('`Bar` has 20 instances.'), ['unverifiable']);
  assert.deepEqual(verdict('Detached DOM totals 9 MB.'), ['confirmed']);
  const naive = extractNumericClaims('Detached DOM totals 15 MB.').map(c =>
    checkNumericClaim(c, after, before),
  );
  assert.equal(naive[0].verdict, 'refuted');
  assert.match(naive[0].why, /per-node sum/);
  // One snapshot: a change is unverifiable, a size is checked.
  const one = md =>
    extractNumericClaims(md).map(
      c => checkNumericClaim(c, after, null).verdict,
    );
  assert.deepEqual(one('`Foo` grows every cycle.'), ['unverifiable']);
  assert.deepEqual(one('These are growing leaks.'), ['unverifiable']);
  assert.deepEqual(one('`Foo` has 20 instances.'), ['confirmed']);
});

test('report says growing leak but the heap shrank: refuted, with the measured number', async () => {
  const {res, text} = await lintText({
    text: [
      '# Findings',
      '',
      'These are growing leaks that will crash the tab.',
      'heap_grew=no, -5 MB overall.',
      '`ItemFixture` grew by 6 MB (+6 objects).',
      '`ItemFixture` has 10 instances, 10 MB self.',
      '`ItemFixture` has 25 instances.',
      'Detached DOM: 15 MB across 4 detached nodes.',
      'Detached DOM retains 9 MB.',
      '',
      '| Class | Count | Self |',
      '| --- | ---: | ---: |',
      '| `ItemFixture` | 10 | 12 MB |',
    ].join('\n'),
    before: beforeSnap,
    after: afterSnap,
  });
  const rows = res.structuredContent.numeric.rows;
  const at = (line, kind) =>
    rows.filter(r => r.line === line && r.kind === kind);
  assert.equal(at(3, 'heap-change')[0].verdict, 'refuted', text);
  assert.match(at(3, 'heap-change')[0].measured, /−5\.0 MB/, text);
  assert.match(at(3, 'heap-change')[0].why, /grew, but it shrank/, text);
  assert.equal(at(4, 'heap-change')[0].verdict, 'confirmed', text);
  assert.deepEqual(
    at(5, 'class-change').map(r => r.verdict),
    ['confirmed', 'confirmed'],
    text,
  );
  assert.equal(at(6, 'class-count')[0].verdict, 'confirmed', text);
  assert.equal(at(6, 'class-bytes')[0].verdict, 'confirmed', text);
  assert.equal(at(7, 'class-count')[0].verdict, 'refuted', text);
  assert.match(at(7, 'class-count')[0].measured, /^10 \(/, text);
  assert.equal(at(8, 'detached-bytes')[0].verdict, 'refuted', text);
  assert.match(at(8, 'detached-bytes')[0].why, /per-node sum/, text);
  assert.equal(at(8, 'detached-count')[0].verdict, 'confirmed', text);
  assert.equal(at(9, 'detached-bytes')[0].verdict, 'confirmed', text);
  assert.equal(at(13, 'class-count')[0].verdict, 'confirmed', text);
  assert.equal(at(13, 'class-bytes')[0].verdict, 'refuted', text);
  assert.match(text, /^## Claim check: \d+ numeric claim\(s\): /);
  assert.match(text, /\*\*Fix before finalizing:\*\* line 3 \(heap change\)/);
  assert.match(text, /_Not checked: retainer paths/);
});

test('one snapshot: a change claim is unverifiable, and nothing found says so', async () => {
  const {res, text} = await lintText({
    text: '`ItemFixture` grows every cycle.\n`ItemFixture` has 10 instances.',
    file_path: afterSnap,
  });
  const rows = res.structuredContent.numeric.rows;
  assert.deepEqual(
    rows.map(r => [r.kind, r.verdict]),
    [
      ['class-change', 'unverifiable'],
      ['class-count', 'confirmed'],
    ],
    text,
  );
  assert.match(text, /a change needs two snapshots/);
  const none = await lintText({
    text: 'The store keeps every item.',
    file_path: afterSnap,
  });
  assert.match(none.text, /^## Claim check: NO NUMERIC CLAIM FOUND/);
  assert.equal(none.res.structuredContent.numeric.claims, 0);
});

test('inputs: text or path, and snapshots or a ladder', async () => {
  const both = await lintText({text: 'x', path: report, file_path: afterSnap});
  assert.match(both.text, /not both/);
  const neither = await lintText({text: 'The heap grew.'});
  assert.match(neither.text, /pass `file_path`/);
  const half = await lintText({text: 'The heap grew.', before: beforeSnap});
  assert.match(half.text, /`before` and `after` go together/);
});
