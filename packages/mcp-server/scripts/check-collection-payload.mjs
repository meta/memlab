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
 * `memlab_collection_diff` names what a growing collection holds: a
 * module-level Set of subscriber closures is named by the class the closures
 * capture, with its share, a sample holder chain and a least-squares slope.
 *
 *   npm run build-pkg && node scripts/check-collection-payload.mjs
 *
 * Runs against the BUILT dist/, on heap snapshots of this process.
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
if (!fs.existsSync(path.join(dist, 'tools/collection-diff.js'))) {
  console.error('check-collection-payload: dist/ is missing; build first.');
  process.exit(1);
}
const {registerCollectionDiff, dominantCapture} = await import(
  pathToFileURL(path.join(dist, 'tools/collection-diff.js')).href
);

let nextId = 100;
function node(type, name, references = []) {
  return {id: nextId++, type, name, references, referrers: []};
}
function closureOver(captured) {
  const ctx = node('hidden', 'system / Context', [
    {type: 'context', name_or_index: 'source', toNode: captured},
  ]);
  return node('closure', 'onChange', [
    {type: 'internal', name_or_index: 'context', toNode: ctx},
  ]);
}

test('closures count as the objects their scopes capture', () => {
  const store = node('object', 'StoreFixture');
  const other = node('object', 'OtherFixture');
  const elems = [
    ...Array.from({length: 9}, () => closureOver(store)),
    closureOver(other),
    node('closure', 'bare'),
  ];
  const d = dominantCapture(elems);
  assert.equal(d.className, 'StoreFixture');
  assert.equal(d.count, 9);
  assert.equal(d.sampled, 11);
  assert.equal(d.viaClosure, true);
  // Plain objects count as themselves.
  const objs = dominantCapture([node('object', 'Row'), node('object', 'Row')]);
  assert.deepEqual(
    [objs.className, objs.count, objs.viaClosure],
    ['Row', 2, false],
  );
  assert.equal(dominantCapture([]), null);
  // A block-scoped binding is a hidden indexed slot of the scope.
  const blockCtx = node('object', 'system / Context', [
    {type: 'hidden', name_or_index: '0', toNode: store},
  ]);
  const blockFn = node('closure', '', [
    {type: 'internal', name_or_index: 'context', toNode: blockCtx},
  ]);
  assert.equal(dominantCapture([blockFn]).className, 'StoreFixture');
});

test('closure capture is decided by the majority, not the first entry', () => {
  const source = node('object', 'DataSourceFixture');
  const elems = [source, ...Array.from({length: 5}, () => closureOver(source))];
  const d = dominantCapture(elems);
  assert.equal(d.className, 'DataSourceFixture');
  assert.equal(d.count, 6);
  assert.equal(d.viaClosure, true);
  assert.equal(d.example.type, 'closure', 'the sample traces a closure');
  const mostlyDirect = dominantCapture([
    closureOver(source),
    node('object', 'DataSourceFixture'),
    node('object', 'DataSourceFixture'),
  ]);
  assert.equal(mostlyDirect.viaClosure, false);
});

class DataSourceFixture {
  constructor(i) {
    this.rows = [i];
  }
  read() {
    return this.rows;
  }
}
const subscribers = new Set();
function subscribe(source) {
  subscribers.add(() => source.read());
}
globalThis.__payloadFixtureKeep = () => subscribers.size;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collection-payload-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));
const files = [0, 1, 2, 3].map(i => {
  while (subscribers.size < 40 + i * 40) {
    subscribe(new DataSourceFixture(subscribers.size));
  }
  return v8.writeHeapSnapshot(path.join(dir, `rung_0${i}.heapsnapshot`));
});
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    rungs: files.map((p, i) => ({index: i, path: p, cycles: i * 10})),
  }),
);

test('a growing subscriber set is named by the class its closures capture', async () => {
  let schema;
  let handler;
  registerCollectionDiff({
    tool: (_name, _description, shape, cb) => {
      schema = z.object(shape);
      handler = cb;
    },
  });
  const result = await handler(
    schema.parse({run_dir: dir, include_settle: false, limit: 50}),
    {},
  );
  const text = result.content.map(c => c.text ?? '').join('\n');
  assert.match(text, /LSQ\/cycle \(r²\)/, text);
  const row = text
    .split('\n')
    .find(l => /subscribers/.test(l) && l.startsWith('|'));
  assert.ok(row != null, text);
  assert.match(row, /\| +4\.00 \(1\.00\) \|/, row);
  const line = text
    .split('\n')
    .find(l => l.startsWith('- `') && l.includes('subscribers'));
  assert.ok(line != null, text);
  assert.match(
    line,
    /closures capturing `DataSourceFixture` in 100% of 160 sampled entries/,
  );
  assert.match(
    line,
    /Sample trace: Set @\d+ .*\.source → DataSourceFixture @\d+$/,
  );

  const off = await handler(
    schema.parse({
      run_dir: dir,
      include_settle: false,
      limit: 50,
      include_payload: false,
    }),
    {},
  );
  assert.doesNotMatch(
    off.content.map(c => c.text ?? '').join('\n'),
    /What the growing collections hold/,
  );
  // Censused rungs again: the payload comes back without a fresh parse.
  const again = await handler(
    schema.parse({run_dir: dir, include_settle: false, limit: 50}),
    {},
  );
  const againLine = again.content
    .map(c => c.text ?? '')
    .join('\n')
    .split('\n')
    .find(l => l.startsWith('- `') && l.includes('subscribers'));
  assert.equal(againLine, line);
});
