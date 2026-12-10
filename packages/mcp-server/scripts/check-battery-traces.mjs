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
 * Unit tests for the battery's retainer traces of the leak report's top
 * candidates (tools/analysis-battery.ts `traceSteps`, `withTraceSteps`,
 * `traceTargetFor`, `traceTargetsOf`).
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
const built = path.join(here, '..', 'dist', 'tools', 'analysis-battery.js');
if (!fs.existsSync(built)) {
  console.error(
    'check-battery-traces: dist/tools/analysis-battery.js is missing; build first.',
  );
  process.exit(1);
}
const {
  traceSteps,
  withTraceSteps,
  traceTargetFor,
  traceTargetsOf,
  outputStems,
  closureCohortStep,
  closureTargetFor,
} = await import(pathToFileURL(built).href);

const target = (cls, id, snapshot = '/r/rung_03.heapsnapshot') => ({
  class: cls,
  type: 'object',
  node_id: id,
  snapshot,
});

test('one step per rank, each with its own output file', () => {
  const steps = traceSteps(3);
  assert.deepEqual(
    steps.map(s => s.traceRank),
    [0, 1, 2],
  );
  assert.deepEqual(outputStems(steps), [
    'memlab_retainer_trace.1',
    'memlab_retainer_trace.2',
    'memlab_retainer_trace.3',
  ]);
  assert.deepEqual(traceSteps(0), []);
});

test('the traces run right after the deep dive loads the final rung', () => {
  const plan = [
    {tool: 'memlab_leak_report', args: {}},
    {tool: 'memlab_load_snapshot', args: {}},
    {tool: 'memlab_app_heap', args: {}},
  ];
  assert.deepEqual(
    withTraceSteps(plan, traceSteps(2)).map(s => s.stem ?? s.tool),
    [
      'memlab_leak_report',
      'memlab_load_snapshot',
      'memlab_retainer_trace.1',
      'memlab_retainer_trace.2',
      'memlab_app_heap',
    ],
  );
});

test('a plan with no load gets no traces', () => {
  const plan = [{tool: 'memlab_leak_report', args: {}}];
  assert.equal(withTraceSteps(plan, traceSteps(3)), plan);
});

test('a rank past the targets the report named traces nothing', () => {
  const targets = [target('Foo', 11)];
  assert.equal(
    traceTargetFor(targets, 0, '/r/rung_03.heapsnapshot')?.node_id,
    11,
  );
  assert.equal(traceTargetFor(targets, 1, '/r/rung_03.heapsnapshot'), null);
  assert.equal(traceTargetFor([], 0, '/r/rung_03.heapsnapshot'), null);
});

test('an id from another rung is not traced in the final one', () => {
  const targets = [target('Foo', 11, '/r/rung_02.heapsnapshot')];
  assert.equal(traceTargetFor(targets, 0, '/r/rung_03.heapsnapshot'), null);
  // The same file spelled differently is the same rung.
  assert.equal(
    traceTargetFor(
      [target('Foo', 11, '/r/x/../rung_03.heapsnapshot')],
      0,
      '/r/rung_03.heapsnapshot',
    )?.class,
    'Foo',
  );
});

test('targets are read from the structured result, or are none', () => {
  const targets = [target('Foo', 11)];
  assert.deepEqual(
    traceTargetsOf({content: [], structuredContent: {trace_targets: targets}}),
    targets,
  );
  assert.deepEqual(traceTargetsOf({content: []}), []);
  assert.deepEqual(traceTargetsOf(null), []);
  assert.deepEqual(
    traceTargetsOf({structuredContent: {trace_targets: 'x'}}),
    [],
  );
});

test('the closure cohort step reads the first closure candidate on the final rung', () => {
  const step = closureCohortStep('/r/rung_00.heapsnapshot');
  assert.equal(step.tool, 'memlab_growth_cohort');
  assert.equal(step.stem, 'closure_growth_by_module');
  assert.deepEqual(step.args, {
    node_type: 'closure',
    group_by: 'source_module',
    baseline_path: '/r/rung_00.heapsnapshot',
    cohort: 2000,
  });
  const targets = [
    {
      class: 'Item',
      type: 'object',
      node_id: 1,
      snapshot: '/r/rung_03.heapsnapshot',
    },
    {
      class: '',
      type: 'closure',
      node_id: 2,
      snapshot: '/r/rung_02.heapsnapshot',
    },
    {
      class: 'e',
      type: 'closure',
      node_id: 3,
      snapshot: '/r/rung_03.heapsnapshot',
    },
  ];
  assert.equal(closureTargetFor(targets, '/r/rung_03.heapsnapshot').class, 'e');
  assert.equal(
    closureTargetFor(targets.slice(0, 2), '/r/rung_03.heapsnapshot'),
    null,
  );
});
