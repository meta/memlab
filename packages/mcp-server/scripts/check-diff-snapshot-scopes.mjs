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
 * same scope in two captures is one class, not one gone and one new.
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
  const strings = ['', 'p'];
  const nodes = [9, 0, 1, 0, ids.length, 0, 0];
  const edges = [];
  ids.forEach((id, i) => {
    strings.push(`system / Context / scope @${id}`);
    nodes.push(3, strings.length - 1, id, 16, 0, 0, 0);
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
        node_count: ids.length + 1,
        edge_count: ids.length,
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
