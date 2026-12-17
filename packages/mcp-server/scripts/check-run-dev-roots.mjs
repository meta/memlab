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
 * A round's run.json `dev_roots` apply to every call that reads the round
 * (dev-root-scope.ts, opened by the guardrail), so the leak gate and the leak
 * report cut a declared dev root as the artifact budget does; a call's own
 * `dev_roots` still wins.
 *
 *   npm run build-pkg && node scripts/check-run-dev-roots.mjs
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
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {runDevRootsOf, scopedDevRoots, withRunDevRoots} =
  await load('dev-root-scope.js');
const {cachedDevReach} = await load('tools/dev-artifacts.js');
const {installAnalysisGuardrail} = await load('guardrail.js');
const {toolResult} = await load('utils.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-dev-roots-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class RunDevRootFixture {
  constructor() {
    this.seen = Array.from({length: 50}, (_, i) => ({i}));
  }
}
globalThis.__runDevRootFixture = new RunDevRootFixture();
const file = v8.writeHeapSnapshot(path.join(dir, 'rung_00_c0.heapsnapshot'));
delete globalThis.__runDevRootFixture;
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    rungs: [{index: 0, path: file, cycles: 0}],
    dev_roots: ['^RunDevRootFixture$', '(unclosed'],
  }),
);

test('a round names its valid dev roots', () => {
  assert.deepEqual(runDevRootsOf({run_dir: dir}), ['^RunDevRootFixture$']);
  assert.deepEqual(runDevRootsOf({round: dir}), ['^RunDevRootFixture$']);
  assert.deepEqual(runDevRootsOf({run_dir: '/no/such/round'}), []);
  assert.deepEqual(runDevRootsOf({snapshot: file}), []);
});

test('the dev cut reads the scoped roots unless a call passes its own', async () => {
  const declared = snap =>
    [...cachedDevReach(snap, {harness: false}).devRoots.byId.values()].some(v =>
      /RunDevRootFixture \(declared dev root\)/.test(v),
    );
  await withSnapshotAt(file, async snap => {
    assert.equal(declared(snap), false);
    const inside = await withRunDevRoots(['^RunDevRootFixture$'], async () =>
      declared(snap),
    );
    assert.equal(inside, true);
    const own = await withRunDevRoots(['^RunDevRootFixture$'], async () =>
      [
        ...cachedDevReach(snap, {
          harness: false,
          devRoots: [],
        }).devRoots.byId.values(),
      ].some(v => /RunDevRootFixture/.test(v)),
    );
    assert.equal(own, false, 'an explicit dev_roots wins');
  });
});

test('the guardrail scopes a call on a round to its dev roots', async () => {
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
  server.tool(
    'memlab_fake_dev_scope',
    'fake',
    {run_dir: z.string().optional()},
    async () => toolResult(JSON.stringify(scopedDevRoots() ?? null), null),
  );
  const call = async args =>
    (
      await wrapped(
        {
          method: 'tools/call',
          params: {name: 'memlab_fake_dev_scope', arguments: args},
        },
        {},
      )
    ).content[0].text;
  assert.match(await call({run_dir: dir}), /\["\^RunDevRootFixture\$"\]/);
  assert.match(await call({}), /null/);
});
