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
 * `memlab_allocation_sites({run_dir})` (tools/allocation-sites.ts): reads the
 * rung a round's run.json `alloc_rung` names, so a growing class is traced to
 * the line that allocated it, and says why when the round has none.
 *
 *   npm run build-pkg && node scripts/check-allocation-sites-run-dir.mjs
 *
 * Runs against the BUILT dist/, on a tiny hand-written snapshot with
 * allocation stacks.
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
if (!fs.existsSync(path.join(dist, 'tools', 'allocation-sites.js'))) {
  console.error(
    'check-allocation-sites-run-dir: dist/tools/allocation-sites.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerAllocationSites, allocRungOf} = await load(
  'tools/allocation-sites.js',
);
const {z} = await import('zod');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alloc-sites-run-dir-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

/**
 * A snapshot whose `GrowingItem` objects were allocated by `addItem` (called
 * from `onClick`) and whose `OldItem` objects predate tracking.
 */
function writeTrackedSnapshot(file) {
  const strings = [''];
  const str = s => {
    const i = strings.indexOf(s);
    return i >= 0 ? i : strings.push(s) - 1;
  };
  // [type, name, selfSize, children, traceNodeId]
  const nodes = [
    [9, '', 0, [1], 0],
    [3, 'Window [JSGlobalObject] / https://app.example.test/', 64, [], 0],
  ];
  const add = (name, n, trace) => {
    for (let i = 0; i < n; i++) {
      nodes[1][3].push(nodes.length);
      nodes.push([3, name, 24, [], trace]);
    }
  };
  add('GrowingItem', 3, 3);
  add('OldItem', 2, 0);
  add('setTimeout_$0', 2, 3);
  const flatNodes = [];
  const flatEdges = [];
  nodes.forEach(([type, name, size, kids, trace], i) => {
    flatNodes.push(type, str(name), i * 2 + 1, size, kids.length, trace, 0);
    kids.forEach((k, j) => flatEdges.push(2, str(`p${j}`), k * 7));
  });
  const script = str(
    'https://app.example.test/static/app.js?v=1&origin=https://cdn.example.test/x',
  );
  // function_id, name, script_name, script_id, line, column
  const infos = [
    [0, str('(root)'), 0, 0, 0, 0],
    [1, str('onClick'), script, 1, 10, 3],
    [2, str('addItem'), script, 1, 42, 7],
  ].flat();
  // id, function_info_index, count, size, children
  const tree = [1, 0, 0, 0, [2, 1, 0, 0, [3, 2, 3, 72, []]]];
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
    trace_function_info_fields: [
      'function_id',
      'name',
      'script_name',
      'script_id',
      'line',
      'column',
    ],
    trace_node_fields: [
      'id',
      'function_info_index',
      'count',
      'size',
      'children',
    ],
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
        trace_function_count: 3,
      },
      nodes: flatNodes,
      edges: flatEdges,
      trace_function_infos: infos,
      trace_tree: tree,
      samples: [],
      locations: [],
      strings,
    }),
  );
}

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

const sites = handlerOf(registerAllocationSites);

const round = path.join(tmp, 'round');
fs.mkdirSync(path.join(round, 'snapshots'), {recursive: true});
writeTrackedSnapshot(path.join(round, 'snapshots', 'rung_03_c45.heapsnapshot'));
fs.writeFileSync(
  path.join(round, 'run.json'),
  JSON.stringify({
    alloc_rung: {
      file: 'snapshots/rung_03_c45.heapsnapshot',
      rung: 3,
      cycles: 5,
    },
  }),
);
const untracked = path.join(tmp, 'untracked');
fs.mkdirSync(untracked);
fs.writeFileSync(path.join(untracked, 'run.json'), JSON.stringify({}));

test('alloc_rung is resolved against the round directory', () => {
  assert.deepEqual(allocRungOf(round), {
    file: path.join(round, 'snapshots', 'rung_03_c45.heapsnapshot'),
    rung: 3,
    cycles: 5,
  });
});

test('class_name on run_dir names the allocating line', async () => {
  const text = await sites({run_dir: round, class_name: '^GrowingItem$'});
  assert.match(
    text,
    /^Allocation-tracked rung: rung_03_c45\.heapsnapshot \(stacks recorded over its last 5 cycle/,
  );
  assert.match(
    text,
    /3 object\(s\) match; 3 have an allocation stack, from 1 distinct stack/,
  );
  assert.match(text, /→ addItem \(app\.js:42:7\)/);
  assert.match(text, /onClick \(app\.js:10:3\)/);
});

test('a class name with `$` matches as written', async () => {
  const text = await sites({run_dir: round, class_name: 'setTimeout_$0'});
  assert.match(text, /2 object\(s\) match; 2 have an allocation stack/);
});

test('objects older than tracking are counted as untraced', async () => {
  const text = await sites({run_dir: round, class_name: 'Item$'});
  assert.match(text, /5 object\(s\) match; 3 have an allocation stack/);
  assert.match(text, /2 were allocated before tracking started/);
});

test('a round without alloc_rung says how to get one', async () => {
  const text = await sites({run_dir: untracked, class_name: 'X'});
  assert.match(text, /records no `alloc_rung`/);
});
