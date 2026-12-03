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
 * Unit tests for `segment: "each"` (segment-each.ts): on an A/B round a ladder
 * tool called with only `run_dir` runs once per arm and prints OFF / ON
 * sections instead of refusing; an explicit segment, `"all"`, or a split run
 * that is not an A/B round is passed through.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/. The census test reads real heap snapshots of
 * this process, one pair per arm.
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
if (!fs.existsSync(path.join(dist, 'segment-each.js'))) {
  console.error(
    'check-segment-each: dist/segment-each.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {eachSections, withSegmentEach} = await load('segment-each.js');
const {registerCensusDiff} = await load('tools/census-diff.js');

const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

/** The tool's handler, with its schema's defaults applied as the SDK does. */
function handlerOf(register) {
  let handler;
  let shape;
  register({
    tool: (_name, _description, schema, cb) => {
      shape = schema;
      handler = cb;
    },
  });
  return args => handler(z.object(shape).parse(args));
}

const textOf = r => r.content.map(c => c.text ?? '').join('\n');

class ArmFixtureRecord {
  constructor(i) {
    this.i = i;
  }
}

/**
 * A round of 4 rungs. With `ab`, rungs 0-1 are the OFF arm and 2-3 the ON
 * arm; without it, the page reloaded after rung 1. With `snapshots`, the OFF
 * arm grows 40 records per rung and the ON arm none.
 */
function writeRound({ab, snapshots = false, onRungs = 2}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'segment-each-'));
  fs.mkdirSync(path.join(dir, 'snapshots'));
  const plan = [10, 50, 50, 50].slice(0, 2 + onRungs);
  const rungs = plan.map((n, index) => {
    const file = path.join(
      dir,
      'snapshots',
      `rung_0${index}_c${index * 10}.heapsnapshot`,
    );
    if (snapshots) {
      globalThis.__armFixture = Array.from(
        {length: n},
        (_, i) => new ArmFixtureRecord(i),
      );
      v8.writeHeapSnapshot(file);
    } else {
      fs.writeFileSync(file, '');
    }
    return {index, path: file, cycles: index * 10};
  });
  delete globalThis.__armFixture;
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs,
      totals: {cycles: (plan.length - 1) * 10},
      ...(ab
        ? {
            ab: {
              off: {prop: 'p', value: false, rungs: [0, 1]},
              on: {
                prop: 'p',
                value: true,
                rungs: onRungs === 2 ? [2, 3] : [2],
              },
            },
          }
        : {ladder_splits_after_rung: [1]}),
    }),
  );
  return dir;
}

test('an A/B round defaults to one section per arm', () => {
  const dir = writeRound({ab: true});
  const s = eachSections({run_dir: dir});
  assert.deepEqual(
    s.map(x => [x.label, x.segment.index, x.segment.paths.length]),
    [
      ['OFF', 0, 2],
      ['ON', 1, 2],
    ],
  );
  assert.equal(eachSections({run_dir: dir, segment: 1}), null);
  assert.equal(eachSections({run_dir: dir, segment: 'all'}), null);
  assert.equal(eachSections({paths: ['a', 'b']}), null);
});

test('a reload split is opt-in and named by segment', () => {
  const dir = writeRound({ab: false});
  assert.equal(eachSections({run_dir: dir}), null);
  assert.deepEqual(
    eachSections({run_dir: dir, segment: 'each'}).map(x => x.label),
    ['segment 0', 'segment 1'],
  );
});

test('the wrapper runs each arm, nests its headings, keeps a failed arm', async () => {
  const dir = writeRound({ab: true});
  const seen = [];
  const inner = async params => {
    seen.push(params.segment);
    if (params.segment === 1) throw new Error('arm failed');
    return {content: [{type: 'text', text: '## Report\n\nrow'}]};
  };
  const r = await withSegmentEach('memlab_leak_report', inner)({run_dir: dir});
  assert.deepEqual(seen, [0, 1]);
  const text = textOf(r);
  assert.match(text, /## OFF arm \(segment 0\): rungs 0-1/);
  assert.match(text, /### Report/);
  assert.match(text, /## ON arm \(segment 1\)[\s\S]*Error: arm failed/);
  assert.notEqual(r.isError, true);
  // A tool outside the set is not wrapped.
  assert.equal(withSegmentEach('memlab_eval', inner), inner);
});

test('a failed arm beside a one-rung arm is an error, not a success', async () => {
  const dir = writeRound({ab: true, onRungs: 1});
  const seen = [];
  const inner = async params => {
    seen.push(params.segment);
    return {content: [{type: 'text', text: 'arm failed'}], isError: true};
  };
  const r = await withSegmentEach('memlab_leak_report', inner)({run_dir: dir});
  assert.deepEqual(seen, [0]);
  assert.match(textOf(r), /One rung only: nothing to compare/);
  assert.equal(r.isError, true);
});

test('a lone one-rung section produces no analysis and is an error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'segment-each-'));
  const file = path.join(dir, 'rung_00_c0.heapsnapshot');
  fs.writeFileSync(file, '');
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({rungs: [{index: 0, path: file, cycles: 0}]}),
  );
  let called = false;
  const inner = async () => {
    called = true;
    return {content: [{type: 'text', text: 'row'}]};
  };
  const r = await withSegmentEach(
    'memlab_leak_report',
    inner,
  )({
    run_dir: dir,
    segment: 'each',
  });
  assert.equal(called, false);
  assert.equal(r.isError, true);
});

test("format json returns one parseable object with each arm's own JSON", async () => {
  const dir = writeRound({ab: true});
  const inner = async params => {
    if (params.segment === 1) throw new Error('arm failed');
    return {
      content: [{type: 'text', text: JSON.stringify({rows: [params.segment]})}],
    };
  };
  const r = await withSegmentEach(
    'memlab_react_update_queues',
    inner,
  )({
    run_dir: dir,
    format: 'json',
  });
  const out = JSON.parse(textOf(r));
  assert.equal(out.tool, 'memlab_react_update_queues');
  assert.equal(out.ab, true);
  assert.deepEqual(out.sections, [
    {label: 'OFF', segment: 0, rungs: [0, 1], result: {rows: [0]}},
    {label: 'ON', segment: 1, rungs: [2, 3], error: 'arm failed'},
  ]);
  assert.notEqual(r.isError, true);
});

test('census_diff on an A/B round answers per arm instead of refusing', async () => {
  const dir = writeRound({ab: true, snapshots: true});
  const census = handlerOf(registerCensusDiff);
  const refused = textOf(await census({run_dir: dir, top_n: 50}));
  assert.match(refused, /ladder is split/);
  const r = await withSegmentEach(
    'memlab_census_diff',
    census,
  )({
    run_dir: dir,
    top_n: 50,
  });
  const text = textOf(r);
  assert.doesNotMatch(text, /ladder is split/);
  const [off, on] = text.split(/^## ON arm/m);
  assert.match(off, /rung_00_c0\.heapsnapshot → rung_01_c10\.heapsnapshot/);
  assert.match(on, /rung_02_c20\.heapsnapshot → rung_03_c30\.heapsnapshot/);
  assert.equal((text.match(/^### Census diff/gm) ?? []).length, 2);
});
