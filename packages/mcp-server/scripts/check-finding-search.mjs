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
 * Unit tests for `memlab_finding_index` `search` (word and one-edit matching
 * over title, note, signature, keys and classes), the `dev_only` flag, and the
 * refusal of `kind: "artifact"` pointing at `status`.
 *
 *   npm run build-pkg && node scripts/check-finding-search.mjs
 *
 * Runs against the BUILT dist/. Every test points MEMLAB_FINDINGS_INDEX at a
 * temporary file, so the index in the home directory is never read or written.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import {after, beforeEach, test} from 'node:test';
import os from 'os';
import path from 'path';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
if (!fs.existsSync(path.join(dist, 'text-search.js'))) {
  console.error(
    'check-finding-search: dist/text-search.js is missing; build first.',
  );
  process.exit(1);
}
const {searchScore, searchTokens, withinOneEdit} = await load('text-search.js');
const {registerFindingIndex} = await load('tools/finding-index.js');
const {invalidParamMessage, invalidParams} = await load('param-messages.js');
const {z} = await import('zod');

let shape;
let handler;
registerFindingIndex({
  tool: (...a) => {
    shape = a[2];
    handler = a.at(-1);
  },
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-findings-'));
const previousIndex = process.env.MEMLAB_FINDINGS_INDEX;
const indexFile = path.join(tmpDir, 'findings.json');
beforeEach(() => {
  process.env.MEMLAB_FINDINGS_INDEX = indexFile;
  fs.rmSync(indexFile, {force: true});
});
after(() => {
  if (previousIndex == null) {
    delete process.env.MEMLAB_FINDINGS_INDEX;
  } else {
    process.env.MEMLAB_FINDINGS_INDEX = previousIndex;
  }
  fs.rmSync(tmpDir, {recursive: true, force: true});
});

async function call(args) {
  const parsed = z.object(shape).safeParse(args);
  if (!parsed.success) {
    return {refused: true, text: parsed.error.issues[0].message};
  }
  const res = await handler(parsed.data, {});
  return {
    refused: res.isError === true,
    text: res.content.map(c => c.text).join('\n'),
  };
}

async function seed() {
  const r = await call({
    action: 'record',
    workstream: '',
    findings: [
      {
        retainer_path: 'Window -> tooltipRegistry (property) -> TooltipRecord',
        title: 'tooltip update queue',
        note: 'grows with every keyboard focus move on the composer',
        growing_classes: ['TooltipRecord'],
      },
      {
        retainer_path: 'Window -> timingsStore (property) -> Map',
        title: 'resource timings map',
        note: 'keyed by request URL',
        growing_classes: ['Map'],
      },
      {
        retainer_path: 'Window -> refreshRegistry (property) -> Family',
        title: 'hot reload families',
        note: 'only with the dev server',
        dev_only: true,
      },
    ],
    round: 'r7',
  });
  assert.equal(r.refused, false, r.text);
}

test('words, one-edit matching and the score', () => {
  assert.deepEqual(searchTokens('Tooltip update-queue, r12'), [
    'tooltip',
    'update',
    'queue',
    'r12',
  ]);
  assert.equal(withinOneEdit('composer', 'compsoer'), false);
  assert.equal(withinOneEdit('composer', 'composr'), true);
  assert.equal(withinOneEdit('composer', 'composerr'), true);
  assert.equal(withinOneEdit('composer', 'cumposer'), true);
  assert.equal(
    searchScore(['keyboard', 'focus'], ['moves on keyboard focus']),
    1,
  );
  assert.equal(searchScore(['keyboard', 'mouse'], ['keyboard focus']), 0.5);
  // Short words do not fuzzy-match: "map" is not "max".
  assert.equal(searchScore(['max'], ['a map']), 0);
  // A two-letter word matches a whole word, never the inside of one.
  assert.equal(searchScore(['tooltip', 'in'], ['resource timings map']), 0);
  assert.equal(searchScore(['in'], ['held in a map']), 1);
});

test('search finds a finding by a word only its note has, and by a typo', async () => {
  await seed();
  const byNote = await call({action: 'search', query: 'keyboard focus'});
  assert.equal(byNote.refused, false, byNote.text);
  assert.match(byNote.text, /1 of \d+ match query "keyboard focus"/);
  assert.match(byNote.text, /\|\s+100% \|.*tooltip update queue/);
  const typo = await call({action: 'search', query: 'compser'});
  assert.match(typo.text, /tooltip update queue/);
  assert.doesNotMatch(typo.text, /resource timings/);
  const byClass = await call({action: 'search', query: 'TooltipRecord'});
  assert.match(byClass.text, /tooltip update queue/);
});

test('search matches key values, not key names', async () => {
  await seed();
  const r = await call({
    action: 'record',
    workstream: '',
    findings: [
      {
        kind: 'optimization',
        keys: {owner: 'ImageStore', waste_kind: 'sparse'},
        title: 'image store slots',
      },
    ],
    round: 'r8',
  });
  assert.equal(r.refused, false, r.text);
  const byName = await call({action: 'search', query: 'owner tooltip'});
  assert.doesNotMatch(byName.text, /image store slots/, byName.text);
  assert.match(byName.text, /tooltip update queue/);
  const byValue = await call({action: 'search', query: 'ImageStore'});
  assert.match(byValue.text, /image store slots/);
});

test('search ranks by score and refuses without a query', async () => {
  await seed();
  const r = await call({action: 'search', query: 'timings request queue'});
  const rows = r.text.split('\n').filter(l => /^\|\s+\d+%/.test(l));
  // timings 2/3 (timings, request) beats tooltip 1/3 (queue), which is under
  // the half-the-words cut.
  assert.equal(rows.length, 1, r.text);
  assert.match(rows[0], /67%.*resource timings/);
  const both = await call({action: 'search', query: 'queue timings'});
  const ranked = both.text.split('\n').filter(l => /^\|\s+\d+%/.test(l));
  assert.equal(ranked.length, 2, both.text);
  const none = await call({action: 'search', query: 'websocket reconnect'});
  assert.match(none.text, /No finding matches query "websocket reconnect"/);
  const empty = await call({action: 'search'});
  assert.equal(empty.refused, true);
  assert.match(empty.text, /needs a `query`/);
});

test('dev_only: recorded, filtered, shown, amended', async () => {
  await seed();
  const dev = await call({action: 'list', dev_only: true});
  assert.match(dev.text, /1 of \d+ match dev_only true/);
  assert.match(dev.text, /known \(dev-only\).*hot reload families/);
  const prod = await call({
    action: 'search',
    query: 'registry',
    dev_only: false,
  });
  assert.match(prod.text, /tooltip update queue/);
  assert.doesNotMatch(prod.text, /hot reload/);
  const check = await call({
    action: 'check',
    retainer_path: 'Window -> refreshRegistry (property) -> Family',
  });
  assert.match(
    check.text,
    /Dev-only: a production build does not have this population/,
  );
  const fp = check.text.match(/`([0-9a-f]{12})`/)[1];
  const amend = await call({action: 'amend', fingerprint: fp, dev_only: false});
  assert.equal(amend.refused, false, amend.text);
  const after = await call({action: 'list', dev_only: true});
  assert.match(after.text, /No finding matches dev_only true/);
});

test('list takes query as an alias of title', async () => {
  await seed();
  const r = await call({action: 'list', query: 'timings'});
  assert.match(r.text, /1 of \d+ match title contains "timings"/);
});

test('title still filters a search, and a list with both', async () => {
  await seed();
  const s = await call({action: 'search', query: 'map', title: 'tooltip'});
  assert.doesNotMatch(s.text, /resource timings map/);
  const l = await call({action: 'list', query: 'timings', title: 'tooltip'});
  assert.match(l.text, /No finding matches/);
});

test('kind "artifact" is refused with the status it means', () => {
  for (const [value, want] of [
    [
      'artifact',
      /"artifact" is a `status`, not a `kind`: pass `status: "artifact"`/,
    ],
    ['dev_only', /pass `dev_only: true`/],
    ['collections', /expected one of retainer-path \| update-queue/],
    ['toString', /expected one of retainer-path \| update-queue/],
    ['constructor', /expected one of retainer-path \| update-queue/],
  ]) {
    for (const args of [
      {action: 'list', kind: value},
      {action: 'import', findings: [{title: 't', kind: value}]},
    ]) {
      const issues = invalidParams(args, shape);
      assert.ok(issues != null, value);
      assert.match(
        invalidParamMessage('memlab_finding_index', issues, args, shape),
        want,
      );
    }
  }
});
