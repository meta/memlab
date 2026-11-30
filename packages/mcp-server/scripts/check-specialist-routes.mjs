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
 * Growth class → specialist tool routing (src/specialist-routes.ts): each
 * growing family names its tool with arguments filled in, every argument is
 * in that tool's schema, and round_digest's doc section fills its Next line.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'specialist-routes.js'))) {
  console.error(
    'check-specialist-routes: dist/specialist-routes.js is missing.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {routesFor, renderRoutes, rowFromLabel, callText} = await load(
  'specialist-routes.js',
);

const paths = ['/r/rung_00_c0.heapsnapshot', '/r/rung_01_c50.heapsnapshot'];
const ctx = {runDir: '/r', paths};
const toolsOf = routes => routes.flatMap(r => r.calls.map(c => c.tool));

test('a native EventListener row routes to duplicate_subscriptions over first and last rung', () => {
  const routes = routesFor(
    [
      {name: 'EventListener', type: 'native', netCount: 3100, perCycle: 62},
      {name: 'V8EventListener', type: 'native', netCount: 3100},
    ],
    ctx,
  );
  assert.equal(routes.length, 1);
  assert.equal(routes[0].rows.length, 2);
  assert.deepEqual(routes[0].calls, [
    {tool: 'memlab_duplicate_subscriptions', args: {paths}},
  ]);
  const [line] = renderRoutes(routes);
  assert.match(
    line,
    /^- \*\*DOM listeners\*\* \(EventListener \+62\/cycle, V8EventListener \+3100\)/,
  );
  assert.match(
    line,
    /`memlab_duplicate_subscriptions\(\{paths: \["\/r\/rung_00_c0.heapsnapshot", "\/r\/rung_01_c50.heapsnapshot"\]\}\)`/,
  );
});

test('each family routes to its specialist, one route per family', () => {
  const routes = routesFor(
    [
      {name: 'Detached <div>', type: 'native', exampleId: 77},
      {name: 'Detached HTMLDivElement', type: 'native'},
      {name: 'Promise', type: 'object'},
      {name: 'blink::DOMTimer', type: 'native'},
      {name: 'FiberNode', type: 'object'},
      {
        name: 'Object',
        type: 'object',
        props: ['action', 'hasEagerState', 'lane', 'next'],
      },
      {
        name: 'Object',
        type: 'object',
        props: [
          'callback',
          'expirationTime',
          'id',
          'priorityLevel',
          'sortIndex',
          'startTime',
        ],
      },
      {name: 'Map', type: 'object'},
      {name: 'KeyframeEffect', type: 'native'},
      {name: 'MutationObserverRegistration', type: 'native'},
      {name: 'native_bind', type: 'closure'},
      {name: '(concatenated string)', type: 'concatenated string'},
      {name: 'Object', type: 'object', props: ['a', 'b']},
    ],
    ctx,
  );
  assert.deepEqual(
    routes.map(r => r.id),
    [
      'detached',
      'promises',
      'timers',
      'update_queues',
      'collections',
      'observers',
      'bound',
    ],
  );
  const by = Object.fromEntries(routes.map(r => [r.id, r]));
  assert.equal(by.detached.rows.length, 2);
  assert.deepEqual(by.detached.calls, [
    {tool: 'memlab_detached_dom', args: {run_dir: '/r'}},
    {tool: 'memlab_load_snapshot', args: {file_path: paths[1]}},
    {
      tool: 'memlab_detached_dom',
      args: {group_by: 'dominator', baseline: paths[0]},
    },
    {tool: 'memlab_island_doors', args: {seed_node_ids: [77]}},
  ]);
  assert.deepEqual(by.promises.calls, [
    {tool: 'memlab_pending_promises', args: {run_dir: '/r'}},
  ]);
  assert.deepEqual(toolsOf([by.timers]), [
    'memlab_load_snapshot',
    'memlab_timers',
  ]);
  assert.equal(by.timers.rows.length, 2);
  assert.equal(by.update_queues.rows.length, 2);
  assert.deepEqual(toolsOf([by.update_queues]), ['memlab_react_update_queues']);
  assert.deepEqual(toolsOf([by.collections]), ['memlab_collection_diff']);
  assert.deepEqual(toolsOf([by.bound]), ['memlab_bound_functions']);
  assert.equal(by.observers.rows.length, 2);
  assert.deepEqual(by.observers.calls, [
    {tool: 'memlab_observer_census', args: {run_dir: '/r'}},
  ]);
});

test('without a round directory the ladder tools get paths', () => {
  const [r] = routesFor([{name: 'Promise', type: 'object'}], {paths});
  assert.equal(
    callText(r.calls[0]),
    `memlab_pending_promises({paths: ${JSON.stringify(paths).replace(/,/g, ', ')}})`,
  );
  assert.deepEqual(
    routesFor([{name: 'Promise', type: 'object'}], {paths: []}),
    [],
  );
  // A one-rung segment (the last split right before the last rung) has
  // nothing to compare against.
  assert.deepEqual(
    routesFor([{name: 'EventListener', type: 'native'}], {
      runDir: '/r1',
      paths: [paths[paths.length - 1]],
    }),
    [],
  );
});

test('every routed argument is in the target tool schema', async () => {
  const shapes = new Map();
  const server = {
    tool: (name, _d, shape) => shapes.set(name, shape),
    registerTool: (name, cfg) => shapes.set(name, cfg.inputSchema ?? {}),
  };
  for (const [file, fn] of [
    ['duplicate-subscriptions.js', 'registerDuplicateSubscriptions'],
    ['detached-dom.js', 'registerDetachedDom'],
    ['island-doors.js', 'registerIslandDoors'],
    ['pending-promises.js', 'registerPendingPromises'],
    ['timers.js', 'registerTimers'],
    ['load-snapshot.js', 'registerLoadSnapshot'],
    ['react-update-queues.js', 'registerReactUpdateQueues'],
    ['collection-diff.js', 'registerCollectionDiff'],
    ['bound-functions.js', 'registerBoundFunctions'],
    ['observer-census.js', 'registerObserverCensus'],
  ]) {
    const mod = await load(`tools/${file}`);
    assert.equal(typeof mod[fn], 'function', `${file} exports ${fn}`);
    mod[fn](server);
  }
  const rows = [
    'EventListener',
    'Detached <div>',
    'Promise',
    'blink::DOMTimer',
    'FiberNode',
    'Map',
    'native_bind',
    'KeyframeEffect',
  ].map(name => ({
    name,
    type:
      name === 'native_bind'
        ? 'closure'
        : name === 'KeyframeEffect'
          ? 'native'
          : 'object',
    exampleId: 5,
  }));
  const calls = [...routesFor(rows, ctx), ...routesFor(rows, {paths})].flatMap(
    r => r.calls,
  );
  assert.ok(calls.length >= 10);
  for (const c of calls) {
    const shape = shapes.get(c.tool);
    assert.ok(shape, `${c.tool} registered`);
    for (const key of Object.keys(c.args)) {
      assert.ok(key in shape, `${c.tool} has no \`${key}\``);
    }
  }
});

test('round_digest doc_markdown fills Next from the leak report candidates', async () => {
  const {registerRoundDigest} = await load('tools/round-digest.js');
  let handler = null;
  registerRoundDigest({
    tool: (name, _d, _s, h) => {
      if (name === 'memlab_round_digest') handler = h;
    },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'specialist-routes-'));
  const rungs = [0, 50].map((c, i) => ({
    index: i,
    path: path.join(dir, `rung_0${i}_c${c}.heapsnapshot`),
    cycles: c,
    post_gc_heap_mb: 200 + i,
  }));
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({run_id: 'r1', rungs, totals: {cycles: 50}}),
  );
  fs.mkdirSync(path.join(dir, 'analysis'));
  fs.writeFileSync(
    path.join(dir, 'analysis', 'memlab_leak_report.txt'),
    [
      '## Leak report (2 snapshots)',
      '',
      '|Class|Type|#1|#2|Δ count|Verdict hint|',
      '|---|---|--:|--:|--:|---|',
      '|EventListener|native|100|3,200|+3,100|↑ every step — LEAK candidate|',
      '|Promise|object|10|20|+10|one-time|',
      '',
    ].join('\n'),
  );
  try {
    const args = {
      run_dir: dir,
      include_analysis: true,
      max_metrics: 25,
      format: 'doc_markdown',
    };
    const r = await handler(args, {});
    const text = r.content.map(c => c.text).join('\n');
    assert.match(
      text,
      /- \*\*Next:\*\* `memlab_duplicate_subscriptions\(\{paths: \[.*rung_00_c0\.heapsnapshot", ".*rung_01_c50\.heapsnapshot"\]\}\)` \(dom listeners\)/,
    );
    assert.doesNotMatch(text, /pending_promises/);
    fs.rmSync(path.join(dir, 'analysis', 'memlab_leak_report.txt'));
    const r2 = await handler(args, {});
    assert.match(
      r2.content.map(c => c.text).join('\n'),
      /- \*\*Next:\*\* TODO/,
    );
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('rowFromLabel takes the last parenthesized group as the type', () => {
  assert.deepEqual(rowFromLabel('EventListener (native)'), {
    name: 'EventListener',
    type: 'native',
  });
  assert.deepEqual(rowFromLabel('(sliced string) (sliced string)'), {
    name: '(sliced string)',
    type: 'sliced string',
  });
  assert.equal(rowFromLabel('no type'), null);
});
