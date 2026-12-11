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
 * memlab_diff_snapshots (tools/diff-snapshots.ts) keys classes the way the
 * ladder tools do: a scope's per-capture ` @<id>` suffix is collapsed, so the
 * same scope in two captures is one class, not one gone and one new. Byte
 * growth is not hidden by the count order: a class whose bytes grew at a flat
 * count is kept, `sort_by: "delta_bytes"` orders by bytes, and a "Top byte
 * growth" section names the byte leaders when they are not the count leaders.
 *
 *   npm run build-pkg && node scripts/check-diff-snapshot-scopes.mjs
 *
 * Runs against the BUILT dist/, on two tiny hand-written heap snapshots.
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
if (!fs.existsSync(path.join(dist, 'tools', 'diff-snapshots.js'))) {
  console.error('check-diff-snapshot-scopes: dist is missing; build first.');
  process.exit(1);
}
const {registerDiffSnapshots} = await import(
  pathToFileURL(path.join(dist, 'tools', 'diff-snapshots.js')).href
);
const {z} = await import('zod');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-scopes-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

/** A root holding `count` scope objects named `system / Context / scope @<id>`. */
function writeSnapshot(file, ids) {
  return writeObjects(
    file,
    ids.map(id => ({name: `system / Context / scope @${id}`, id, self: 16})),
  );
}

/** A root holding `count` objects of `self` bytes per `[name, count, self]`. */
function writeClasses(file, classes) {
  let id = 11;
  return writeObjects(
    file,
    classes.flatMap(([name, count, self]) =>
      Array.from({length: count}, () => ({name, id: (id += 2), self})),
    ),
  );
}

/** A root holding one object per `{name, id, self}`. */
function writeObjects(file, objects) {
  const strings = ['', 'p'];
  const nodes = [9, 0, 1, 0, objects.length, 0, 0];
  const edges = [];
  objects.forEach(({name, id, self}, i) => {
    let s = strings.indexOf(name);
    if (s < 0) s = strings.push(name) - 1;
    nodes.push(3, s, id, self, 0, 0, 0);
    edges.push(2, 1, 7 * (i + 1));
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
        node_count: objects.length + 1,
        edge_count: objects.length,
        trace_function_count: 0,
      },
      nodes,
      edges,
      trace_function_infos: [],
      trace_tree: [],
      samples: [],
      locations: [],
      strings,
    }),
  );
  return file;
}

async function diff(input) {
  let shape;
  let handler;
  registerDiffSnapshots({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const res = await handler(
    z.object(shape).parse({set_active: false, ...input}),
    {},
  );
  const text = res.content.map(c => c.text).join('\n');
  assert.notEqual(res.isError, true, text);
  return {text, data: res.structuredContent};
}

// Six classes grow by count with a few bytes each; one buffer grows by 80 MB
// at a flat count, and a blob class grows by bytes while its count falls.
const MB = 1024 * 1024;
const growthBefore = writeClasses(path.join(dir, 'growth-a.heapsnapshot'), [
  ['FixtureBuffer', 1, 1 * MB],
  ['FixtureBlob', 3, 1000],
  ...[1, 2, 3, 4, 5, 6].map(i => [`FixtureRecord${i}`, 10, 32]),
]);
const growthAfter = writeClasses(path.join(dir, 'growth-b.heapsnapshot'), [
  ['FixtureBuffer', 1, 81 * MB],
  ['FixtureBlob', 2, 5 * MB],
  ...[1, 2, 3, 4, 5, 6].map(i => [`FixtureRecord${i}`, 10 + 10 * i, 32]),
]);

test('bytes that grew at a flat count are not hidden by the count order', async () => {
  const {text, data} = await diff({
    before: growthBefore,
    after: growthAfter,
    identity: 'histogram',
  });
  // Default order unchanged: count growers first, the flat-count buffer after.
  assert.deepEqual(
    data.grew.map(r => r.name),
    [6, 5, 4, 3, 2, 1].map(i => `FixtureRecord${i}`).concat('FixtureBuffer'),
  );
  assert.equal(data.sort_by, 'count');
  const top = text.split('### Top byte growth')[1];
  assert.ok(top != null, text);
  const section = top.split('###')[0];
  assert.match(section, /FixtureBuffer[^\n]*\+0[^\n]*\+80\.0 MB/, section);
  assert.match(section, /FixtureBlob[^\n]*-1[^\n]*\+/, section);
  assert.deepEqual(
    data.top_byte_growth.slice(0, 2).map(r => r.name),
    ['FixtureBuffer', 'FixtureBlob'],
  );
  // The section follows the grew table, which keeps its place.
  assert.ok(
    text.indexOf('### Classes that grew') < text.indexOf('### Top byte growth'),
    text,
  );
});

test('sort_by delta_bytes leads with the byte growers', async () => {
  const {text, data} = await diff({
    before: growthBefore,
    after: growthAfter,
    identity: 'histogram',
    sort_by: 'delta_bytes',
  });
  assert.equal(data.sort_by, 'delta_bytes');
  assert.deepEqual(
    data.grew.slice(0, 2).map(r => r.name),
    ['FixtureBuffer', 'FixtureBlob'],
  );
  assert.ok(!data.shrunk.some(r => r.name === 'FixtureBlob'), text);
  assert.doesNotMatch(text, /### Top byte growth/, text);
  assert.match(text, /### Classes that grew \(by bytes\)/, text);
});

test('detail rows names the byte leaders too', async () => {
  const {text} = await diff({
    before: growthBefore,
    after: growthAfter,
    identity: 'histogram',
    detail: 'rows',
  });
  assert.match(text, /Top byte growth: `FixtureBuffer` \+80\.0 MB/, text);
});

test('no byte section when the byte leaders are the count leaders', async () => {
  const a = writeClasses(path.join(dir, 'same-a.heapsnapshot'), [
    ['FixtureRow', 10, 64],
  ]);
  const b = writeClasses(path.join(dir, 'same-b.heapsnapshot'), [
    ['FixtureRow', 50, 64],
  ]);
  const {text} = await diff({before: a, after: b, identity: 'histogram'});
  assert.doesNotMatch(text, /Top byte growth/, text);
});

test('a scope renumbered between captures is one class', async () => {
  // The same 3 scopes under other ids, plus 2 new ones.
  const before = writeSnapshot(path.join(dir, 'a.heapsnapshot'), [11, 13, 15]);
  const afterFile = writeSnapshot(
    path.join(dir, 'b.heapsnapshot'),
    [21, 23, 25, 27, 29],
  );
  let shape;
  let handler;
  registerDiffSnapshots({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const res = await handler(
    z.object(shape).parse({
      before,
      after: afterFile,
      detail: 'rows',
      set_active: false,
    }),
    {},
  );
  const text = res.content.map(c => c.text).join('\n');
  assert.notEqual(res.isError, true, text);
  assert.doesNotMatch(text, /scope @\d/, text);
  assert.match(text, /system \/ Context \/ scope @…[^\n]*3 → 5/, text);
});
