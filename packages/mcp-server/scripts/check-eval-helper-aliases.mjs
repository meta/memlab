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
 * Helper aliases in `memlab_eval` (tools/eval.ts): `helpers.entryNodes` is
 * `mapEntryNodes`, the lint accepts it, `mapEntries` / `entries` rows of a
 * Map answer `.keyNode` / `.valueNode` without printing them, and
 * `helpers.help()` lists the aliases.
 *
 *   npm run build-pkg && node scripts/check-eval-helper-aliases.mjs
 *
 * Runs against the BUILT dist/, on a real heap snapshot of this process.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'eval.js'))) {
  console.error(
    'check-eval-helper-aliases: dist/tools/eval.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {HELPER_ALIASES, helperHelp, runEval} = await load('tools/eval.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-helper-aliases-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class AliasRegistryFixture {
  constructor() {
    this.byId = new Map();
    for (let i = 0; i < 5; i++) {
      this.byId.set(`k${i}`, {payload: new Array(3).fill({i})});
    }
  }
}
globalThis.__aliasFixture = new AliasRegistryFixture();
const file = v8.writeHeapSnapshot(path.join(dir, 'alias.heapsnapshot'));
delete globalThis.__aliasFixture;

async function evalOn(args) {
  let value;
  const r = await withSnapshotAt(file, () =>
    runEval({
      ...args,
      onResult: x => {
        value = x;
      },
    }),
  );
  return {
    value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)),
    text: r.content.map(c => c.text).join('\n'),
    isError: r.isError === true,
  };
}

const map =
  "const holder = helpers.byClass('AliasRegistryFixture')[0]; " +
  "const m = helpers.edgeTarget(holder, 'byId');";

test('helpers.entryNodes is mapEntryNodes, and runs past the lint', async () => {
  const {value, text, isError} = await evalOn({
    code: `${map} const a = helpers.entryNodes(m).map(e => e.valueNode.id); const b = helpers.mapEntryNodes(m).map(e => e.valueNode.id); result = {a, same: JSON.stringify(a) === JSON.stringify(b), refs: helpers.entryNodes(m)[0].valueNode.references.length > 0};`,
  });
  assert.equal(isError, false, text);
  assert.equal(value.a.length, 5, text);
  assert.equal(value.same, true, text);
  assert.equal(value.refs, true, text);
  const lint = await evalOn({
    code: 'result = helpers.entryNodes(1).length;',
    mode: 'lint',
  });
  assert.match(lint.text, /All exist/, lint.text);
});

test('mapEntries / entries rows answer keyNode and valueNode, unprinted', async () => {
  const {value, text} = await evalOn({
    code: `${map} const viaBrief = helpers.mapEntries(m)[0]; const viaEntries = helpers.entries(m)[0]; result = {brief: viaBrief.valueNode.references.length > 0, briefKey: viaBrief.keyNode.type, entries: viaEntries.valueNode.id === viaEntries.value.id, printed: Object.keys(viaBrief)};`,
  });
  assert.deepEqual(
    value,
    {brief: true, briefKey: 'string', entries: true, printed: ['key', 'value']},
    text,
  );
  const printed = await evalOn({
    code: `${map} result = helpers.mapEntries(m);`,
  });
  assert.doesNotMatch(printed.text, /keyNode|valueNode/, printed.text);
  const assigned = await evalOn({
    code: `'use strict'; ${map} const r = helpers.mapEntries(m)[0]; r.valueNode = r.keyNode; delete r.keyNode; result = {same: r.valueNode.id === helpers.entries(m)[0].keyNode.id, gone: r.keyNode === undefined};`,
  });
  assert.deepEqual(
    assigned.value,
    {same: true, gone: true},
    'keyNode / valueNode are writable and configurable, as on mapEntryNodes rows',
  );
});

test('help lists the aliases and answers one by its target', () => {
  assert.equal(HELPER_ALIASES.entryNodes, 'mapEntryNodes');
  const all = helperHelp();
  assert.match(
    all,
    /^Aliases: entryNodes → mapEntryNodes, groupCount → histogram\.$/m,
  );
  assert.doesNotMatch(all, /^entryNodes/m);
  assert.match(
    helperHelp('entryNodes'),
    /^helpers\.entryNodes is an alias of helpers\.mapEntryNodes: helpers\.mapEntryNodes\(/,
  );
});
