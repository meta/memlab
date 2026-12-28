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
 * Toolsets (src/toolsets.ts): `MEMLAB_TOOLSET=analysis` exposes the
 * snapshot-analysis profile plus the session essentials, `memlab_tools`
 * still lists every tool and enables one by name, and an unset selection
 * exposes everything.
 *
 *   npm run build-pkg && node scripts/check-toolsets.mjs
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import {spawn} from 'child_process';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, '..', 'dist', 'index.js');
if (!fs.existsSync(entry)) {
  console.error('check-toolsets: dist/index.js is missing; build first.');
  process.exit(1);
}

async function session(env, fn) {
  const childEnv = {...process.env, ...env};
  for (const k of ['MEMLAB_TOOLSET', 'MEMLAB_TOOLSETS']) {
    if (!(k in env)) delete childEnv[k];
  }
  const child = spawn(process.execPath, [entry], {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = readline.createInterface({input: child.stdout});
  const waiting = new Map();
  lines.on('line', l => {
    let m;
    try {
      m = JSON.parse(l);
    } catch {
      return;
    }
    waiting.get(m.id)?.(m);
  });
  let id = 0;
  const rpc = (method, params) =>
    new Promise(resolve => {
      const n = ++id;
      waiting.set(n, resolve);
      child.stdin.write(
        JSON.stringify({jsonrpc: '2.0', id: n, method, params}) + '\n',
      );
    });
  await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: {name: 'check-toolsets', version: '1'},
  });
  child.stdin.write(
    JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) +
      '\n',
  );
  const list = async () =>
    (await rpc('tools/list', {})).result.tools.map(t => t.name);
  const call = async (name, args = {}) => {
    const r = await rpc('tools/call', {name, arguments: args});
    return (r.result.content ?? []).map(c => c.text).join('\n');
  };
  try {
    return await fn({list, call});
  } finally {
    child.kill();
  }
}

test('MEMLAB_TOOLSET=analysis exposes about 25 tools with the router', async () => {
  await session({MEMLAB_TOOLSET: 'analysis'}, async ({list, call}) => {
    const names = await list();
    assert.ok(names.length >= 20 && names.length <= 30, `${names.length}`);
    for (const t of [
      'memlab_tools',
      'memlab_load_snapshot',
      'memlab_verdict_table',
      'memlab_validate_finding',
      'memlab_counterevidence',
      'memlab_bound_evidence',
      'memlab_eval',
      'memlab_eval_across',
      'memlab_retainer_trace',
      'memlab_retainer_summary',
      'memlab_detached_dom',
      'memlab_pending_promises',
      'memlab_collection_diff',
      'memlab_finding_index',
      'memlab_sweep',
    ]) {
      assert.ok(names.includes(t), t);
    }
    assert.ok(!names.includes('memlab_timers'));
    const index = await call('memlab_tools');
    assert.match(index, /Toolsets exposed: analysis/);
    // The enabled tools first, then one line per group of hidden ones.
    assert.match(index, /^## Enabled \(\d+\)$/m);
    assert.match(index, /^- `memlab_verdict_table` — /m);
    assert.match(index, /^## Hidden, by group \(\d+\)$/m);
    assert.match(index, /^- `[a-z]+` — .*\btimers\b/m);
    assert.doesNotMatch(index, /_\(hidden\)_/);
    assert.ok(
      index.length < 15000,
      `the toolset index is ${index.length} characters`,
    );
    const whole = await call('memlab_tools', {full: true});
    assert.match(whole, /`memlab_timers` _\(hidden\)_/);
    assert.ok(whole.length > index.length * 2);
    const asked = await call('memlab_tools', {question: 'timer'});
    assert.match(asked, /`memlab_timers` _\(hidden\)_/);
    const enabled = await call('memlab_tools', {enable: 'timers'});
    assert.match(enabled, /Enabled 1 tool\(s\): `memlab_timers`/);
    assert.ok((await list()).includes('memlab_timers'));
    const bad = await call('memlab_tools', {enable: 'no_such_thing'});
    assert.match(bad, /Unknown toolset\(s\) or tool\(s\): no_such_thing/);
  });
});

test('no selection exposes every tool', async () => {
  await session({}, async ({list}) => {
    assert.ok((await list()).length > 150);
  });
});

test('`all` in either variable exposes every tool; otherwise both apply', async () => {
  const {toolsetSelection} = await import(
    pathToFileURL(path.join(here, '..', 'dist', 'toolsets.js')).href
  );
  assert.equal(
    toolsetSelection({MEMLAB_TOOLSET: 'analysis', MEMLAB_TOOLSETS: 'all'}),
    null,
  );
  assert.equal(toolsetSelection({MEMLAB_TOOLSETS: 'core, all'}), null);
  assert.equal(toolsetSelection({}), null);
  assert.deepEqual(
    [
      ...toolsetSelection({
        MEMLAB_TOOLSET: 'analysis',
        MEMLAB_TOOLSETS: 'core',
      }),
    ].sort(),
    ['analysis', 'core'],
  );
  await session(
    {MEMLAB_TOOLSET: 'analysis', MEMLAB_TOOLSETS: 'all'},
    async ({list}) => {
      assert.ok((await list()).length > 150);
    },
  );
});

test('a hidden tool in no group is still listed in the compact index', async () => {
  const {compactToolsetIndex} = await import(
    pathToFileURL(path.join(here, '..', 'dist', 'tools', 'tools-index.js')).href
  );
  const lines = compactToolsetIndex(
    new Set(['memlab_tools', 'memlab_timers', 'memlab_brand_new']),
    new Set(['memlab_timers', 'memlab_brand_new']),
  ).join('\n');
  assert.match(lines, /^## Hidden, by group \(2\)$/m);
  assert.match(lines, /^- not yet categorized \(enable by name\): brand_new$/m);
  assert.match(lines, /timers/);
});

test('the lean harness profile exposes the engine and the claim check, and enables the rest on request', async () => {
  await session({MEMLAB_HARNESS_PROFILE: 'lean'}, async ({list, call}) => {
    const names = (await list()).sort();
    assert.deepEqual(names, [
      'memlab_capture',
      'memlab_eval',
      'memlab_eval_across',
      'memlab_feedback',
      'memlab_finding_index',
      'memlab_finding_note',
      'memlab_job_status',
      'memlab_live_eval',
      'memlab_load_snapshot',
      'memlab_retainer_trace',
      'memlab_server_status',
      'memlab_snapshot_header',
      'memlab_snapshots',
      'memlab_start_job',
      'memlab_tools',
      'memlab_validate_finding',
    ]);
    await call('memlab_tools', {enable: 'memlab_verdict_table'});
    assert.ok((await list()).includes('memlab_verdict_table'));
  });
});

test('a named toolset, or the specialists scaffold turned back on, wins over the lean profile', async () => {
  await session(
    {MEMLAB_HARNESS_PROFILE: 'lean', MEMLAB_TOOLSET: 'analysis'},
    async ({list}) => {
      assert.ok((await list()).includes('memlab_verdict_table'));
    },
  );
  await session(
    {MEMLAB_HARNESS_PROFILE: 'lean', MEMLAB_SCAFFOLDS_ON: 'specialists'},
    async ({list}) => {
      assert.ok((await list()).length > 150);
    },
  );
});

test('lean answers carry the meter and full answers do not', async () => {
  await session({MEMLAB_HARNESS_PROFILE: 'lean'}, async ({call}) => {
    assert.match(await call('memlab_server_status'), /_meter: [\d.]+ s/);
  });
  await session({MEMLAB_HARNESS_PROFILE: 'full'}, async ({call}) => {
    assert.doesNotMatch(await call('memlab_server_status'), /_meter:/);
  });
});
