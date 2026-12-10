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
 * Unit tests for the live tools' browser defaults (cdp-defaults.ts): an
 * explicit `port`, else MEMLAB_CDP_PORT, else the round's run.json, else 9222,
 * and the reply says which; a capture (cdp-capture.ts) writes owner-only
 * files and removes its partial file when the snapshot fails.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'cdp-defaults.js'))) {
  console.error('check-cdp-defaults: dist/cdp-defaults.js is missing.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {cdpTarget} = await load('cdp-defaults.js');
const {loadRunManifest} = await load('run-manifest.js');
const {registerCapture} = await load('tools/capture.js');
const {captureLive} = await load('cdp-capture.js');
const {z} = await import('zod');

delete process.env.MEMLAB_CDP_PORT;

function round(name, config) {
  const dir = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-defaults-')),
    name,
  );
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      config,
      rungs: [
        {index: 0, path: path.join(dir, 'rung_00_c0.heapsnapshot'), cycles: 0},
      ],
    }),
  );
  return dir;
}

function withEnv(value, fn) {
  const before = process.env.MEMLAB_CDP_PORT;
  process.env.MEMLAB_CDP_PORT = value;
  try {
    return fn();
  } finally {
    if (before == null) delete process.env.MEMLAB_CDP_PORT;
    else process.env.MEMLAB_CDP_PORT = before;
  }
}

test('nothing known: 9222, and the reply says it is only the default', () => {
  const t = cdpTarget({});
  assert.equal(t.port, 9222);
  assert.match(t.source, /the default/);
});

test("a round's run.json gives the port and its url_filter", () => {
  const dir = round('r493ab', {cdp_port: 9444, url_filter: 'app-host'});
  assert.deepEqual(cdpTarget({run_dir: dir}), {
    port: 9444,
    urlFilter: 'app-host',
    source: path.join('r493ab', 'run.json'),
  });
  // The run this server read last, with no run_dir.
  loadRunManifest(dir);
  assert.equal(cdpTarget({}).port, 9444);
  // A caller's url_filter wins; another port does not take the round's filter.
  assert.equal(cdpTarget({url_filter: 'x'}).urlFilter, 'x');
  // An explicit empty url_filter means any page, not the round's.
  assert.equal(cdpTarget({run_dir: dir, url_filter: ''}).urlFilter, '');
  assert.deepEqual(cdpTarget({port: 9555}), {
    port: 9555,
    urlFilter: '',
    source: '`port`',
  });
});

test('MEMLAB_CDP_PORT wins over the round, an explicit port over both', () => {
  const dir = round('r1', {cdp_port: 9444});
  withEnv('9333', () => {
    assert.equal(cdpTarget({run_dir: dir}).port, 9333);
    assert.equal(cdpTarget({run_dir: dir}).source, 'MEMLAB_CDP_PORT');
    assert.equal(cdpTarget({run_dir: dir, port: 9222}).port, 9222);
  });
});

test('any call given a run_dir sets the round, read by hand or as a batch step', async () => {
  const {installAnalysisGuardrail} = await load('guardrail.js');
  const handlers = new Map();
  const server = {
    server: {setRequestHandler: () => {}},
    tool: (...a) => {
      handlers.set(a[0], a[a.length - 1]);
      return {};
    },
  };
  installAnalysisGuardrail(server);
  const {toolResult} = await load('utils.js');
  // A tool that reads run.json itself, not through loadRunManifest.
  server.tool(
    'memlab_fake_audit',
    'fake',
    {run_dir: z.string()},
    async ({run_dir}) =>
      toolResult(fs.readFileSync(path.join(run_dir, 'run.json'), 'utf8'), null),
  );
  const {registerBatch} = await load('tools/batch.js');
  registerBatch(server);
  const audited = round('r494', {cdp_port: 9446});
  await handlers.get('memlab_fake_audit')({run_dir: audited}, {});
  assert.equal(cdpTarget({}).port, 9446);
  assert.equal(cdpTarget({}).source, path.join('r494', 'run.json'));
  const batched = round('r495', {cdp_port: 9447});
  await handlers.get('memlab_batch')(
    {steps: [{tool: 'memlab_fake_audit', args: {run_dir: batched}}]},
    {},
  );
  assert.equal(cdpTarget({}).port, 9447);
});

test('a run_dir that records no port does not borrow another round’s', () => {
  loadRunManifest(round('r2', {cdp_port: 9444}));
  const t = cdpTarget({run_dir: round('r3', {url_filter: 'x'})});
  assert.equal(t.port, 9222);
  assert.match(
    t.source,
    /the default, because `run_dir` r3\/run\.json records no `config\.cdp_port`; pass `port` or set MEMLAB_CDP_PORT/,
  );
  const missing = cdpTarget({
    run_dir: path.join(os.tmpdir(), 'cdp-defaults-none', 'r9'),
  });
  assert.equal(missing.port, 9222);
  assert.match(missing.source, /`run_dir` r9\/run\.json could not be read/);
  assert.doesNotMatch(missing.source, /pass the round’s `run_dir`/);
});

test('a run_dir given as a round name reads that round’s run.json from the index', () => {
  const index = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-defaults-index-'));
  const dir = path.join(index, 'someapp', 'r493zz');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({config: {cdp_port: 9448, url_filter: 'app-host'}}),
  );
  const saved = process.env.MEMLAB_ROUND_INDEX;
  process.env.MEMLAB_ROUND_INDEX = index;
  try {
    assert.deepEqual(cdpTarget({run_dir: 'r493zz'}), {
      port: 9448,
      urlFilter: 'app-host',
      source: path.join('r493zz', 'run.json'),
    });
  } finally {
    if (saved == null) delete process.env.MEMLAB_ROUND_INDEX;
    else process.env.MEMLAB_ROUND_INDEX = saved;
  }
});

test('capture list_targets attaches to the round’s browser and says so', async () => {
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify([
        {type: 'page', title: 'The app', url: 'https://app.example/chat'},
      ]),
    );
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const {port} = srv.address();
  try {
    const dir = round('r494', {cdp_port: port});
    let reg = null;
    registerCapture({tool: (...a) => (reg = a)});
    const shape = reg[2];
    const r = await reg[reg.length - 1](
      z.object(shape).parse({list_targets: true, run_dir: dir}),
      {},
    );
    const text = r.content.map(c => c.text).join('\n');
    assert.match(
      text,
      new RegExp(
        `1 page target\\(s\\) on port ${port} \\(from r494/run.json\\)`,
      ),
    );
    assert.match(text, /https:\/\/app\.example\/chat/);
  } finally {
    srv.close();
  }
});

/**
 * A stand-in for Chrome's DevTools websocket: answers every call, and streams
 * one chunk for `takeHeapSnapshot` before answering it or failing it.
 */
const snapshotParams = [];

function fakeDevtools(snapshot) {
  return class FakeWebSocket {
    constructor() {
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      setImmediate(() => this.onopen?.());
    }
    send(raw) {
      const msg = JSON.parse(raw);
      const reply = body =>
        setImmediate(() =>
          this.onmessage?.({data: JSON.stringify({id: msg.id, ...body})}),
        );
      if (msg.method !== 'HeapProfiler.takeHeapSnapshot') {
        reply({result: {}});
        return;
      }
      snapshotParams.push(msg.params);
      this.onmessage?.({
        data: JSON.stringify({
          method: 'HeapProfiler.addHeapSnapshotChunk',
          params: {chunk: '{"snapshot":{}}'},
        }),
      });
      reply(
        snapshot === 'fails'
          ? {error: {message: 'Target crashed'}}
          : {result: {}},
      );
    }
    close() {}
  };
}

async function withDevtools(snapshot, fn) {
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify([
        {
          type: 'page',
          title: 'The app',
          url: 'https://app.example/chat',
          webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/1',
        },
      ]),
    );
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const saved = globalThis.WebSocket;
  globalThis.WebSocket = fakeDevtools(snapshot);
  try {
    return await fn(srv.address().port);
  } finally {
    globalThis.WebSocket = saved;
    await new Promise(r => srv.close(r));
  }
}

const captureOpts = (port, outDir) => ({
  port,
  urlFilter: '',
  target: 'page',
  outDir,
  titleFilter: '',
  callTimeoutMs: 2000,
  snapshotTimeoutMs: 2000,
});

test('a captured snapshot is readable by its owner only', async () => {
  const outDir = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-capture-')),
    'snaps',
  );
  const rows = await withDevtools('ok', port =>
    captureLive(captureOpts(port, outDir)),
  );
  assert.equal(rows[0].status, 'ok');
  assert.equal(fs.statSync(rows[0].path).mode & 0o777, 0o600);
  assert.equal(fs.statSync(outDir).mode & 0o777, 0o700);
  assert.deepEqual(
    fs.readdirSync(outDir).filter(f => f.endsWith('.part')),
    [],
  );
});

test('a capture that fails leaves no partial file behind', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-capture-'));
  await assert.rejects(
    withDevtools('fails', port => captureLive(captureOpts(port, outDir))),
    /Target crashed/,
  );
  assert.deepEqual(fs.readdirSync(outDir), []);
});

test('a capture records numeric values unless asked not to', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-capture-'));
  snapshotParams.length = 0;
  await withDevtools('ok', port => captureLive(captureOpts(port, outDir)));
  await withDevtools('ok', port =>
    captureLive({...captureOpts(port, outDir), numericValues: false}),
  );
  assert.deepEqual(
    snapshotParams.map(p => p.captureNumericValue),
    [true, false],
  );
});
