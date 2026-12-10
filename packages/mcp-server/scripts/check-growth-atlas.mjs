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
 * Unit tests for `memlab_growth_atlas` (tools/growth-atlas.ts): classes held
 * at one normalized retainer path merge into one cluster, bytes per cycle,
 * the finding-index verdict, the markdown file and the short reply, and one
 * end-to-end run over two Node heap snapshots of this process.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/. The finding index is a temp file
 * (MEMLAB_FINDINGS_INDEX), never the real one.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import {after, test} from 'node:test';
import os from 'os';
import path from 'path';
import v8 from 'v8';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'growth-atlas.js'))) {
  console.error(
    'check-growth-atlas: dist/tools/growth-atlas.js is missing; build first.',
  );
  process.exit(1);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-atlas-'));
process.env.MEMLAB_FINDINGS_INDEX = path.join(tmp, 'findings.json');
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {z} = await import('zod');
const {
  atlasSummary,
  className,
  clusterClasses,
  isGenericClass,
  clusterVerdict,
  registerGrowthAtlas,
  renderAtlas,
} = await load('tools/growth-atlas.js');
const {fingerprintOf, normalizeRetainerPath} = await load(
  'tools/finding-index.js',
);

let nextId = 1;
/** A class placed under `holder` (null: no traceable instance). */
function placed(name, netSize, holder, netCount = 100) {
  return {
    cls: {name, type: 'object', netCount, netSize},
    key: holder,
    holder: holder == null ? null : `${holder} ⋯`,
    tail: holder,
    trace: holder == null ? null : `${holder} --x--> ${name} (object)`,
    exampleIds: holder == null ? [] : [nextId++, nextId++],
    devOnly: false,
  };
}

test('classes under one holder are one cluster; bytes summed, largest first', () => {
  const h = 'Window (native) --store--> Store (object) --items-->';
  const clusters = clusterClasses([
    placed('(string)', 100_000, h),
    placed('Item', 300_000, h),
    placed('CacheEntry', 250_000, 'Window (native) --cache-->'),
    placed('', 40_000, null),
  ]);
  assert.equal(clusters.length, 3);
  assert.equal(clusters[0].netSize, 400_000);
  assert.equal(clusters[0].netCount, 200);
  assert.deepEqual(
    clusters[0].classes.map(c => c.name),
    ['Item', '(string)'],
  );
  // The largest class's path and examples stand for the cluster.
  assert.match(clusters[0].trace, /--x--> Item \(object\)$/);
  assert.equal(clusters[0].exampleIds.length, 2);
  // An unnamed, untraceable class is its own cluster, named by its type.
  assert.equal(clusters[2].key, '(no traceable instance) object::(object)');
  assert.equal(clusters[2].tail, '(no traceable instance) (object)');
  assert.equal(clusters[2].trace, null);
  assert.equal(className({name: '', type: 'native'}), '(native)');
});

test('a generic engine class is not placed under the holder of its newest sample', () => {
  assert.equal(
    isGenericClass({name: '(object elements)', type: 'array'}),
    true,
  );
  assert.equal(
    isGenericClass({name: 'system / Context', type: 'object'}),
    true,
  );
  assert.equal(isGenericClass({name: '', type: 'closure'}), true);
  assert.equal(isGenericClass({name: 'Item', type: 'object'}), false);
  const h = 'Window (native) --store--> Store (object) --items-->';
  const generic = {
    ...placed('(object elements)', 500_000, null),
    exampleIds: [nextId++],
    generic: true,
    sampleHolder: 'Store (object) --table--> ⋯',
  };
  const clusters = clusterClasses([generic, placed('Item', 300_000, h)]);
  assert.equal(clusters.length, 2);
  assert.equal(clusters[0].generic, true);
  assert.equal(clusters[0].holder, null);
  assert.equal(clusters[0].trace, null);
  assert.equal(clusters[0].tail, '(spread over many holders)');
  const md = renderAtlas(clusters, {
    first: '/r/rung_00.heapsnapshot',
    last: '/r/rung_02.heapsnapshot',
    cycles: 10,
    rungs: 3,
    generated: 'now',
  });
  assert.match(md, /Held by: no single holder/);
  assert.match(md, /newest sample sits under `Store \(object\) --table--> ⋯`/);
  assert.match(
    md,
    /memlab_cohort_owners\(\{classes: \["\(object elements\)"\]\}\)/,
  );
});

test('untraceable classes of one name but two types stay apart', () => {
  const closure = placed('Foo', 10_000, null);
  closure.cls.type = 'closure';
  const clusters = clusterClasses([placed('Foo', 20_000, null), closure]);
  assert.equal(clusters.length, 2);
  assert.deepEqual(
    clusters.map(c => c.netSize),
    [20_000, 10_000],
  );
});

test('verdict: KNOWN / FIXED by fingerprint, a likely match, an empty index', () => {
  const [c] = clusterClasses([placed('Item', 1, 'Window --store--> Store')]);
  const trace = c.trace;
  const signature = normalizeRetainerPath(trace);
  const fp = fingerprintOf(signature, ['Item']);
  const finding = (over = {}) => ({
    fingerprint: fp,
    signature,
    growing_classes: ['Item'],
    first_seen_round: 'r12',
    last_seen_round: 'r12',
    status: 'known',
    seen_count: 1,
    ...over,
  });
  const index = findings => ({
    index: {version: 1, findings, combos_driven: {}},
    indexPath: '/nonexistent',
  });
  assert.equal(clusterVerdict(index({[fp]: finding()}), c), 'KNOWN (r12)');
  assert.equal(
    clusterVerdict(index({[fp]: finding({status: 'fixed'})}), c),
    'KNOWN-AND-FIXED (r12)',
  );
  // Same path, another class set: a different fingerprint, a likely match.
  const other = finding({
    fingerprint: 'abcdef012345',
    growing_classes: ['Other'],
    title: 'store items',
  });
  assert.match(
    clusterVerdict(index({abcdef012345: other}), c),
    /^NEW, maybe `abcdef012345` known "store items"$/,
  );
  assert.equal(clusterVerdict(index({}), c), 'NEW (index empty)');
  const [untraced] = clusterClasses([placed('X', 1, null)]);
  assert.equal(clusterVerdict(index({[fp]: finding()}), untraced), '—');
});

test('the atlas file and the reply', () => {
  const clusters = clusterClasses([
    placed('A', 800_000, 'Window .a'),
    placed('B', 200_000, 'Window .b'),
  ]);
  clusters[0].module = 'StoreModule';
  clusters[0].verdict = 'NEW';
  const md = renderAtlas(clusters, {
    first: '/r/rung_00_c0.heapsnapshot',
    last: '/r/rung_03_c80.heapsnapshot',
    cycles: 80,
    rungs: 4,
    generated: '2026-01-01T00:00:00Z',
  });
  assert.match(md, /^# Growth atlas/);
  assert.match(md, /4 rungs, .*, 80 cycles; 2 cluster\(s\)\./);
  assert.match(
    md,
    /\| 1 +\| Window \.a → A +\| +\+781\.3 KB \| +9\.8 KB \| NEW +\|/,
  );
  assert.match(md, /^## 1\. A$/m);
  assert.match(md, /- Held by: `Window \.a ⋯`/);
  assert.match(md, /- Growth: \+100 objects, \+781\.3 KB self; 9\.8 KB\/cycle/);
  assert.match(md, /- Module: `StoreModule`/);
  assert.match(
    md,
    /memlab_load_snapshot\(\{file_path: "\/r\/rung_03_c80\.heapsnapshot"\}\)` → `memlab_retainer_trace\(\{node_id: \d+\}\)/,
  );
  const reply = atlasSummary(clusters, 80, '/r/analysis/growth_atlas.md', 1);
  assert.match(reply, /^## Growth atlas: 2 cluster\(s\)/);
  assert.match(reply, /1\. Window \.a → A — \+781\.3 KB, 9\.8 KB\/cycle — NEW/);
  assert.match(reply, /… 1 more in the file\./);
  assert.match(reply, /`\/r\/analysis\/growth_atlas\.md`$/);
});

test('end to end: two snapshots of this process, written to `out`', async () => {
  let shape = null;
  let handler = null;
  registerGrowthAtlas({
    tool: (...a) => {
      shape = a.find((x, i) => i > 0 && x != null && typeof x === 'object');
      handler = a.at(-1);
    },
  });
  globalThis.__atlasGrowth = {items: []};
  const paths = [0, 1].map(i => {
    for (let k = 0; k < 3000 * i; k++) {
      globalThis.__atlasGrowth.items.push({
        k,
        s: `item-${k}-${'x'.repeat(40)}`,
      });
    }
    return v8.writeHeapSnapshot(path.join(tmp, `atlas_${i}.heapsnapshot`));
  });
  const out = path.join(tmp, 'analysis', 'growth_atlas.md');
  const res = await handler(
    z
      .object(shape)
      .parse({paths, out, min_bytes: 16 * 1024, background: false}),
    {},
  );
  const text = res.content.map(c => c.text).join('\n');
  assert.ok(!res.isError, text);
  assert.match(text, /^## Growth atlas: \d+ cluster\(s\)/m);
  assert.match(text, /NEW \(index empty\)/);
  const md = fs.readFileSync(out, 'utf8');
  // The grown array's records, at the path through the global that holds them.
  assert.match(md, /__atlasGrowth/);
  assert.match(md, /- Finding index: NEW \(index empty\)/);
  // The temp index was read, not created.
  assert.ok(!fs.existsSync(process.env.MEMLAB_FINDINGS_INDEX));
});
