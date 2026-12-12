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
 * Unit tests for memlab_coverage_check (tools/coverage-check.ts) and the
 * lead registry it reads (lead-registry.ts): draft parsing, matching a lead
 * to a finding or not_problem, and lead bookkeeping.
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
const dist = path.join(here, '..', 'dist');
const tool = path.join(dist, 'tools', 'coverage-check.js');
if (!fs.existsSync(tool)) {
  console.error(
    'check-coverage-check: dist/tools/coverage-check.js is missing; build first.',
  );
  process.exit(1);
}
const {
  parseDraft,
  leadTerms,
  itemFor,
  isQuestionable,
  citesGateFail,
  checkCall,
  coverageReport,
  dedupe,
} = await import(pathToFileURL(tool).href);
const {recordLead, recordSweepLeads, allLeads, clearLeads} = await import(
  pathToFileURL(path.join(dist, 'lead-registry.js')).href
);

const lead = over => ({
  label: '-',
  ids: [],
  bytes: 100_000,
  kind: 'large',
  why: 'top retained',
  source: 'test',
  snapshot: 's1',
  ...over,
});

const report = JSON.stringify({
  findings: [
    {
      id: 'F1',
      summary: 'HQ thumbnails on Msg models (__x_thumbnailHQ), @4242.',
    },
    {id: 'F2', summary: 'The module timing map grows'},
  ],
  not_problems: [
    {
      summary: 'ErrorUtils.history (51 entries)',
      reason: 'It is capped: flat in s1/s2/s3.',
    },
    {summary: 'RelayAsyncStreamPool', reason: 'Only 11 streams.'},
  ],
});

test('report.json splits into findings and not_problems', () => {
  const items = parseDraft(report);
  assert.deepEqual(
    items.map(i => [i.kind, i.label]),
    [
      ['finding', 'F1'],
      ['finding', 'F2'],
      ['not_problem', 'NP1'],
      ['not_problem', 'NP2'],
    ],
  );
});

test('markdown: items under a not-problems heading are not_problems', () => {
  const md =
    '# Report\n## F1 Thumbnails\ntext\n## Not problems\n- modulesTimeMap: bounded\n- other\n## Appendix\nx\n';
  const kinds = parseDraft(md).map(
    i => `${i.kind}:${i.text.trim().split('\n')[0]}`,
  );
  assert.deepEqual(kinds, [
    'finding:# Report',
    'finding:## F1 Thumbnails',
    'not_problem:## Not problems',
    'not_problem:- modulesTimeMap: bounded',
    'not_problem:- other',
    'finding:## Appendix',
  ]);
});

test('terms: camelCase suffixes, stop words and weak words', () => {
  const t = leadTerms(
    lead({label: 'Object.WAWebAnimatedEmojiAssetLoader', name: 'Object'}),
  );
  assert.ok(t.strong.includes('AssetLoader'));
  assert.ok(t.strong.includes('EmojiAssetLoader'));
  assert.ok(!t.strong.includes('Loader'));
  assert.ok(!t.strong.includes('Object'));
  // Two camel parts give no shorter variant: `Interaction` alone is generic.
  assert.deepEqual(
    leadTerms(lead({label: 'closure var tracedInteraction'})).strong,
    ['tracedInteraction'],
  );
  const h = leadTerms(
    lead({label: 'Object.history (+1)', path: 'global:ErrorUtils.history'}),
  );
  assert.deepEqual(h.strong, ['ErrorUtils']);
  assert.deepEqual(h.weak, ['history']);
  assert.deepEqual(
    leadTerms(lead({label: 'strings Object.__ref', edge: 'Object.__ref'}))
      .strong,
    ['__ref'],
  );
});

test('a lead matches a finding by id or name, else a not_problem, else nothing', () => {
  const items = parseDraft(report);
  assert.equal(itemFor(lead({ids: [4242]}), items).label, 'F1');
  assert.equal(
    itemFor(lead({label: 'Msg.__x_thumbnailHQ'}), items).label,
    'F1',
  );
  const np = itemFor(
    lead({label: 'Object.history', path: 'global:ErrorUtils.history'}),
    items,
  );
  assert.equal(np.label, 'NP1');
  assert.equal(
    itemFor(lead({label: 'RelayAsyncStreamPool.$2 ▸ entry'}), items).label,
    'NP2',
  );
  assert.equal(
    itemFor(lead({label: 'Object.WAWebAnimatedEmojiAssetLoader'}), items),
    null,
  );
  // `__ref` is a word: `__refs` does not name it.
  assert.equal(
    itemFor(lead({label: 'Object.__ref'}), parseDraft('uses __refs')),
    null,
  );
  // A short id is not matched: 42 appears in any number.
  assert.equal(itemFor(lead({ids: [42]}), parseDraft('42 entries')), null);
});

test('questionable: a soft reason against dead/duplicate/finished/growing evidence', () => {
  const [, , np1, np2] = parseDraft(report);
  assert.equal(isQuestionable(lead({kind: 'growing'}), np1), true);
  assert.equal(isQuestionable(lead({kind: 'large'}), np1), false);
  assert.equal(isQuestionable(lead({kind: 'dead'}), np2), false);
});

test('a not_problem citing a leak-gate FAIL closes a growing lead', () => {
  const md = [
    '# Findings',
    '',
    '## F1 Logger.logs grows',
    'details',
    '- `StepItemFixture` — not_problem: FAIL one-time: Shape `step→flat`, it is bounded by design',
    '- more about F1',
  ].join('\n');
  const items = parseDraft(md);
  const np = items.find(i => i.kind === 'not_problem');
  assert.ok(np != null, JSON.stringify(items));
  assert.match(np.text, /StepItemFixture/);
  assert.doesNotMatch(np.text, /more about F1/);
  assert.equal(items.at(-1).kind, 'finding');
  assert.equal(citesGateFail(np), true);
  assert.equal(isQuestionable(lead({kind: 'growing'}), np), false);
  const soft = parseDraft('# Not problems\n- StepItemFixture is bounded').at(
    -1,
  );
  assert.equal(citesGateFail(soft), false);
  assert.equal(isQuestionable(lead({kind: 'growing'}), soft), true);
  const named = parseDraft(
    '# Not problems\n- StepItemFixture: memlab_validate_finding returned FAIL',
  ).at(-1);
  assert.equal(citesGateFail(named), true);
});

test('check calls per lead kind', () => {
  assert.equal(
    checkCall(lead({ids: [7]}), false),
    'memlab_retainer_trace({node_id:7})',
  );
  assert.equal(
    checkCall(lead({ids: [7], kind: 'dead'}), true),
    'memlab_what_if({node_ids:[7], snapshot:"s1"})',
  );
  assert.match(
    checkCall(lead({edge: 'Object.__ref'}), false),
    /memlab_residual\(\{explained:\[\{"label":"x","edge":"Object.__ref"\}\]\}\)/,
  );
});

test('registry: one node keeps its strongest evidence and largest bytes', () => {
  clearLeads();
  recordLead(null, {
    label: 'A.x',
    ids: [9],
    bytes: 10,
    kind: 'large',
    why: 'big',
    source: 'a',
  });
  recordLead(null, {
    label: 'A.x',
    ids: [9],
    bytes: 5,
    kind: 'dead',
    why: '90% dead',
    source: 'b',
  });
  recordLead(null, {
    label: 'A.x',
    ids: [9],
    bytes: 1,
    kind: 'residual',
    why: 'left',
    source: 'a',
  });
  const all = allLeads();
  assert.equal(all.length, 1);
  assert.equal(all[0].kind, 'dead');
  assert.equal(all[0].why, '90% dead');
  assert.equal(all[0].bytes, 10);
  assert.equal(all[0].source, 'a+b');
});

test('sweep leads map sections to kinds', () => {
  clearLeads();
  const fake = {getNodeById: () => null};
  recordSweepLeads(fake, [
    {label: 'Object.beforeunload', bytes: 4e5, ids: [1001], section: 2},
    {
      label: 'per-call keys: modulesTimeMap',
      bytes: 3e6,
      ids: [1002],
      section: 4,
    },
    {
      label: 'cancelled scheduler tasks: x',
      bytes: 6e4,
      ids: [1003],
      section: 4,
    },
    {
      label: 'strings Object.__ref',
      bytes: 1e6,
      edge: 'Object.__ref',
      section: 3,
    },
  ]);
  assert.deepEqual(
    allLeads().map(l => [l.label, l.kind]),
    [
      ['Object.beforeunload', 'dead'],
      ['per-call keys: modulesTimeMap', 'growing'],
      ['cancelled scheduler tasks: x', 'dead'],
      ['strings Object.__ref', 'duplicate'],
    ],
  );
});

test('new sweep sections map to kinds; growth and async keep theirs', () => {
  clearLeads();
  const fake = {getNodeById: () => null};
  recordSweepLeads(fake, [
    {label: 'error history: x', bytes: 5, ids: [2001], section: 5},
    {label: 'trace finished', bytes: 5, ids: [2002], section: 6},
    {label: 'Unit cleanup el', bytes: 5, ids: [2003], section: 7},
    {label: 'React list: Feed', bytes: 0, ids: [2004], section: 8},
    {label: 'async flag', bytes: 5, ids: [2005], section: 10},
    {label: 'grew', bytes: 5, ids: [2006], section: 11},
  ]);
  assert.deepEqual(
    allLeads().map(l => l.kind),
    ['large', 'finished', 'dead', 'large', 'finished', 'growing'],
  );
});

test('a snapshot whose book was evicted or cleared gets a new book', () => {
  clearLeads();
  const snaps = Array.from({length: 17}, () => ({getNodeById: () => null}));
  snaps.forEach((s, i) =>
    recordLead(s, {kind: 'large', why: 'w', source: 't', ids: [i + 1]}),
  );
  // 16 books are kept: the first snapshot's book is gone.
  assert.equal(allLeads().length, 16);
  recordLead(snaps[0], {kind: 'large', why: 'w', source: 't', ids: [99]});
  assert.ok(allLeads().some(l => l.ids[0] === 99));
  clearLeads();
  recordLead(snaps[1], {kind: 'large', why: 'w', source: 't', ids: [98]});
  assert.deepEqual(
    allLeads().map(l => l.ids[0]),
    [98],
  );
});

test('dedupe does not write into the registry leads', () => {
  clearLeads();
  const s1 = {getNodeById: () => null};
  const s2 = {getNodeById: () => null};
  const l = {
    kind: 'large',
    why: 'w',
    source: 't',
    path: 'module:WebLoom.pendingTraces',
  };
  recordLead(s1, {...l, ids: [1], bytes: 10});
  recordLead(s2, {...l, ids: [2], bytes: 5});
  for (let i = 0; i < 3; i++) {
    const rows = dedupe(allLeads());
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].ids, [1, 2]);
  }
  assert.deepEqual(
    allLeads().map(x => x.ids),
    [[1], [2]],
  );
});

test('report: uncovered sorted by bytes, unnamed on one line, ⚠ on soft not_problems', () => {
  const leads = [
    lead({
      label: 'Object.WAWebAnimatedEmojiAssetLoader',
      ids: [586779],
      bytes: 1.3e6,
    }),
    lead({label: 'closure var tracedInteraction', ids: [514937], bytes: 7e5}),
    lead({label: 'closure (anonymous)', ids: [1501647], bytes: 1.2e6}),
    lead({
      label: 'Object.history',
      path: 'global:ErrorUtils.history',
      kind: 'growing',
      bytes: 4e5,
    }),
    lead({label: 'Msg.__x_thumbnailHQ', ids: [4242], bytes: 1.6e7}),
    lead({label: 'Object.tinyThing', ids: [5], bytes: 100}),
  ];
  const md = coverageReport(leads, parseDraft(report), 64 * 1024, 20);
  assert.match(md, /3 of 5 leads/);
  assert.ok(md.indexOf('AssetLoader') < md.indexOf('tracedInteraction'));
  assert.match(md, /no holder name.*@1501647/);
  assert.match(md, /\| ⚠ \|.*ErrorUtils|⚠.*Object\.history/);
  assert.match(md, /Covered by findings \(1\): F1: Msg.__x_thumbnailHQ/);
  assert.doesNotMatch(md, /tinyThing/);
});

test('markdown: items under an Ignored heading account for a lead', () => {
  const items = parseDraft(
    '# Findings\n## F1 the queue\n\n## Ignored\n- ignored: dispatcherFunc records, instrumentation is off in production\n',
  );
  const ignored = items.find(i => /ignored: dispatcherFunc/.test(i.text));
  assert.equal(ignored?.kind, 'not_problem');
  const shape = lead({
    label: 'a{dispatcherFunc, implementation, interceptor, name}',
    kind: 'large',
    ids: [537369],
  });
  assert.equal(itemFor(shape, items)?.kind, 'not_problem');
});

test('markdown: a finding heading that mentions "ignored" stays a finding', () => {
  const items = parseDraft(
    '# Findings\n## F2 Abort signal ignored on unmount\nAbortSignal listeners leak\n\n## **Ignored** (2)\n- ignored: dev-only\n',
  );
  assert.equal(
    items.find(i => /F2 Abort signal/.test(i.text))?.kind,
    'finding',
  );
  assert.equal(
    items.find(i => /ignored: dev-only/.test(i.text))?.kind,
    'not_problem',
  );
});

test('markdown: an underscore-emphasized "Ignored" heading is a not-problems section', () => {
  const items = parseDraft(
    '# Findings\n## F1 Leak\nbody\n\n## _Ignored_\n- dev-only buffer\n\n## __Ignored leads__ (3)\n- console retention\n\n## F2 Timer\nbody\n\n## _Ignored_ items (2)\n- warm-up cache\n',
  );
  assert.equal(
    items.find(i => /warm-up cache/.test(i.text))?.kind,
    'not_problem',
  );
  assert.equal(
    items.find(i => /dev-only buffer/.test(i.text))?.kind,
    'not_problem',
  );
  assert.equal(
    items.find(i => /console retention/.test(i.text))?.kind,
    'not_problem',
  );
});

test('bottom-up leads: a shape that grew by count is listed with its check', () => {
  const grew = lead({
    label: 't{context, eventType, key, listener, remove, subscriber}',
    ids: [8661577],
    kind: 'growing',
    bytes: 2_100_000,
    why: 'shape grew 10,574 → 72,361 instances',
    check:
      'memlab_population_diff({population:"shape:context,eventType,key,listener,remove,subscriber"})',
  });
  const out = coverageReport(
    [grew],
    parseDraft('# Findings\n## F1 other\n'),
    64 * 1024,
    5,
  );
  assert.match(out, /with a signal/);
  assert.match(out, /memlab_population_diff/);
});

test('an `ignored: unverified` line keeps its lead open, under any heading', () => {
  const items = parseDraft(
    '# Findings\n## F1 the queue\nbody\n\n## Ignored\n' +
      '- PendingCacheFixture @612345 grows: Ignored: Unverified (no retainer path or no bytes)\n' +
      '  it was the largest holder in s3\n' +
      '- ignored: dispatcherFunc records, instrumentation is off in production\n',
  );
  const unverified = items.find(i => /PendingCacheFixture/.test(i.text));
  assert.equal(unverified?.kind, 'unverified');
  assert.match(unverified.text, /largest holder in s3/);
  assert.equal(
    items.find(i => /dispatcherFunc/.test(i.text))?.kind,
    'not_problem',
  );
  const json = parseDraft(
    JSON.stringify({
      findings: [],
      not_problems: [
        {summary: 'PendingCacheFixture', reason: 'ignored: unverified'},
      ],
    }),
  );
  assert.equal(json[0].kind, 'unverified');

  const leads = [
    lead({label: 'PendingCacheFixture', ids: [612345], bytes: 900_000}),
    lead({label: 'a{dispatcherFunc, interceptor}', ids: [537369]}),
  ];
  const md = coverageReport(leads, items, 64 * 1024, 20);
  assert.match(md, /^## Coverage check: 1 of 2 leads .* are open/m, md);
  assert.match(md, /1 unverified/, md);
  assert.match(md, /### Open, unverified in the draft: 1/, md);
  assert.match(md, /\| PendingCacheFixture +\| @612345 \|/, md);
  assert.doesNotMatch(md, /Covered only in not_problems \(2/, md);
});

test('an `ignored: unverified` lead stays open when another item mentions it', () => {
  const items = parseDraft(
    '# Findings\n## F1 Timer queue\nThe queue is drained by PendingCacheFixture readers.\n\n## Ignored\n' +
      '- PendingCacheFixture @612345 — ignored: unverified (no retainer path or no bytes)\n' +
      '- KeyIndexFixture — not_problem: FAIL bounded: keyed by PendingCacheFixture entries\n',
  );
  const pending = lead({label: 'PendingCacheFixture', ids: [612345]});
  assert.equal(itemFor(pending, items)?.kind, 'unverified');
  const md = coverageReport([pending], items, 64 * 1024, 20);
  assert.match(md, /1 unverified/, md);
  assert.doesNotMatch(md, /Covered by findings/, md);
});

test('an unverified line about another lead does not reopen a lead a finding proves', () => {
  const items = parseDraft(
    '# Findings\n## F1 PendingCacheFixture @612345 leak — retained by TimerQueue, 2.1 MB\n\n## Ignored\n' +
      '- TimerFixture @700001 — ignored: unverified (maybe held via PendingCacheFixture)\n',
  );
  const pending = lead({label: 'PendingCacheFixture', ids: [612345]});
  assert.equal(itemFor(pending, items)?.kind, 'finding');
  const timer = lead({label: 'TimerFixture', ids: [700001]});
  assert.equal(itemFor(timer, items)?.kind, 'unverified');
  const json = parseDraft(
    JSON.stringify({
      findings: [{id: 'F1', summary: 'PendingCacheFixture @612345 leak'}],
      not_problems: [
        {
          summary: 'TimerFixture',
          reason: 'ignored: unverified (maybe held via PendingCacheFixture)',
        },
      ],
    }),
  );
  assert.equal(itemFor(pending, json)?.kind, 'finding');
  assert.equal(itemFor(timer, json)?.kind, 'unverified');
  // A lead named only after the marker, in its one field, is still its own.
  const markerFirst = parseDraft(
    JSON.stringify({
      findings: [
        {id: 'F1', summary: 'Timer queue drained by PendingCacheFixture'},
      ],
      not_problems: [
        {
          reason:
            'ignored: unverified — PendingCacheFixture @612345 no retainer path',
          bytes: 900000,
          proven: false,
        },
      ],
    }),
  );
  assert.equal(itemFor(pending, markerFirst)?.kind, 'unverified');
  // A lettered sibling field (an id, a status) does not hide that name.
  const withId = parseDraft(
    JSON.stringify({
      findings: [
        {id: 'F1', summary: 'Timer queue drained by PendingCacheFixture'},
      ],
      not_problems: [
        {
          id: 'NP1',
          status: 'open',
          reason:
            'ignored: unverified — PendingCacheFixture @612345 no retainer path',
        },
      ],
    }),
  );
  assert.equal(itemFor(pending, withId)?.kind, 'unverified');
  // A continuation line outside an Ignored section does not close it.
  const cont = parseDraft(
    '# Findings\n- PendingCacheFixture — ignored: unverified (no retainer path)\n' +
      '  PendingCacheFixture was the largest holder in s3\n',
  );
  assert.equal(itemFor(pending, cont)?.kind, 'unverified');
});

test('a marker that opens a numbered or bulleted unverified line takes the name after it', () => {
  const timer = lead({label: 'TimerFixture', ids: [700001]});
  for (const bullet of ['1. ', '- ', '* ']) {
    const items = parseDraft(
      '# Findings\n## F1 Timer queue held by TimerFixture @700001\n\n## Ignored\n' +
        `${bullet}ignored: unverified TimerFixture @700001 (no retainer path)\n`,
    );
    assert.equal(itemFor(timer, items)?.kind, 'unverified', bullet);
  }
  // The reason after the name still names nothing.
  const items = parseDraft(
    '# Findings\n## F1 PendingCacheFixture @612345 leak\n\n## Ignored\n' +
      '1. ignored: unverified — TimerFixture @700001 (maybe held via PendingCacheFixture)\n',
  );
  const pending = lead({label: 'PendingCacheFixture', ids: [612345]});
  assert.equal(itemFor(pending, items)?.kind, 'finding');
  assert.equal(itemFor(timer, items)?.kind, 'unverified');
});

test('an `ignored: unverified` marker with bold, italics or backticks is still unverified', () => {
  const pending = lead({label: 'PendingCacheFixture', ids: [612345]});
  for (const marker of [
    '**Ignored:** unverified',
    '**ignored**: unverified',
    '_ignored_: _unverified_',
    '`ignored`: `unverified`',
  ]) {
    const items = parseDraft(
      `# Findings\n## Ignored\n- PendingCacheFixture @612345 — ${marker} (no retainer path)\n`,
    );
    assert.equal(itemFor(pending, items)?.kind, 'unverified', marker);
  }
});

test('an unverified line about a longer name does not reopen a lead an exact finding covers', () => {
  const items = parseDraft(
    '# Findings\n## F2 CacheFixture retained by Router @700001\nGrows by 1 entry per open.\n\n## Ignored\n' +
      '- PendingCacheFixture @612345 — ignored: unverified (no retainer path or no bytes)\n',
  );
  const cache = lead({label: 'CacheFixture', ids: [700001]});
  assert.equal(itemFor(cache, items)?.kind, 'finding');
  const pending = lead({label: 'PendingCacheFixture', ids: [612345]});
  assert.equal(itemFor(pending, items)?.kind, 'unverified');
});
