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
 * Source-map symbolication (source-map.ts): the base64 VLQ decoder, lookup in
 * a hand-made map, how a map is found for a script (directory, pattern, one
 * file), and its use in `memlab_allocation_sites` frames and closure names.
 *
 *   npm run build-pkg && node scripts/check-source-map.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

delete process.env.MEMLAB_SOURCEMAP_DIR;
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'source-map.js'))) {
  console.error(
    'check-source-map: dist/source-map.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {
  SourceMap,
  decodeVlqSegment,
  mapPathsFor,
  setSessionSourceMap,
  sourceMapFor,
  symbolicate,
} = await load('source-map.js');
const {formatFrame} = await load('allocation-traces.js');
const {closurePosition, originalClosureName} = await load('source-position.js');
const {registerAllocationSites} = await load('tools/allocation-sites.js');
const {runEval} = await load('tools/eval.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const heapAnalysis = (await import('@memlab/heap-analysis')).default;
const {z} = await import('zod');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'source-map-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(values) {
  return values
    .map(v => {
      let n = v < 0 ? (-v << 1) | 1 : v << 1;
      let out = '';
      do {
        let digit = n & 31;
        n >>>= 5;
        if (n > 0) digit |= 32;
        out += B64[digit];
      } while (n > 0);
      return out;
    })
    .join('');
}

/**
 * A map for one generated line, `function t(e){return new n(e)}...`:
 * column 0 is `handleClick` at src/handlers.ts 1:0, column 9 is
 * `createItem` at 3:2, column 30 is `Item` in src/item.ts 0:0; line 1
 * holds one segment with no source.
 */
const MAP = {
  version: 3,
  file: 'app.js',
  sourceRoot: 'webpack:///',
  sources: ['src/handlers.ts', 'src/item.ts'],
  names: ['handleClick', 'createItem', 'Item'],
  mappings:
    [vlq([0, 0, 1, 0, 0]), vlq([9, 0, 2, 2, 1]), vlq([21, 1, -3, -2, 1])].join(
      ',',
    ) +
    ';' +
    vlq([4]),
};
fs.writeFileSync(path.join(dir, 'app.js.map'), JSON.stringify(MAP));
const SCRIPT = 'https://app.example.test/static/app.js?v=3';

test('base64 VLQ segments decode to signed integers', () => {
  assert.deepEqual(decodeVlqSegment('A'), [0]);
  assert.deepEqual(decodeVlqSegment('C'), [1]);
  assert.deepEqual(decodeVlqSegment('D'), [-1]);
  assert.deepEqual(decodeVlqSegment('gB'), [16]);
  assert.deepEqual(decodeVlqSegment('AAgBC'), [0, 0, 16, 1]);
  assert.deepEqual(decodeVlqSegment(vlq([123456, -98765])), [123456, -98765]);
  assert.throws(() => decodeVlqSegment('g'), /truncated/);
  assert.throws(() => decodeVlqSegment('A*'), /invalid/);
});

test('lookup takes the segment at or before the column', () => {
  const m = new SourceMap(MAP);
  assert.deepEqual(m.lookup(0, 0), {
    source: 'webpack:///src/handlers.ts',
    line: 1,
    column: 0,
    name: 'handleClick',
  });
  assert.deepEqual(m.lookup(0, 12), {
    source: 'webpack:///src/handlers.ts',
    line: 3,
    column: 2,
    name: 'createItem',
  });
  assert.equal(m.lookup(0, 40).source, 'webpack:///src/item.ts');
  assert.equal(m.lookup(1, 9), null, 'a segment with no source');
  assert.equal(m.lookup(7, 0), null, 'past the last line');
  assert.throws(() => new SourceMap({version: 3, sections: []}), /sections/);
});

test('a map is found by directory, pattern or file; none without a spec', () => {
  assert.deepEqual(mapPathsFor(SCRIPT, dir), [
    path.join(dir, 'app.js.map'),
    path.join(dir, 'static/app.js.map'),
  ]);
  assert.deepEqual(mapPathsFor(SCRIPT, '/maps/{path}.map'), [
    '/maps/static/app.js.map',
  ]);
  const want = {
    source: 'webpack:///src/handlers.ts',
    line: 4,
    column: 3,
    name: 'createItem',
  };
  assert.deepEqual(symbolicate(SCRIPT, 1, 11, dir), want);
  assert.deepEqual(symbolicate(SCRIPT, 1, 11, `${dir}/{file}.map`), want);
  assert.deepEqual(
    symbolicate(SCRIPT, 1, 11, path.join(dir, 'app.js.map')),
    want,
  );
  assert.equal(
    symbolicate(
      'https://app.example.test/other.js',
      1,
      11,
      path.join(dir, 'app.js.map'),
    ),
    null,
    'one map file applies only to the script it names',
  );
  assert.equal(symbolicate(SCRIPT, 1, 11), null);
  assert.equal(
    symbolicate('https://app.example.test/none.js', 1, 1, dir),
    null,
  );
  setSessionSourceMap(dir);
  assert.deepEqual(symbolicate(SCRIPT, 1, 11), want);
  setSessionSourceMap('');
  assert.equal(symbolicate(SCRIPT, 1, 11), null);
});

test('a map written after a miss is found once the session map is set again', () => {
  const late = fs.mkdtempSync(path.join(dir, 'late-'));
  setSessionSourceMap(late);
  assert.equal(symbolicate(SCRIPT, 1, 11), null);
  fs.writeFileSync(path.join(late, 'app.js.map'), JSON.stringify(MAP));
  setSessionSourceMap(late);
  assert.equal(symbolicate(SCRIPT, 1, 11)?.name, 'createItem');
  setSessionSourceMap('');
});

test('a single map file without `file` applies only to the script its name names', () => {
  const {file: _drop, ...noFile} = MAP;
  const named = path.join(dir, 'app.js.nofile');
  fs.mkdirSync(named, {recursive: true});
  const mapPath = path.join(named, 'app.js.map');
  fs.writeFileSync(mapPath, JSON.stringify(noFile));
  assert.equal(symbolicate(SCRIPT, 1, 11, mapPath)?.name, 'createItem');
  assert.equal(
    symbolicate('https://app.example.test/vendor.js', 1, 11, mapPath),
    null,
  );
});

test('setting the session map again reloads a map that failed to parse', () => {
  const bad = fs.mkdtempSync(path.join(dir, 'bad-'));
  const file = path.join(bad, 'app.js.map');
  const now = Date.now;
  Date.now = () => 10_000;
  try {
    setSessionSourceMap(bad);
    fs.writeFileSync(file, JSON.stringify({version: 3, sections: []}));
    assert.equal(symbolicate(SCRIPT, 1, 11), null);
    fs.writeFileSync(file, JSON.stringify(MAP));
    setSessionSourceMap(bad);
    assert.equal(symbolicate(SCRIPT, 1, 11)?.name, 'createItem');
  } finally {
    Date.now = now;
    setSessionSourceMap('');
  }
});

test('a fast cache hit protects a hot map from eviction', () => {
  const cacheDir = fs.mkdtempSync(path.join(dir, 'cache-'));
  const scripts = Array.from({length: 9}, (_, i) => `bundle-${i}.js`);
  for (const script of scripts) {
    fs.writeFileSync(path.join(cacheDir, `${script}.map`), JSON.stringify(MAP));
  }
  const now = Date.now;
  Date.now = () => 20_000;
  try {
    const maps = scripts.slice(0, 8).map(s => sourceMapFor(s, cacheDir));
    assert.ok(maps.every(Boolean));
    assert.equal(sourceMapFor(scripts[0], cacheDir), maps[0]);
    assert.ok(sourceMapFor(scripts[8], cacheDir));
    assert.equal(sourceMapFor(scripts[0], cacheDir), maps[0]);
    assert.notEqual(sourceMapFor(scripts[1], cacheDir), maps[1]);
  } finally {
    Date.now = now;
  }
});

test('a frame shows the original name and place, then the built one', () => {
  const frame = {name: 'n', script: SCRIPT, line: 1, column: 11};
  assert.equal(formatFrame(frame), 'n (app.js?v=3:1:11)');
  assert.equal(
    formatFrame(frame, symbolicate(SCRIPT, 1, 11, dir)),
    'createItem (handlers.ts:4:3) [app.js?v=3:1:11]',
  );
});

/** A tracked snapshot whose one stack is `n` (app.js:1:11) under `t` (1:1). */
function writeTrackedSnapshot(file) {
  const strings = [''];
  const str = s => {
    const i = strings.indexOf(s);
    return i >= 0 ? i : strings.push(s) - 1;
  };
  const nodes = [
    [9, '', 0, [1], 0],
    [3, 'Window [JSGlobalObject] / https://app.example.test/', 64, [2], 0],
    [3, 'MappedItem', 24, [], 3],
  ];
  const flatNodes = [];
  const flatEdges = [];
  nodes.forEach(([type, name, size, kids, trace], i) => {
    flatNodes.push(type, str(name), i * 2 + 1, size, kids.length, trace, 0);
    kids.forEach((k, j) => flatEdges.push(2, str(`p${j}`), k * 7));
  });
  const script = str(SCRIPT);
  const infos = [
    [0, str('(root)'), 0, 0, 0, 0],
    [1, str('t'), script, 1, 1, 1],
    [2, str('n'), script, 1, 1, 11],
  ].flat();
  const tree = [1, 0, 0, 0, [2, 1, 0, 0, [3, 2, 1, 24, []]]];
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
  return file;
}

test('memlab_allocation_sites symbolicates frames with source_map', async () => {
  let shape;
  let handler;
  registerAllocationSites({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const file = writeTrackedSnapshot(path.join(dir, 'tracked.heapsnapshot'));
  const run = async args => {
    const res = await withSnapshotAt(file, () =>
      handler(z.object(shape).parse(args), {}),
    );
    return res;
  };
  const plain = await run({class_name: '^MappedItem$'});
  assert.match(plain.content[0].text, /→ n \(app\.js\?v=3:1:11\)/);
  const mapped = await run({class_name: '^MappedItem$', source_map: dir});
  const text = mapped.content[0].text;
  assert.match(
    text,
    /→ createItem \(handlers\.ts:4:3\) \[app\.js\?v=3:1:11\]/,
    text,
  );
  assert.match(
    text,
    /handleClick \(handlers\.ts:2:1\) \[app\.js\?v=3:1:1\]/,
    text,
  );
  assert.deepEqual(mapped.structuredContent.sites[0].stack[0].original, {
    source: 'webpack:///src/handlers.ts',
    line: 4,
    column: 3,
    name: 'createItem',
  });

  const broken = fs.mkdtempSync(path.join(dir, 'broken-'));
  fs.writeFileSync(
    path.join(broken, 'app.js.map'),
    JSON.stringify({version: 3, sections: []}),
  );
  const result = await run({class_name: '^MappedItem$', source_map: broken});
  const warning = /was found but not used:.*sections/;
  assert.match(result.content[0].text, warning);
  const noFrames = await run({class_name: '^NoSuchClass$', source_map: broken});
  assert.doesNotMatch(noFrames.content[0].text, warning);
  const single = await run({node_id: 5, source_map: broken});
  assert.match(single.content[0].text, warning);
});

/** A closure `t` of app.js at 0-based 0:10, through its SharedFunctionInfo. */
function writeClosureSnapshot(file) {
  const strings = [''];
  const str = x => {
    const i = strings.indexOf(x);
    return i >= 0 ? i : strings.push(x) - 1;
  };
  const PROPERTY = 2;
  const INTERNAL = 3;
  // [type, name, edges: [edgeType, name, toIndex]]
  const nodes = [
    [9, '', [[PROPERTY, 'g', 1]]],
    [
      3,
      'Window [JSGlobalObject] / https://app.example.test/',
      [[PROPERTY, 'handler', 2]],
    ],
    [5, 't', [[INTERNAL, 'shared', 3]]],
    [4, 'system / SharedFunctionInfo', [[INTERNAL, 'script', 4]]],
    [4, `system / Script / ${SCRIPT}`, []],
  ];
  const flatNodes = [];
  const flatEdges = [];
  nodes.forEach(([type, name, edges], i) => {
    flatNodes.push(type, str(name), i * 2 + 1, 32, edges.length, 0, 0);
    for (const [t, n, to] of edges) flatEdges.push(t, str(n), to * 7);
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
    location_fields: ['object_index', 'script_id', 'line', 'column'],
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
      locations: [2, 7, 0, 10],
      strings,
    }),
  );
  return file;
}

test('a closure is named and placed from the session map', async () => {
  const snap = await heapAnalysis.getFullHeapFromFile(
    writeClosureSnapshot(path.join(dir, 'closure.heapsnapshot')),
  );
  const fn = snap.getNodeById(5);
  assert.deepEqual(
    [fn.name, fn.type, fn.location?.line, fn.location?.column],
    ['t', 'closure', 0, 10],
  );
  assert.equal(closurePosition(fn), 'app.js:1:11');
  assert.equal(originalClosureName(fn), null);
  setSessionSourceMap(dir);
  try {
    assert.equal(originalClosureName(fn), 'createItem');
    assert.equal(
      closurePosition(fn),
      'createItem (handlers.ts:4:3) [app.js:1:11]',
    );
    let src;
    await withSnapshotAt(path.join(dir, 'closure.heapsnapshot'), () =>
      runEval({
        code: 'result = helpers.sourceOf(5);',
        onResult: v => {
          src = JSON.parse(JSON.stringify(v));
        },
      }),
    );
    assert.deepEqual(src.original, {
      source: 'webpack:///src/handlers.ts',
      line: 4,
      column: 3,
      name: 'createItem',
    });
  } finally {
    setSessionSourceMap(null);
  }
  assert.equal(closurePosition(fn), 'app.js:1:11');
});
