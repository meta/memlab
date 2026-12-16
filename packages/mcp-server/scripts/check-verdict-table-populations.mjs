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
 * `memlab_verdict_table` saves each class, detached-element and listener
 * row's instances on the last driven rung as `vt:<kind>:<key>`, names it in
 * `rows[].population`, and `memlab_retainer_summary({population, snapshot})`
 * reads it there.
 *
 *   npm run build-pkg && node scripts/check-verdict-table-populations.mjs
 *
 * Runs against the BUILT dist/. The rungs are real heap snapshots of this
 * process.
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
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerVerdictTable, rowPopulationName, uniqueRowPopulationName} =
  await load('tools/verdict-table.js');
const {registerRetainerSummary} = await load('tools/retainer-summary.js');
const {getPopulation} = await load('result-handles.js');
const {installAnalysisGuardrail} = await load('guardrail.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verdict-populations-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class SavedRowFixture {}
const held = [];
const rungs = [0, 1, 2].map(i => {
  for (let k = 0; k < 50 * i; k++) held.push(new SavedRowFixture());
  globalThis.__savedRowFixture = held;
  return v8.writeHeapSnapshot(
    path.join(dir, `rung_0${i}_c${i * 10}.heapsnapshot`),
  );
});
delete globalThis.__savedRowFixture;

function fakeServer() {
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
  return {server, call};
}

const {server, call} = fakeServer();
registerVerdictTable(server);
registerRetainerSummary(server);
const text = r => r.content.map(c => c.text).join('\n');

test('a class row is saved on the last rung and named in its row', async () => {
  const res = await call('memlab_verdict_table', {paths: rungs, top: 10});
  const row = res.structuredContent.rows.find(
    r => r.kind === 'class' && r.key === 'SavedRowFixture',
  );
  assert.ok(row, text(res));
  assert.equal(row.population, rowPopulationName('class', 'SavedRowFixture'));
  assert.equal(row.population, 'vt:class:SavedRowFixture');
  const pop = getPopulation(row.population);
  assert.equal(pop.rungs.length, 1);
  assert.equal(pop.rungs[0].file, rungs[2]);
  assert.equal(pop.rungs[0].ids.length, 150);
  assert.match(
    text(res),
    /_Saved \d+ row population\(s\) on `rung_02_c20\.heapsnapshot`.*\(e\.g\. `vt:/,
  );
  // Rows that are not one class's node set carry none.
  for (const r of res.structuredContent.rows) {
    if (!['class', 'detached', 'listener'].includes(r.kind)) {
      assert.equal(r.population, null);
    }
  }
});

test('retainer_summary reads the saved population on that rung', async () => {
  const res = await call('memlab_retainer_summary', {
    population: 'vt:class:SavedRowFixture',
    snapshot: rungs[2],
  });
  assert.ok(!res.isError, text(res));
  assert.match(text(res), /__savedRowFixture|SavedRowFixture/);
});

test('two rows with one label get two population names', () => {
  const used = new Set();
  const a = uniqueRowPopulationName('class', 'Foo', 'object::Foo', used);
  const b = uniqueRowPopulationName('class', 'Foo', 'closure::Foo', used);
  assert.equal(a, 'vt:class:Foo');
  assert.equal(b, 'vt:class:Foo [closure::Foo]');
  assert.notEqual(a, b);
});
