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
 * (tools/eval.ts), on a heap snapshot of this process; and the store behind
 * `helpers.remember` / `defineFn`, which is changed under a lock and never
 * overwritten when it does not parse.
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

test('the remember store is never overwritten when unreadable, and waits for its lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-eval-store-'));
  const file = v8.writeHeapSnapshot(path.join(dir, 's.heapsnapshot'));
  const saved = process.env.MEMLAB_STATE_DIR;
  process.env.MEMLAB_STATE_DIR = path.join(dir, 'state');
  const store = path.join(dir, 'state', 'eval-store.json');
  const remember = async code => {
    const r = await withSnapshotAt(file, () => runEval({code}));
    return {text: r.content.map(c => c.text).join('\n'), isError: r.isError};
  };
  try {
    fs.mkdirSync(path.dirname(store), {recursive: true});
    fs.writeFileSync(store, '{"kept": 1, "torn":');
    const corrupt = await remember("helpers.remember('k', 2); result = 1;");
    assert.equal(corrupt.isError, true, corrupt.text);
    assert.match(corrupt.text, /eval-store\.json is not a JSON object/);
    assert.equal(fs.readFileSync(store, 'utf8'), '{"kept": 1, "torn":');

    fs.writeFileSync(store, '{"kept": 1}');
    fs.mkdirSync(`${store}.lock`);
    const busy = await remember("helpers.remember('k', 2); result = 1;");
    assert.equal(busy.isError, true, busy.text);
    assert.match(busy.text, /locked by another process/);
    assert.deepEqual(JSON.parse(fs.readFileSync(store, 'utf8')), {kept: 1});

    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(`${store}.lock`, old, old);
    const ok = await remember(
      "helpers.remember('k', 2); helpers.defineFn('twice', 'x => 2 * x'); result = helpers.fn('twice')(2);",
    );
    assert.notEqual(ok.isError, true, ok.text);
    assert.deepEqual(JSON.parse(fs.readFileSync(store, 'utf8')), {
      kept: 1,
      k: 2,
      '__fn:twice': 'x => 2 * x',
    });
    assert.equal(fs.existsSync(`${store}.lock`), false);
    assert.deepEqual(
      fs.readdirSync(path.dirname(store)).filter(f => f.endsWith('.tmp')),
      [],
    );
  } finally {
    if (saved == null) delete process.env.MEMLAB_STATE_DIR;
    else process.env.MEMLAB_STATE_DIR = saved;
  }
});

test('remember stores any name as its own key, __proto__ included', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-eval-store-'));
  const file = v8.writeHeapSnapshot(path.join(dir, 's.heapsnapshot'));
  const saved = process.env.MEMLAB_STATE_DIR;
  process.env.MEMLAB_STATE_DIR = path.join(dir, 'state');
  try {
    let value;
    const r = await withSnapshotAt(file, () =>
      runEval({
        code: "helpers.remember('__proto__', {cap: 7}); result = helpers.recall('__proto__');",
        onResult: x => {
          value = x;
        },
      }),
    );
    const text = r.content.map(c => c.text).join('\n');
    assert.notEqual(r.isError, true, text);
    const stored = JSON.parse(
      fs.readFileSync(path.join(dir, 'state', 'eval-store.json'), 'utf8'),
    );
    assert.ok(Object.hasOwn(stored, '__proto__'), JSON.stringify(stored));
    assert.deepEqual(JSON.parse(JSON.stringify(stored.__proto__)), {cap: 7});
    assert.deepEqual(JSON.parse(JSON.stringify(value)), {cap: 7}, text);
  } finally {
    if (saved == null) delete process.env.MEMLAB_STATE_DIR;
    else process.env.MEMLAB_STATE_DIR = saved;
  }
});

test('every eval-store helper refuses a store that does not parse', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-eval-store-'));
  const file = v8.writeHeapSnapshot(path.join(dir, 's.heapsnapshot'));
  const saved = process.env.MEMLAB_STATE_DIR;
  process.env.MEMLAB_STATE_DIR = path.join(dir, 'state');
  const store = path.join(dir, 'state', 'eval-store.json');
  const run = async code => {
    let value;
    const r = await withSnapshotAt(file, () =>
      runEval({
        code,
        onResult: x => {
          value = JSON.parse(JSON.stringify(x));
        },
      }),
    );
    return {
      value,
      text: r.content.map(c => c.text).join('\n'),
      isError: r.isError,
    };
  };
  const torn = '{"__fn:f": "x => x", "k": 1, "torn":';
  try {
    fs.mkdirSync(path.dirname(store), {recursive: true});
    fs.writeFileSync(store, torn);
    for (const code of [
      "result = helpers.forgetFn('f');",
      "result = helpers.recall('k');",
      'result = helpers.recall();',
      "result = helpers.fn('f')(1);",
      'result = helpers.listFns();',
    ]) {
      const r = await run(code);
      assert.equal(r.isError, true, `${code}: ${r.text}`);
      assert.match(r.text, /eval-store\.json is not a JSON object/, code);
      assert.equal(fs.readFileSync(store, 'utf8'), torn, code);
    }
    fs.writeFileSync(store, '{"__fn:f": "x => x", "k": 1}');
    const forgot = await run(
      "result = [helpers.forgetFn('f'), helpers.forgetFn('f'), helpers.recall('k')];",
    );
    assert.deepEqual(forgot.value, [true, false, 1], forgot.text);
    assert.deepEqual(JSON.parse(fs.readFileSync(store, 'utf8')), {k: 1});
  } finally {
    if (saved == null) delete process.env.MEMLAB_STATE_DIR;
    else process.env.MEMLAB_STATE_DIR = saved;
  }
});
