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
 * `memlab_leak_report` returns its rows typed in `structuredContent.rows`,
 * with the class name whole (the table clips it) and a `fingerprint`
 * (`<class>:<type>`), also in `format: "json"` and in the battery's JSON
 * sidecar, so a reader of local analysis files can name the finding.
 *
 *   npm run build-pkg && node scripts/check-leak-report-rows.mjs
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
const {registerLeakReport} = await load('tools/leak-report.js');
const {rowFingerprint, ROW_FINGERPRINT_MAX} = await load('session-record.js');
const {buildToolSidecar} = await load('tool-sidecar.js');
const {installAnalysisGuardrail} = await load('guardrail.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-report-rows-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class AVeryLongSingleDirectionDataSourceFixture {
  constructor() {
    this.payload = new Array(16).fill(1);
  }
}
const LONG = 'AVeryLongSingleDirectionDataSourceFixture';

const held = [];
const rungs = [0, 1, 2, 3].map(i => {
  while (held.length < i * 300) {
    held.push(new AVeryLongSingleDirectionDataSourceFixture());
  }
  globalThis.__rowsFixture = held;
  const file = path.join(dir, `rung_0${i}_c${i * 10}.heapsnapshot`);
  v8.writeHeapSnapshot(file);
  return {index: i, path: file, cycles: i * 10};
});
delete globalThis.__rowsFixture;
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({rungs, totals: {cycles: 30}}),
);

test('rowFingerprint is class:type, hashed past the cap', () => {
  assert.equal(rowFingerprint('Foo', 'object'), 'Foo:object');
  const long = rowFingerprint('x'.repeat(400), 'object');
  assert.equal(long.length, ROW_FINGERPRINT_MAX);
  assert.match(long, /^x+#[0-9a-f]{16}$/);
});

let structured = null;

test('structuredContent.rows names the class whole, with its fingerprint', async () => {
  let shape;
  let handler;
  registerLeakReport({
    tool: (_n, _d, s, cb) => {
      shape = s;
      handler = cb;
    },
  });
  const res = await handler(
    z.object(shape).parse({run_dir: dir, min_growth_count: 50}),
    {},
  );
  structured = res.structuredContent;
  const row = structured.rows.find(r => r.class === LONG);
  assert.ok(row, JSON.stringify(structured.rows.map(r => r.class)));
  assert.equal(row.type, 'object');
  assert.equal(row.fingerprint, `${LONG}:object`);
  assert.equal(row.net_count, 900);
  // The markdown table clips it.
  const text = res.content.map(c => c.text).join('\n');
  assert.ok(!text.split('\n').some(l => l.startsWith(`| ${LONG} `)), text);
});

test('the battery sidecar keeps the rows when the rest is too large', () => {
  const big = {...structured, padding: 'x'.repeat(20000)};
  const side = buildToolSidecar(
    'memlab_leak_report',
    'memlab_leak_report',
    '# R\n',
    {
      structuredContent: big,
    },
  );
  assert.match(side.structured.omitted, /bytes/);
  assert.ok(side.structured.rows.some(r => r.fingerprint === `${LONG}:object`));
});

test('format "json" through the guardrail carries the rows', async () => {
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
  registerLeakReport(server);
  const res = await wrapped(
    {
      method: 'tools/call',
      params: {
        name: 'memlab_leak_report',
        arguments: {run_dir: dir, min_growth_count: 50, format: 'json'},
      },
    },
    {},
  );
  const json = JSON.parse(res.content[0].text);
  assert.ok(Array.isArray(json.sections));
  assert.ok(json.rows.some(r => r.fingerprint === `${LONG}:object`));
});
