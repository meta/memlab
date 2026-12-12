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
 * A class name absent from the snapshot resolves to its ONLY near miss
 * (class-name-resolve.ts): a case or `/`-spacing difference, or a missing
 * `system / ` style prefix. `memlab_find_nodes_by_class`,
 * `memlab_cohort_owners` and `memlab_trace_all` use the resolved name and
 * say "Resolved …"; an ambiguous miss keeps the near-miss list.
 *
 *   npm run build-pkg && node scripts/check-class-name-resolve.mjs
 *
 * Runs against the BUILT dist/, on a heap snapshot of this process.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'class-name-resolve.js'))) {
  console.error('check-class-name-resolve: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {resolveClassName} = await load('class-name-resolve.js');
const {registerFindNodesByClass} = await load('tools/find-nodes-by-class.js');
const {registerCohortOwners, cohortClassLabel} = await load(
  'tools/cohort-owners.js',
);
const {registerTraceAll} = await load('tools/trace-all.js');
const {registerLoadSnapshot} = await load('tools/load-snapshot.js');
const {getSnapshot} = await load('heap-state.js');

async function callTool(register, input) {
  let reg;
  register({tool: (...args) => (reg = args)});
  const shape = reg.find(
    a =>
      a != null &&
      typeof a === 'object' &&
      Object.values(a).some(v => v?._def != null),
  );
  const res = await reg.at(-1)(z.object(shape ?? {}).parse(input));
  return res.content.map(c => c.text).join('\n');
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'class-name-resolve-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class ResolveCaseFixture {}
// Two classes that differ only in case: a lower-case request is ambiguous.
class AmbiguousCaseFixture {}
class AMBIGUOUSCASEFIXTURE {}
// A string's node name is its content. Built at run time, so the heap holds
// these as data and not as source literals.
class StringShadowFixture {}
// A function's closure is named after it: another type with the request's
// exact name.
class ClosureShadowFixture {}
function closureshadowfixture() {}
globalThis.__resolveFixture = {
  shadow: new StringShadowFixture(),
  closureShadow: [new ClosureShadowFixture(), closureshadowfixture],
  shadowName: ['string', 'shadow', 'fixture'].join(''),
  caseName: ['js', 'ArrayBufferData'].join(''),
  plain: Array.from({length: 5}, () => new ResolveCaseFixture()),
  a: new AmbiguousCaseFixture(),
  b: new AMBIGUOUSCASEFIXTURE(),
  buffers: Array.from({length: 4}, (_, i) => new ArrayBuffer(64 * 1024 + i)),
};
const file = v8.writeHeapSnapshot(path.join(dir, 'resolve.heapsnapshot'));
delete globalThis.__resolveFixture;

test('resolveClassName: exact, case, spacing, prefix and ambiguous', async () => {
  await callTool(registerLoadSnapshot, {file_path: file, quiet: true});
  const snap = getSnapshot();
  const exact = resolveClassName(snap, 'ResolveCaseFixture');
  assert.deepEqual(exact, {
    name: 'ResolveCaseFixture',
    resolved: false,
    ambiguous: [],
  });
  assert.equal(
    resolveClassName(snap, 'resolvecasefixture').name,
    'ResolveCaseFixture',
  );
  const prefix = resolveClassName(snap, 'JSArrayBufferData');
  assert.equal(prefix.resolved, true);
  assert.equal(prefix.name, 'system / JSArrayBufferData');
  assert.equal(
    resolveClassName(snap, 'system/JSArrayBufferData').name,
    'system / JSArrayBufferData',
  );
  const amb = resolveClassName(snap, 'ambiguouscasefixture');
  assert.equal(amb.resolved, false);
  assert.equal(amb.name, 'ambiguouscasefixture');
  assert.deepEqual(amb.ambiguous, [
    'AMBIGUOUSCASEFIXTURE',
    'AmbiguousCaseFixture',
  ]);
  const none = resolveClassName(snap, 'NoSuchClassAnywhereFixture');
  assert.equal(none.resolved, false);
  // A custom label reads the same way.
  assert.equal(
    resolveClassName(snap, 'jsarraybufferdata', cohortClassLabel).name,
    'system / JSArrayBufferData',
  );
});

test('resolveClassName: a string equal to the request is data, not a class', async () => {
  await callTool(registerLoadSnapshot, {file_path: file, quiet: true});
  const snap = getSnapshot();
  const shadow = resolveClassName(snap, 'stringshadowfixture');
  assert.equal(shadow.resolved, true);
  assert.equal(shadow.name, 'StringShadowFixture');
  // A case-variant string does not take the case tier from the prefix one.
  assert.equal(
    resolveClassName(snap, 'JSArrayBufferData').name,
    'system / JSArrayBufferData',
  );
  // Asked for by value, a string is still found as itself.
  const byValue = await callTool(registerFindNodesByClass, {
    class_name: 'stringshadowfixture',
    node_type: 'string',
    output_mode: 'count',
  });
  assert.doesNotMatch(byValue, /Resolved/, byValue);
  assert.match(byValue, /"stringshadowfixture": 1 instances?/, byValue);
});

test('find_nodes_by_class uses a unique near miss and says so', async () => {
  const text = await callTool(registerFindNodesByClass, {
    class_name: 'JSArrayBufferData',
  });
  assert.match(
    text,
    /Resolved class name "JSArrayBufferData" → "system \/ JSArrayBufferData"/,
    text,
  );
  assert.match(text, /Found \d+ "system \/ JSArrayBufferData" objects/, text);
  const count = await callTool(registerFindNodesByClass, {
    class_name: 'resolvecasefixture',
    node_type: 'object',
    output_mode: 'count',
  });
  assert.match(count, /Resolved class name/, count);
  assert.match(count, /"ResolveCaseFixture": 5 instances/, count);
});

test('find_nodes_by_class: a same-named node of another type does not block resolution', async () => {
  const text = await callTool(registerFindNodesByClass, {
    class_name: 'closureshadowfixture',
    node_type: 'object',
    output_mode: 'count',
  });
  assert.match(
    text,
    /Resolved class name "closureshadowfixture" → "ClosureShadowFixture"/,
    text,
  );
  assert.match(text, /"ClosureShadowFixture": 1 instances?/, text);
  // Without the filter the closure is the exact match.
  const any = await callTool(registerFindNodesByClass, {
    class_name: 'closureshadowfixture',
    output_mode: 'count',
  });
  assert.doesNotMatch(any, /Resolved/, any);
});

test('find_nodes_by_class: an exact name says nothing; an ambiguous miss lists near misses', async () => {
  const exact = await callTool(registerFindNodesByClass, {
    class_name: 'ResolveCaseFixture',
    node_type: 'object',
  });
  assert.doesNotMatch(exact, /Resolved/);
  assert.match(exact, /Found 5 "ResolveCaseFixture" objects/, exact);
  const amb = await callTool(registerFindNodesByClass, {
    class_name: 'ambiguouscasefixture',
  });
  assert.doesNotMatch(amb, /Resolved/);
  assert.match(amb, /No nodes named exactly "ambiguouscasefixture"/, amb);
  assert.match(amb, /AmbiguousCaseFixture/);
  assert.match(amb, /AMBIGUOUSCASEFIXTURE/);
});

test('cohort_owners and trace_all resolve the same way', async () => {
  const owners = await callTool(registerCohortOwners, {
    snapshot: file,
    classes: ['JSArrayBufferData'],
    select: 'largest',
    order: 'bytes',
    n: 4,
  });
  assert.match(
    owners,
    /### `system \/ JSArrayBufferData` — 4 largest of \d+/,
    owners,
  );
  assert.match(owners, /Resolved class name "JSArrayBufferData"/, owners);
  const traced = await callTool(registerTraceAll, {
    class_name: 'resolvecasefixture',
  });
  assert.match(traced, /## Retainer paths for class `ResolveCaseFixture`/);
  assert.match(traced, /Resolved class name "resolvecasefixture"/, traced);
});
