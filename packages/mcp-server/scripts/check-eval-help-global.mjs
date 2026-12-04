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
 * Unit tests for `helpers.help(name?)` and `helpers.global(name?)`
 * (tools/eval.ts), on a heap snapshot of this process.
 *
 *   npm run build-pkg && node scripts/check-eval-help-global.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'eval.js'))) {
  console.error(
    'check-eval-help-global: dist/tools/eval.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {
  HELPER_ALIASES,
  helperHelp,
  helperHelpIndex,
  runEval,
  EVAL_RESULT_BYTES,
} = await load('tools/eval.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

test('help: one line per helper under the result budget; one helper in full', () => {
  const all = helperHelp();
  const lines = all.split('\n');
  // A header, one line per helper that is not an alias, and the aliases line.
  assert.equal(
    lines.length,
    helperHelpIndex().size - Object.keys(HELPER_ALIASES).length + 2,
  );
  assert.ok(all.length < EVAL_RESULT_BYTES, `${all.length} bytes`);
  assert.match(all, /^getProp\(nodeOrId, name\) — /m);
  assert.match(all, /^global\(name\?\) -> node \| null — /m);
  assert.match(
    helperHelp('byEdgeName'),
    /^helpers\.byEdgeName\(name\) -> ids\[\] — every holder/,
  );
  // In full: past the first sentence.
  assert.match(helperHelp('byEdgeName'), /`helpers\.global\(name\)` or/);
  assert.match(helperHelp('globl'), /does not exist\. Did you mean: .*global/);
  assert.match(all, /^isArtifact\(nodeOrId\) -> family \| null — /m);
});

test('global: the global object and a page global, getProp and byEdgeName on it', async () => {
  globalThis.memlabHelpGlobalFixture = new Map([[1, {fixture: true}]]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-help-global-'));
  const file = v8.writeHeapSnapshot(path.join(dir, 'g.heapsnapshot'));
  let value;
  const r = await withSnapshotAt(file, () =>
    runEval({
      code: [
        'const g = helpers.global();',
        "const v = helpers.global('memlabHelpGlobalFixture');",
        'result = {',
        '  global: g.name,',
        '  value: v && v.name,',
        "  missing: helpers.global('memlabNoSuchGlobalFixture'),",
        "  slot: helpers.global('map'),",
        "  getProp: (helpers.getProp(g.id, 'memlabHelpGlobalFixture') ?? {}).name,",
        "  holders: helpers.byEdgeName('memlabHelpGlobalFixture').includes(g.id),",
        "  help: helpers.help('global').slice(0, 30),",
        '};',
      ].join('\n'),
      onResult: x => {
        value = x;
      },
    }),
  );
  assert.ok(value != null, r.content?.[0]?.text?.slice(0, 600));
  // From the eval realm: compare as plain data.
  assert.deepEqual(JSON.parse(JSON.stringify(value)), {
    global: 'global',
    value: 'Map',
    missing: null,
    slot: null,
    getProp: 'Map',
    holders: true,
    help: 'helpers.global(name?) -> node ',
  });
  delete globalThis.memlabHelpGlobalFixture;
});
