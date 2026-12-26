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
 * Unit tests for terse-output.ts: the session terse filter and the
 * markdown-to-JSON conversion behind `format: "json"`.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'terse-output.js');
if (!fs.existsSync(built)) {
  console.error(
    'check-terse-output: dist/terse-output.js is missing; build first.',
  );
  process.exit(1);
}
const {terseText, markdownToJson, parseCell, compactMarkdownTable} =
  await import(pathToFileURL(built).href);

const note = `_${'An explanation of how to read the table above. '.repeat(3)}_`;
const prose = 'Plain prose that explains the method in detail. '.repeat(5);
const report = [
  '## Report',
  '',
  '| Class | Δ |',
  '|---|--:|',
  '| Object | +42,008 |',
  '',
  note,
  '',
  prose,
  '',
  `**Settle: 10 HELD / 0 DRAINED** (against rung 99). ${'More detail. '.repeat(12)}`,
  '',
  '- `Object` grew by **627 per chats**.',
  '',
  '**Suggested next steps:**',
  '- `memlab_retainer_trace(1)`',
  '',
  '### How to read this',
  '',
  '- a bullet that only explains',
  '',
  '### Kept',
  '',
  '```js',
  'code();',
  '',
  'more();',
  '```',
].join('\n');

test('terseText keeps tables, verdicts and code, drops notes and next steps', () => {
  const out = terseText(report);
  assert.match(out, /\| Object \| \+42,008 \|/);
  assert.match(out, /627 per chats/);
  assert.match(
    out,
    /\*\*Settle: 10 HELD \/ 0 DRAINED\*\* \(against rung 99\)\.$/m,
  );
  assert.doesNotMatch(out, /More detail/);
  assert.doesNotMatch(out, /An explanation/);
  assert.doesNotMatch(out, /Plain prose/);
  assert.doesNotMatch(out, /Suggested next steps|retainer_trace/);
  assert.doesNotMatch(out, /only explains/);
  assert.match(out, /### Kept\n\n```js\ncode\(\);\n\nmore\(\);\n```/);
});

test('terseText leaves an all-prose answer and JSON alone', () => {
  assert.equal(terseText(prose), prose);
  assert.equal(terseText('{"a": 1}'), '{"a": 1}');
});

test('terseText keeps a JSON result whole after a header line', () => {
  const json = JSON.stringify(
    {
      ReportViewer: 20,
      batch: 2400,
      path: `Window -> ${'InternalNode -> '.repeat(12)}ReportViewer`,
      note: 'a value with no markdown structure in it at all, long enough',
    },
    null,
    2,
  );
  const text = `> Snapshot: s3.heapsnapshot\n\n${json}`;
  assert.ok(json.length > 160);
  assert.equal(terseText(text), text);
  const notJson = `> Snapshot: s3.heapsnapshot\n\n{ ${prose} }`;
  assert.doesNotMatch(terseText(notJson), /Plain prose/);
});

test('parseCell reads counts and leaves units as text', () => {
  assert.equal(parseCell('369,886'), 369886);
  assert.equal(parseCell('+42,008'), 42008);
  assert.equal(parseCell('-3'), -3);
  assert.equal(parseCell('420.08'), 420.08);
  assert.equal(parseCell('1.2 MB'), '1.2 MB');
  assert.equal(parseCell('**NEW**'), 'NEW');
  assert.equal(parseCell('—'), null);
});

test('markdownToJson splits sections into tables, verdicts and bullets', () => {
  const j = markdownToJson(
    'memlab_leak_report',
    '> Snapshots: 3 rungs\n\n' + report,
  );
  assert.equal(j.source, 'Snapshots: 3 rungs');
  const top = j.sections[0];
  assert.equal(top.heading, 'Report');
  assert.deepEqual(top.tables[0], {
    columns: ['Class', 'Δ'],
    rows: [{Class: 'Object', Δ: 42008}],
  });
  assert.ok(top.verdicts.some(v => v.startsWith('Settle: 10 HELD')));
  assert.ok(top.bullets.includes('Object grew by 627 per chats.'));
  assert.equal(j.sections.at(-1).text[0], '```js\ncode();\n\nmore();\n```');
});

test('markdownToJson reads a CSV-format table and an escaped pipe', () => {
  const j = markdownToJson(
    't',
    '```csv\nName,Count\n"a, b","1,200"\n```\n\n| A | B |\n|---|---|\n| x \\| y | `p|q` |',
  );
  assert.deepEqual(j.sections[0].tables[0].rows[0], {
    Name: 'a, b',
    Count: 1200,
  });
  assert.deepEqual(j.sections[0].tables[1].rows[0], {A: 'x | y', B: 'p|q'});
});

test('compactMarkdownTable drops the padding', () => {
  assert.equal(
    compactMarkdownTable(['a', 'n'], [['x', '1']], new Set([1])),
    '|a|n|\n|---|--:|\n|x|1|',
  );
});

test('a long verdict tail with no sentence end keeps its start', () => {
  const tail = `${'held 1,234 of 5,678 objects across rungs '.repeat(5)}`;
  const out = terseText(`## R\n\n**Settle:** ${tail}`);
  assert.match(out, /\*\*Settle:\*\* held 1,234 of 5,678 objects .*…$/m);
});

test('a bold label keeps the start of a long first sentence, cut at a word', () => {
  const sentence =
    'TestbedLeakedPanelRecord +200/cycle, TestbedRegistryEntry +1/cycle, ' +
    'TestbedPendingPayload +1/cycle and Detached HTMLDivElement +1/cycle.';
  assert.ok(sentence.length > 120);
  for (const label of ['**Held per cycle:**', '- **Suggested action:**']) {
    const out = terseText(`## R\n\n${label} ${sentence} More after it.`);
    const line = out.split('\n').pop();
    assert.ok(
      line.startsWith(`${label} TestbedLeakedPanelRecord +200/cycle,`),
      line,
    );
    assert.match(line, /\S…$/);
  }
});

test('a retainer chain survives whole, in its own block or after a bold label', () => {
  const hops = Array.from(
    {length: 8},
    (_, i) => `SomeOwnerClass${i} (object) --someLongPropertyName${i}-->`,
  ).join(' ');
  const full = `${hops} guarded (closure)`;
  const arrows = Array.from(
    {length: 8},
    (_, i) => `SomeOwnerClass${i}.someLongPropertyName${i}`,
  ).join(' → ');
  const compact = `**#1** ×1,819 (100.0%, 614.7 KB): ${arrows} → guarded() · e.g. @757941`;
  const out = terseText(
    `## Retainer paths\n\n### Path 1 — 1,819 object(s)\n\n${full}\n\nExamples: @1\n\n${compact}`,
  );
  assert.ok(out.includes(full), out);
  assert.ok(out.includes(compact), out);
});

test('a CSV block closed by a longer fence ends there', () => {
  const j = markdownToJson(
    't',
    '```csv\nA,B\n1,2\n````\n\n| X |\n|---|\n| 3 |',
  );
  assert.equal(j.sections[0].tables.length, 2);
  assert.deepEqual(j.sections[0].tables[1].rows[0], {X: 3});
});

test('compactMarkdownTable escapes a pipe outside code, and it round-trips', () => {
  const table = compactMarkdownTable(['a|b', 'c'], [['x|y', '`p|q`']]);
  assert.equal(table, '|a\\|b|c|\n|---|---|\n|x\\|y|`p|q`|');
  assert.deepEqual(markdownToJson('t', table).sections[0].tables[0].rows[0], {
    'a|b': 'x|y',
    c: 'p|q',
  });
});

test('a tail that fits, or is cut at a space, keeps its last word', () => {
  const head = '**Settle:** ';
  const fits = `${'x'.repeat(115)} 1234`;
  assert.equal(
    terseText(`## R\n\n${head}${fits}`).split('\n').pop(),
    `${head}${fits}`,
  );
  const atSpace = `${'y'.repeat(115)} 1234 more words follow here`;
  assert.match(
    terseText(`## R\n\n${head}${atSpace}`),
    new RegExp(`${'y'.repeat(115)} 1234…$`, 'm'),
  );
});

test('a cell ending in a backslash keeps its column', () => {
  const table = compactMarkdownTable(['p', 'n'], [['C:\\', '1']]);
  assert.deepEqual(markdownToJson('t', table).sections[0].tables[0].rows[0], {
    p: 'C:\\',
    n: 1,
  });
});

test('a retainer trace keeps its path, as a tree and as a ladder', async () => {
  const {formatRetainerTree} = await import(
    pathToFileURL(path.join(here, '..', 'dist', 'utils.js')).href
  );
  const steps = [
    ['Window / https://app.example.com', 'object', null],
    ['requireDynamic', 'closure', 'requireDynamic'],
    ['FontLoaderImpl', 'object', 'FontLoader'],
    ['Array', 'object', 'loadingPromises'],
    ['Promise', 'object', '0'],
  ].map(([name, type, edgeName], i) => ({
    id: 7879 + i,
    name,
    type,
    selfSize: 32,
    retainedSize: 4096 >> i,
    ...(edgeName != null ? {edgeName} : {rootLabel: 'GC root'}),
  }));
  for (const maxTreeDepth of [8, 2]) {
    const tree = formatRetainerTree(steps, {maxTreeDepth});
    assert.ok(tree.length >= 160);
    const text = [
      'Retainer trace for @7883 (5 nodes):',
      tree,
      '⚠ **This is ONE path of 2 independent reference(s) to @7883.**',
    ].join('\n\n');
    assert.ok(terseText(text).includes(tree), terseText(text));
  }
});

test('a long string eval result is kept whole', () => {
  const value = JSON.stringify(
    `mapEntries: @79 is a hidden class (system / Map, native): ${prose}`,
  );
  const text = `> Snapshot: s.heapsnapshot\n\n${value}\n\n--- nodes_visited: 40`;
  assert.ok(terseText(text).includes(value));
  assert.doesNotMatch(terseText(`> Snapshot: s\n\n"${prose}`), /Plain prose/);
});

test('a bold bullet that names a call keeps the call', () => {
  const call =
    '`memlab_collection_diff({run_dir: "/data/users/someone/sweep/r494-idle"})`';
  const text = [
    '**Specialist next calls** (a tool built for each growing family, arguments filled in):',
    `- **Collections** (Array +16.11/cycle): ${call} — collections grew; it names each one by owner and property, with entries added per rung.`,
    '- **Bound functions** (native_bind +4.96/cycle): `memlab_bound_functions({run_dir: "/data/users/someone/sweep/r494-idle"})` — bound functions grew; it groups them by target function and bound receiver.',
  ].join('\n');
  const out = terseText(`## R\n\n${text}`);
  assert.ok(
    out.includes(`- **Collections** (Array +16.11/cycle): ${call}\n`),
    out,
  );
  assert.match(out, /memlab_bound_functions\(\{run_dir: "[^"]+"\}\)`$/m);
  assert.doesNotMatch(out, /names each one/);
});

test('prose with parentheses between two code spans is not taken for a call', () => {
  const call = '`memlab_trace({node_id: 42})`';
  const line = `- **Leak** \`Foo\` grew because 2 reference(s) kept it alive across every rung of the ladder, see ${call} for the path, then fix the owner.`;
  const out = terseText(`## R\n\n${line}`);
  assert.ok(out.includes(`see ${call}\n`) || out.endsWith(`see ${call}`), out);
  assert.doesNotMatch(out, /see `$/m);
});
