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
 * Known families reach snapshot-only analysis (app-families.ts): the app is
 * detected from a snapshot's global object name with the match pattern its
 * families file declares, rows of a ladder table that match a family's `keys`
 * get a `Known family` column, and the seed findings next to the families are
 * layered under the user's finding index.
 *
 *   npm run build-pkg && node scripts/check-known-family-annotations.mjs
 *
 * Runs against the BUILT dist/, on tiny hand-written heap snapshots.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'app-families.js'))) {
  console.error(
    'check-known-family-annotations: dist/app-families.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {appFamiliesFor, familyAnnotator, withKnownColumn} =
  await load('app-families.js');
const {loadFamiliesFile} = await load('known-families.js');
const {registerEvalAcross} = await load('tools/eval-across.js');
const {registerFindingIndex} = await load('tools/finding-index.js');
const {z} = await import('zod');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'known-families-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

/**
 * A minimal V8 heap snapshot: the root holds a global proxy and a global
 * object named for `url`, which hold `counts[name]` objects of each class.
 */
function writeSnapshot(file, url, counts) {
  const strings = [''];
  const str = s => {
    const i = strings.indexOf(s);
    return i >= 0 ? i : strings.push(s) - 1;
  };
  // [type, name, selfSize, children]
  const nodes = [
    [9, '', 0, [1, 2]],
    [8, `Window / ${url}`, 32, [2]],
    [3, `Window [JSGlobalObject] / ${url}`, 64, []],
  ];
  for (const [name, n] of Object.entries(counts)) {
    for (let i = 0; i < n; i++) {
      nodes[2][3].push(nodes.length);
      nodes.push([3, name, 16, []]);
    }
  }
  const flatNodes = [];
  const flatEdges = [];
  nodes.forEach(([type, name, size, kids], i) => {
    flatNodes.push(type, str(name), i * 2 + 1, size, kids.length, 0, 0);
    kids.forEach((k, j) => flatEdges.push(2, str(`p${j}`), k * 7));
  });
  const meta = {
    node_fields: [
      'type',
      'name',
      'id',
      'self_size',
      'edge_count',
      'trace_node_id',
      'detachedness',
    ],
    node_types: [
      [
        'hidden',
        'array',
        'string',
        'object',
        'code',
        'closure',
        'regexp',
        'number',
        'native',
        'synthetic',
        'concatenated string',
        'sliced string',
        'symbol',
        'bigint',
        'object shape',
      ],
      'string',
      'number',
      'number',
      'number',
      'number',
      'number',
    ],
    edge_fields: ['type', 'name_or_index', 'to_node'],
    edge_types: [
      [
        'context',
        'element',
        'property',
        'internal',
        'hidden',
        'shortcut',
        'weak',
      ],
      'string_or_number',
      'node',
    ],
    trace_function_info_fields: [],
    trace_node_fields: [],
    sample_fields: [],
    location_fields: [],
  };
  fs.writeFileSync(
    file,
    JSON.stringify({
      snapshot: {
        meta,
        node_count: nodes.length,
        edge_count: flatEdges.length / 3,
        trace_function_count: 0,
      },
      nodes: flatNodes,
      edges: flatEdges,
      trace_function_infos: [],
      trace_tree: [],
      samples: [],
      locations: [],
      strings,
    }),
  );
  return file;
}

const famDir = path.join(tmp, 'references');
fs.mkdirSync(famDir);
fs.writeFileSync(
  path.join(famDir, 'families.chat.json'),
  JSON.stringify({
    app: {name: 'Chat', match: {global: '^Window\\b.*chat\\.example\\.test'}},
    families: [
      {
        id: 'trace-buffer',
        label: 'trace buffer',
        keys: ['^TraceItemFixture$'],
        kind: 'bounded_window',
        verdict: 'time-bounded (cleanup timer)',
      },
    ],
  }),
);
fs.writeFileSync(
  path.join(famDir, 'families.other.json'),
  JSON.stringify({
    app: {name: 'Other', match: {global: 'other\\.example\\.test'}},
    families: [{id: 'other', label: 'other', keys: ['Fixture']}],
  }),
);
process.env.MEMLAB_FAMILIES_DIR = famDir;

const URL = 'https://chat.example.test';
const rungs = [10, 20, 30].map((n, i) =>
  writeSnapshot(path.join(tmp, `rung_0${i}_c${i * 10}.heapsnapshot`), URL, {
    TraceItemFixture: n,
    PlainFixture: 3 + i,
  }),
);
const stranger = writeSnapshot(
  path.join(tmp, 'stranger.heapsnapshot'),
  'https://unknown.example.test',
  {TraceItemFixture: 1},
);

function handlerOf(register) {
  let shape;
  let handler;
  register({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  return async args => {
    const res = await handler(z.object(shape).parse(args), {});
    return res.content.map(c => c.text).join('\n');
  };
}

test('the app is detected from the global object name', async () => {
  const found = await appFamiliesFor({paths: rungs});
  assert.equal(found?.app, 'Chat');
  assert.equal(path.basename(found.file), 'families.chat.json');
  assert.equal(await appFamiliesFor({paths: [stranger]}), null);
  // An explicit file wins over detection.
  const explicit = await appFamiliesFor({
    file: path.join(famDir, 'families.other.json'),
    paths: rungs,
  });
  assert.equal(explicit?.app, 'Other');
});

test('a matching ladder row gets the family and its verdict', async () => {
  const evalAcross = handlerOf(registerEvalAcross);
  const text = await evalAcross({
    paths: rungs,
    compare: 'growth',
    code: "result = {TraceItemFixture: helpers.byClass('TraceItemFixture').length, PlainFixture: helpers.byClass('PlainFixture').length}",
  });
  const row = key => text.split('\n').find(l => l.startsWith(`| \`${key}\``));
  assert.match(text, /\| Known family +\|/);
  assert.match(
    row('TraceItemFixture') ?? '',
    /known: trace buffer, time-bounded \(cleanup timer\) \|$/,
  );
  assert.match(row('PlainFixture') ?? '', /\| — +\|$/);
  assert.match(
    text,
    /1 row\(s\) match `families\.chat\.json` \(detected app: Chat\)/,
  );
});

test('no match leaves the table without the column', () => {
  const a = familyAnnotator({file: 'f.json', app: null, families: []});
  assert.equal(a, null);
  const t = withKnownColumn(['A', 'B'], [['x', '1']], [null], 1);
  assert.deepEqual(t.headers, ['A', 'B']);
  const u = withKnownColumn(['A', 'B', 'C'], [['x', '1', '2']], ['k'], 1);
  assert.deepEqual(u.headers, ['A', 'Known family', 'B', 'C']);
  assert.deepEqual([...u.cols(new Set([1, 2]))], [2, 3]);
});

test('a families file with a bad key regex is refused', () => {
  const bad = path.join(tmp, 'bad.json');
  fs.writeFileSync(
    bad,
    JSON.stringify({families: [{id: 'x', label: 'x', keys: ['(']}]}),
  );
  assert.throws(() => loadFamiliesFile(bad), /not a valid regex/);
});

test('seed findings are layered under the user index', async () => {
  const seedPath = 'Window -> seeded (property) -> SeededThing';
  const sharedPath = 'Window -> shared (property) -> SharedThing';
  fs.writeFileSync(
    path.join(famDir, 'findings.chat.json'),
    JSON.stringify({
      workstream: 'chat',
      findings: [
        {
          title: 'seeded finding',
          retainer_path: seedPath,
          growing_classes: ['SeededThing'],
          round: 'r1',
          status: 'known',
        },
        {
          title: 'seed copy of the shared finding',
          retainer_path: sharedPath,
          growing_classes: ['SharedThing'],
          round: 'r1',
          status: 'known',
        },
      ],
    }),
  );
  const userIndex = path.join(tmp, 'user-findings.json');
  process.env.MEMLAB_FINDINGS_INDEX = userIndex;
  const findingIndex = handlerOf(registerFindingIndex);
  await findingIndex({
    action: 'record',
    retainer_path: sharedPath,
    growing_classes: ['SharedThing'],
    round: 'r9',
    status: 'known',
    title: 'user copy of the shared finding',
  });
  const seeded = await findingIndex({
    action: 'check',
    retainer_path: seedPath,
    growing_classes: ['SeededThing'],
  });
  assert.match(seeded, /KNOWN/);
  const shared = await findingIndex({
    action: 'check',
    retainer_path: sharedPath,
    growing_classes: ['SharedThing'],
  });
  assert.match(shared, /user copy of the shared finding/);
  assert.doesNotMatch(shared, /seed copy/);
  // The untouched seed entry is not written into the user's file.
  const saved = JSON.parse(fs.readFileSync(userIndex, 'utf8'));
  const titles = Object.values(saved.findings).map(f => f.title);
  assert.ok(titles.includes('user copy of the shared finding'), titles);
  assert.ok(!titles.includes('seeded finding'), titles);
  delete process.env.MEMLAB_FINDINGS_INDEX;
});
