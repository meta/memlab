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
 * Every tool that takes `run_dir` also takes `round` (a round name looked up
 * in the round index), and `run_dir` takes a bare round name: both are read
 * as the round's run directory, keep `segment`, and refuse a name several
 * indexed rounds share (param-aliases.ts `translateAliases`, the guardrail's
 * `round` parameter).
 *
 *   npm run build-pkg && node scripts/check-round-param.mjs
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
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-round-param-'));
process.env.MEMLAB_ROUND_INDEX = path.join(tmp, 'index');
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {translateAliases, ROUND_PARAM} = await load('param-aliases.js');
const {installAnalysisGuardrail} = await load('guardrail.js');

function write(file, text) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text);
}

/** A run directory on this host, and its index entry `<app>/<round>`. */
function publish(app, round, {keepRunDir = true} = {}) {
  const runDir = path.join(tmp, 'runs', app, round);
  if (keepRunDir) write(path.join(runDir, 'run.json'), '{"rungs": []}');
  const entry = path.join(tmp, 'index', app, round);
  write(path.join(entry, 'run.json'), '{"rungs": []}');
  write(
    path.join(entry, 'summary.json'),
    JSON.stringify({round, app, host: 'h', run_dir: runDir}),
  );
  return {runDir, entry};
}

const r7 = publish('web', 'r7');
const gone = publish('web', 'r9', {keepRunDir: false});
publish('web', 'r8');
publish('wa', 'r8');

const LADDER = {
  run_dir: z.string().optional(),
  segment: z.number().optional(),
  round: ROUND_PARAM,
};

test('`round` reads as the round run directory and keeps `segment`', () => {
  const t = translateAliases({round: 'r7', segment: 1}, LADDER);
  assert.deepEqual(t.args, {run_dir: r7.runDir, segment: 1});
  assert.match(t.notes.join(' '), /`round: "r7"` as `run_dir: /);
  const qualified = translateAliases({round: 'web/r7'}, LADDER);
  assert.equal(qualified.args.run_dir, r7.runDir);
});

test('a round whose run directory is not on this host reads its index entry', () => {
  const t = translateAliases({round: 'r9'}, LADDER);
  assert.equal(t.args.run_dir, gone.entry);
});

test('a name two indexed rounds share is refused, naming both', () => {
  for (const args of [{round: 'r8'}, {run_dir: 'r8'}]) {
    const t = translateAliases(args, LADDER);
    assert.match(t.error, /names 2 indexed rounds/);
    assert.match(t.error, /wa\/r8/);
    assert.match(t.error, /web\/r8/);
  }
  assert.equal(
    translateAliases({round: 'wa/r8'}, LADDER).args.run_dir,
    path.join(tmp, 'runs', 'wa', 'r8'),
  );
});

test('a round name no index entry has is refused as `round`', () => {
  const t = translateAliases({round: 'r404'}, LADDER);
  assert.match(t.error, /^`round`: "r404" is not a path/);
});

test('`run_dir` takes a bare round name; a path or unknown name is left alone', () => {
  assert.equal(
    translateAliases({run_dir: 'r7'}, LADDER).args.run_dir,
    r7.runDir,
  );
  assert.equal(
    translateAliases({run_dir: r7.entry}, LADDER).args.run_dir,
    r7.entry,
  );
  const unknown = translateAliases({run_dir: 'r404'}, LADDER);
  assert.equal(unknown.args.run_dir, 'r404');
  assert.deepEqual(unknown.notes, []);
});

test('`round` and `run_dir` must name one round', () => {
  assert.match(
    translateAliases({round: 'r7', run_dir: gone.entry}, LADDER).error,
    /name two different rounds/,
  );
  const same = translateAliases({round: 'r7', run_dir: r7.runDir}, LADDER);
  assert.deepEqual(same.args, {run_dir: r7.runDir});
});

test('a round named by its index entry and by its run directory is one round', () => {
  const byEntry = translateAliases({round: 'r7', run_dir: r7.entry}, LADDER);
  assert.equal(byEntry.error, undefined);
  assert.deepEqual(byEntry.args, {run_dir: r7.runDir});
  const gonePair = translateAliases(
    {round: gone.entry, run_dir: gone.runDir},
    LADDER,
  );
  assert.equal(gonePair.error, undefined);
  assert.equal(gonePair.args.run_dir, gone.entry);
  assert.match(
    translateAliases(
      {round: 'r7', run_dir: path.join(tmp, 'index', 'wa', 'r8')},
      LADDER,
    ).error,
    /name two different rounds/,
  );
});

test('a tool with its own `round` resolves it itself', () => {
  const own = {run_dir: z.string().optional(), round: z.string().optional()};
  assert.deepEqual(translateAliases({round: 'r7'}, own).args, {round: 'r7'});
  assert.deepEqual(translateAliases({run_dir: 'r7'}, own).args, {
    run_dir: 'r7',
  });
});

test('`round` on a tool that reads paths becomes its rungs', () => {
  write(
    path.join(r7.runDir, 'run.json'),
    JSON.stringify({
      rungs: [0, 1].map(i => ({
        index: i,
        path: path.join(r7.runDir, `rung_0${i}.heapsnapshot`),
        cycles: i * 10,
      })),
    }),
  );
  for (const i of [0, 1]) {
    write(path.join(r7.runDir, `rung_0${i}.heapsnapshot`), '{}');
  }
  const t = translateAliases({round: 'r7'}, {paths: z.array(z.string())});
  assert.deepEqual(
    t.args.paths.map(p => path.basename(p)),
    ['rung_00.heapsnapshot', 'rung_01.heapsnapshot'],
  );
});

test('the guardrail gives every run_dir tool a `round` and passes it as run_dir', async () => {
  let wrapped = null;
  const registered = new Map();
  const server = {
    server: {
      setRequestHandler: (_s, h) => {
        wrapped = h;
      },
    },
    tool: (...a) => {
      registered.set(a[0], {shape: a[2], handler: a[a.length - 1]});
      return {};
    },
  };
  installAnalysisGuardrail(server);
  server.server.setRequestHandler({}, async req => {
    const {shape, handler} = registered.get(req.params.name);
    return handler(z.object(shape).parse(req.params.arguments ?? {}), {});
  });
  let seen = null;
  const reply = params => {
    seen = params;
    return {content: [{type: 'text', text: 'ok'}]};
  };
  server.tool(
    'memlab_fake_ladder',
    'A ladder tool.',
    {run_dir: z.string().optional(), segment: z.number().optional()},
    async params => reply(params),
  );
  server.tool(
    'memlab_fake_single',
    'A one-snapshot tool.',
    {node_id: z.number().optional()},
    async params => reply(params),
  );
  assert.ok('round' in registered.get('memlab_fake_ladder').shape);
  assert.ok(!('round' in registered.get('memlab_fake_single').shape));
  const call = args =>
    wrapped(
      {
        method: 'tools/call',
        params: {name: 'memlab_fake_ladder', arguments: args},
      },
      {},
    );
  const ok = await call({round: 'web/r7', segment: 1});
  assert.ok(!ok.isError, JSON.stringify(ok));
  assert.equal(seen.run_dir, r7.runDir);
  assert.equal(seen.segment, 1);
  assert.equal(seen.round, undefined);
  const refused = await call({round: 'r8'});
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /names 2 indexed rounds/);
});
