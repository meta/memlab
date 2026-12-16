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
 * Every tool in `ROW_JSON_TOOLS` gets its `format` parameter from the
 * guardrail's registration, and `format: "json"` returns its typed
 * `structuredContent` rows: query_objects, find_nodes_by_class,
 * retainer_trace, shape_histogram and duplicated_strings as well as the
 * original three.
 *
 *   npm run build-pkg && node scripts/check-row-json-tools.mjs
 *
 * Runs against the BUILT dist/. The snapshot is a real heap snapshot of this
 * process.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {installAnalysisGuardrail, ROW_JSON_TOOLS} = await load('guardrail.js');

class RowJsonFixture {
  constructor(i) {
    this.label = `row-json-duplicate-${i % 3}`.repeat(4);
    this.i = i;
  }
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'row-json-tools-'));
globalThis.__rowJsonFixture = Array.from(
  {length: 300},
  (_, i) => new RowJsonFixture(i),
);
const file = v8.writeHeapSnapshot(path.join(dir, 'rows.heapsnapshot'));
delete globalThis.__rowJsonFixture;

const hs = await load('heap-state.js');
const heapAnalysis = (await import('@memlab/heap-analysis')).default;
const snap = await heapAnalysis.getFullHeapFromFile(file);
hs.setSnapshot(
  snap,
  file,
  {
    fileName: 'rows.heapsnapshot',
    nodeCount: snap.nodes.length,
    edgeCount: snap.edges.length,
    totalSize: 0,
    env: 'browser',
  },
  {replace: false},
);

const handlers = new Map();
let wrapped = null;
const server = {
  server: {
    setRequestHandler: (_s, h) => {
      wrapped = h;
    },
  },
  tool: (...a) => {
    handlers.set(a[0], {shape: a[2], handler: a[a.length - 1]});
    return {};
  },
};
installAnalysisGuardrail(server);
server.server.setRequestHandler({}, async req => {
  const {shape, handler} = handlers.get(req.params.name);
  return handler(z.object(shape).parse(req.params.arguments ?? {}), {});
});
const call = (name, args) =>
  wrapped({method: 'tools/call', params: {name, arguments: args}}, {});
for (const [mod, fn] of [
  ['query-objects', 'registerQueryObjects'],
  ['find-nodes-by-class', 'registerFindNodesByClass'],
  ['retainer-trace', 'registerRetainerTrace'],
  ['shape-histogram', 'registerShapeHistogram'],
  ['duplicated-strings', 'registerDuplicatedStrings'],
  ['largest-objects', 'registerLargestObjects'],
]) {
  (await load(`tools/${mod}.js`))[fn](server);
}

const NEW = [
  'memlab_query_objects',
  'memlab_find_nodes_by_class',
  'memlab_retainer_trace',
  'memlab_shape_histogram',
  'memlab_duplicated_strings',
];

test('the new tools are row-JSON tools and get `format` at registration', () => {
  for (const name of [...NEW, 'memlab_largest_objects']) {
    assert.ok(ROW_JSON_TOOLS.has(name), name);
    assert.ok('format' in handlers.get(name).shape, name);
  }
});

const json = async (name, args) => {
  const res = await call(name, {...args, format: 'json'});
  assert.ok(!res.isError, res.content[0].text);
  const parsed = JSON.parse(res.content[0].text);
  assert.equal(parsed.tool, name);
  return parsed;
};

test('format "json" returns the typed rows', async () => {
  const found = await json('memlab_find_nodes_by_class', {
    class_name: 'RowJsonFixture',
  });
  assert.ok(found.objects.length > 0);
  const id = found.objects[0].id;
  const queried = await json('memlab_query_objects', {
    class_name: 'RowJsonFixture',
  });
  assert.ok(Array.isArray(Object.values(queried).find(Array.isArray)));
  // Rows when the node has a path, else the reply's text as `message`.
  const trace = await json('memlab_retainer_trace', {node_id: id});
  assert.ok(
    trace.mode === 'shortest' || typeof trace.message === 'string',
    JSON.stringify(trace),
  );
  const shapes = await json('memlab_shape_histogram', {});
  assert.ok(Array.isArray(shapes.shapes));
  const strings = await json('memlab_duplicated_strings', {});
  assert.ok(Array.isArray(strings.strings));
  // Markdown stays the default.
  const md = await call('memlab_shape_histogram', {});
  assert.throws(() => JSON.parse(md.content[0].text));
  fs.rmSync(dir, {recursive: true, force: true});
});
