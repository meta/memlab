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
 * Unit tests for the settle rung in the ladder modes of `memlab_detached_dom`
 * and `memlab_pending_promises` (ladder-shape.ts `settleVerdict` /
 * `shapeWithSettle`, analysis-battery.ts `settleDrainHeadlines`): growth that
 * is gone at the settle rung reads DRAINED, never as a STEP leak.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/. The rungs are real heap snapshots of this
 * process, written with a population that grows, holds, then drains.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';
import zlib from 'zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'ladder-shape.js'))) {
  console.error(
    'check-settle-ladders: dist/ladder-shape.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {settleVerdict, shapeWithSettle} = await load('ladder-shape.js');
const {registerDetachedDom} = await load('tools/detached-dom.js');
const {registerPendingPromises} = await load('tools/pending-promises.js');
const {registerCensus} = await load('tools/census.js');
const {registerSettleCheck} = await load('tools/settle-check.js');
const {terseText} = await load('terse-output.js');
const {settleDrainHeadlines} = await load('tools/analysis-battery.js');
const {registerCollectionDiff, settleOfRun} = await load(
  'tools/collection-diff.js',
);
const {z} = await import('zod');

const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

function handlerOf(register) {
  let handler;
  register({
    tool: (_name, _description, _schema, cb) => {
      handler = cb;
    },
  });
  return handler;
}

const textOf = r => r.content.map(c => c.text ?? '').join('\n');

// Constructor names a heap snapshot reports as detached DOM. A function under
// a string-literal key keeps that name; a class bound to a const does not.
const DetachedDiv = {'Detached HTMLDivElement': function () {}}[
  'Detached HTMLDivElement'
];
const DetachedSpan = {'Detached HTMLSpanElement': function () {}}[
  'Detached HTMLSpanElement'
];

/**
 * A round of 4 driven rungs plus a settle rung. Divs and pending promises
 * jump at the first rung and stay (a STEP) until settle, where they are gone;
 * spans grow every rung and survive settle.
 */
function writeRound({withHeldSpans}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-ladders-'));
  fs.mkdirSync(path.join(dir, 'snapshots'));
  const plan = [
    {name: 'rung_00_c0', divs: 2, spans: 0, promises: 1},
    {name: 'rung_01_c10', divs: 60, spans: 10, promises: 40},
    {name: 'rung_02_c20', divs: 60, spans: 20, promises: 40},
    {name: 'rung_03_c30', divs: 60, spans: 30, promises: 40},
    {name: 'rung_99_settle', divs: 2, spans: 30, promises: 1},
  ];
  const files = [];
  for (const p of plan) {
    if (!withHeldSpans) p.spans = 0;
    globalThis.__settleFixture = {
      divs: Array.from({length: p.divs}, () => new DetachedDiv()),
      spans: Array.from({length: p.spans}, () => new DetachedSpan()),
      promises: Array.from({length: p.promises}, () => {
        const pending = new Promise(() => {});
        pending.then(() => 1);
        return pending;
      }),
    };
    files.push(
      v8.writeHeapSnapshot(
        path.join(dir, 'snapshots', `${p.name}.heapsnapshot`),
      ),
    );
  }
  delete globalThis.__settleFixture;
  const run = {
    rungs: files.slice(0, 4).map((f, i) => ({
      index: i,
      path: f,
      cycles: i * 10,
    })),
    settle_rung: {path: files[4], after_rung_index: 3},
  };
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(run));
  return dir;
}

test('settleVerdict uses the 10% drain bar and needs growth', () => {
  assert.equal(settleVerdict(18, 1239, 0), 'DRAINED');
  assert.equal(settleVerdict(18, 1239, 120), 'DRAINED');
  assert.equal(settleVerdict(18, 1239, 200), 'HELD');
  assert.equal(settleVerdict(18, 1239, 1239), 'HELD');
  assert.equal(settleVerdict(18, 18, 0), null);
  assert.equal(settleVerdict(18, 1239, null), null);
});

test('a drained growth shape is never printed bare', () => {
  assert.equal(
    shapeWithSettle('STEP', 'DRAINED'),
    'DRAINS at settle (driven: STEP)',
  );
  assert.equal(shapeWithSettle('LINEAR', 'HELD'), 'LINEAR');
  assert.equal(shapeWithSettle('STEP', null), 'STEP');
  assert.equal(shapeWithSettle('FLAT', 'DRAINED'), 'FLAT');
});

const dir = writeRound({withHeldSpans: true});
const drainedDir = writeRound({withHeldSpans: false});

test('detached ladder adds the settle column and per-row verdicts', async () => {
  const handler = handlerOf(registerDetachedDom);
  const r = await handler({run_dir: dir, limit: 20, include_settle: true});
  assert.notEqual(r.isError, true, textOf(r));
  const text = textOf(r);
  assert.match(text, /rung_99_settle\.heapsnapshot \(settle\)/);
  assert.match(
    text,
    /shape \*\*STEP\+LINEAR\*\*, \*\*\d+ at settle\*\* → \*\*HELD\*\*/,
  );
  assert.doesNotMatch(text, /DRAINED at settle — not a leak/);
  const row = name =>
    text.split('\n').find(l => l.startsWith(`| Detached ${name}`)) ?? '';
  assert.match(
    row('HTMLDivElement'),
    /\| DRAINED\s+\| DRAINS at settle \(driven: STEP\)\s+\|$/,
  );
  assert.match(row('HTMLSpanElement'), /\| HELD\s+\| LINEAR\s+\|$/);
  assert.match(text, /1 HELD \/ 1 DRAINED of the rows shown/);
  // The battery digest lifts rows by a bare growth shape in the last cell.
  const digestRow = /\| (STEP\+LINEAR|STEP|LINEAR|ONSET)\s+\|$/;
  assert.ok(!digestRow.test(row('HTMLDivElement')));
  assert.ok(digestRow.test(row('HTMLSpanElement')));
  assert.deepEqual(
    settleDrainHeadlines(new Map([['memlab_detached_dom.ladder', text]])),
    [],
  );
});

test('a ladder whose whole growth drained says so, and the battery lifts it', async () => {
  const handler = handlerOf(registerDetachedDom);
  const text = textOf(
    await handler({run_dir: drainedDir, limit: 20, include_settle: true}),
  );
  assert.match(text, /shape \*\*DRAINS at settle \(driven: STEP\)\*\*/);
  const line = text.split('\n').find(l => l.startsWith('**DRAINED at settle'));
  assert.match(
    line,
    /^\*\*DRAINED at settle — not a leak:\*\* DOM elements grew \d+ → \d+ over the driven ladder/,
  );
  const lifted = settleDrainHeadlines(
    new Map([
      ['memlab_detached_dom.ladder', text],
      ['memlab_detached_dom', text],
    ]),
  );
  assert.equal(lifted.length, 1);
  assert.match(
    lifted[0],
    /^\*\*Detached DOM: DRAINED at settle — not a leak\.\*\* DOM elements grew/,
  );
});

test('include_settle: false keeps the driven-only ladder', async () => {
  const handler = handlerOf(registerDetachedDom);
  const text = textOf(
    await handler({run_dir: dir, limit: 20, include_settle: false}),
  );
  assert.doesNotMatch(text, /settle/i);
  assert.match(text, /\| Detached HTMLDivElement[^\n]*\| STEP\s+\|$/m);
});

test('settle_check keeps its heap line in a terse session', async () => {
  const handler = handlerOf(registerSettleCheck);
  const text = textOf(
    await handler({
      run_dir: dir,
      limit: 25,
      min_growth: 100,
      trace_held: false,
      trace_sample: 40,
    }),
  );
  const heap = text
    .split('\n')
    .find(l =>
      /^Heap self size .*(reclaimed by settling|nothing reclaimed)/.test(l),
    );
  assert.ok(heap != null, text);
  assert.ok(terseText(text).split('\n').includes(heap), terseText(text));
});

test('settle_check names a class under min_growth that settle kept, and gives no all-clear', async () => {
  const handler = handlerOf(registerSettleCheck);
  const text = textOf(
    await handler({
      run_dir: dir,
      limit: 25,
      min_growth: 100,
      trace_held: false,
      trace_sample: 40,
    }),
  );
  assert.doesNotMatch(text, /Everything that grew came back/);
  assert.match(
    text,
    /\*\*Under the 100 floor but mostly held\*\* \(\d+; baseline → busy → settled\): [^\n]*Detached HTMLSpanElement \(object\) 0 → 30 → 30/,
    text,
  );
});

test('pending promises ladder reads the settle rung', async () => {
  const handler = handlerOf(registerPendingPromises);
  const text = textOf(
    await handler({
      run_dir: dir,
      top: 5,
      group_by: 'promise',
      include_settle: true,
    }),
  );
  assert.match(
    text,
    /→ \*\*\d+ at settle\*\* \(`rung_99_settle\.heapsnapshot`\) → \*\*DRAINED\*\*/,
  );
  assert.match(
    text,
    /\*\*DRAINED at settle — not a leak:\*\* pending promises grew/,
  );
  assert.match(text, /\| At settle \|/);
  assert.doesNotMatch(text, /gain reactions every cycle and HOLD/);
});

test('pending promises by creator marks the drained creator', async () => {
  const handler = handlerOf(registerPendingPromises);
  const text = textOf(
    await handler({
      run_dir: dir,
      top: 5,
      group_by: 'creator',
      include_settle: true,
    }),
  );
  assert.match(text, /\| +settle +\|/);
  assert.match(text, /DRAINED/);
  assert.match(text, /gained reactions while driven but DRAINED at settle/);
});

test('without a settle rung, the battery headline has nothing to lift', () => {
  assert.deepEqual(
    settleDrainHeadlines(
      new Map([['memlab_detached_dom', '**DOM elements: 1 → 2**']]),
    ),
    [],
  );
});

test('collection_diff reads the settle rung run.json names', async () => {
  let schema;
  let handler;
  registerCollectionDiff({
    tool: (_name, _description, s, cb) => {
      schema = s;
      handler = cb;
    },
  });
  const call = async args =>
    textOf(
      await handler(
        z.object(schema).parse({
          run_dir: dir,
          min_growth: 5,
          key_profile: false,
          ...args,
        }),
        {},
      ),
    );
  const rows = await call({detail: 'rows'});
  assert.doesNotMatch(rows, /no settle rung/i, rows);
  assert.match(rows, /rung_99_settle/);
  assert.match(rows, /leak candidates by Shape/);
  assert.match(rows, /Shape is not the leak gate/);
  // Spans grow every rung and are kept at settle; divs step and drain.
  const spans = rows.split('\n').find(l => /spans/.test(l)) ?? '';
  assert.match(spans, /linear/, rows);
  const divs = rows.split('\n').find(l => /divs/.test(l)) ?? '';
  assert.match(divs, /drains-at-settle/, rows);
  const full = await call({detail: 'full'});
  assert.doesNotMatch(full, /No settle rung in this ladder/);
  const off = await call({detail: 'rows', include_settle: false});
  assert.match(off, /no settle rung: survival unknown/);
});

test('a settle rung collection_diff fails to read is a note, not "no settle rung"', () => {
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-bad-'));
  fs.writeFileSync(path.join(bad, 'run.json'), '{"rungs": [');
  const st = settleOfRun(bad, undefined);
  assert.equal(st.path, null);
  assert.match(
    st.note ?? '',
    /^reading the settle rung of run\.json failed: \S/,
  );
  const good = settleOfRun(dir, undefined);
  assert.equal(good.note, null);
  assert.match(good.path ?? '', /rung_99_settle/);
});

/**
 * A run that reloaded after rung 2: spans grow 0 → 10 → 20 in segment 0 and
 * stay at 20 in segment 1, whose settle rung keeps 20.
 */
function writeSplitRound() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-split-'));
  fs.mkdirSync(path.join(out, 'snapshots'));
  const plan = [
    ['rung_00_c0', 0],
    ['rung_01_c10', 10],
    ['rung_02_c20', 20],
    ['rung_03_c0', 20],
    ['rung_04_c10', 20],
    ['rung_05_c20', 20],
    ['rung_99_settle', 20],
  ];
  const files = plan.map(([name, spans]) => {
    globalThis.__settleFixture = {
      spans: Array.from({length: spans}, () => new DetachedSpan()),
    };
    return v8.writeHeapSnapshot(
      path.join(out, 'snapshots', `${name}.heapsnapshot`),
    );
  });
  delete globalThis.__settleFixture;
  fs.writeFileSync(
    path.join(out, 'run.json'),
    JSON.stringify({
      rungs: files.slice(0, 6).map((f, i) => ({
        index: i,
        path: f,
        cycles: (i % 3) * 10,
      })),
      ladder_splits_after_rung: [2],
      settle_rung: {path: files[6], after_rung_index: 5},
    }),
  );
  return out;
}

test('memlab_census reads one segment of a split run, with its own settle rung', async () => {
  const split = writeSplitRound();
  const handler = handlerOf(registerCensus);
  const call = args =>
    handler({
      run_dir: split,
      metrics: ['detached'],
      class_names: ['Detached HTMLSpanElement'],
      ...args,
    });
  const refused = await call({});
  assert.equal(refused.isError, true, textOf(refused));
  assert.match(textOf(refused), /ladder is split/);
  const first = textOf(await call({segment: 0}));
  assert.match(first, /3 rung\(s\), /, first);
  assert.match(first, /\|\s*c0\s*\|\s*c10\s*\|\s*c20\s*\|\s*Δ\/cycle/, first);
  assert.match(first, /has no settle rung of its own/, first);
  assert.doesNotMatch(first, /No settle rung in this round|Re-drive/, first);
  const second = textOf(await call({segment: 1}));
  assert.match(second, /3 rung\(s\) \+ a settle rung/, second);
  // `segment` with `paths` would merge the isolates the paths span.
  const loose = await handler({
    paths: fs
      .readdirSync(path.join(split, 'snapshots'))
      .map(f => path.join(split, 'snapshots', f)),
    segment: 0,
    metrics: ['detached'],
  });
  assert.equal(loose.isError, true, textOf(loose));
  assert.match(textOf(loose), /`segment` needs `run_dir`/);
  // A settle rung kept only compressed is read like a compressed driven rung.
  for (const name of ['rung_05_c20', 'rung_99_settle']) {
    const f = path.join(split, 'snapshots', `${name}.heapsnapshot`);
    fs.writeFileSync(`${f}.gz`, zlib.gzipSync(fs.readFileSync(f)));
    fs.unlinkSync(f);
  }
  const gz = await call({segment: 1});
  assert.notEqual(gz.isError, true, textOf(gz));
  assert.match(textOf(gz), /3 rung\(s\) \+ a settle rung/, textOf(gz));
});

test('memlab_census reads settle with the shared drain bar and prints the shared Shape', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-census-'));
  fs.mkdirSync(path.join(out, 'snapshots'));
  const DetachedP = {'Detached HTMLParagraphElement': function () {}}[
    'Detached HTMLParagraphElement'
  ];
  const plan = [
    ['rung_00_c0', 100, 0, 50],
    ['rung_01_c10', 120, 10, 50],
    ['rung_02_c20', 140, 20, 50],
    ['rung_03_c30', 150, 30, 50],
    ['rung_99_settle', 101, 30, 200],
  ];
  const files = plan.map(([name, divs, spans, paras]) => {
    globalThis.__settleFixture = {
      divs: Array.from({length: divs}, () => new DetachedDiv()),
      spans: Array.from({length: spans}, () => new DetachedSpan()),
      paras: Array.from({length: paras}, () => new DetachedP()),
    };
    return v8.writeHeapSnapshot(
      path.join(out, 'snapshots', `${name}.heapsnapshot`),
    );
  });
  delete globalThis.__settleFixture;
  fs.writeFileSync(
    path.join(out, 'run.json'),
    JSON.stringify({
      rungs: files
        .slice(0, 4)
        .map((f, i) => ({index: i, path: f, cycles: i * 10})),
      settle_rung: {path: files[4], after_rung_index: 3},
    }),
  );
  const handler = handlerOf(registerCensus);
  const text = textOf(
    await handler({
      run_dir: out,
      metrics: ['detached'],
      class_names: [
        'Detached HTMLDivElement',
        'Detached HTMLSpanElement',
        'Detached HTMLParagraphElement',
      ],
    }),
  );
  assert.match(
    text,
    /\|\s*Shape\s*\|\s*Last Δ\s*\|\s*Settle verdict\s*\|/,
    text,
  );
  const row = name => text.split('\n').find(l => l.startsWith(`| ${name}`));
  // 2% of the growth kept: drained, as every other ladder tool reads it.
  assert.match(
    row('class:Detached HTMLDivElement'),
    /drains-at-settle \(driven: linear\)\s*\|\s*\+10\s*\|\s*\*\*DRAINED\*\*/,
    text,
  );
  assert.match(
    row('class:Detached HTMLSpanElement'),
    /\|\s*linear\s*\|\s*\+10\s*\|\s*\*\*HELD\*\*\s*\|$/,
    text,
  );
  // Flat while driven, larger after idle: growth nothing drove.
  assert.match(
    row('class:Detached HTMLParagraphElement'),
    /\|\s*grew after settle\s*\|$/,
    text,
  );
});

test('memlab_census says "appeared only after settle" only for a population absent on every driven rung', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-census-'));
  fs.mkdirSync(path.join(out, 'snapshots'));
  // Shapes nothing else in this process has, built field by field so no
  // literal's boilerplate outlives them: a rung can hold none.
  const shaped = keys => () => {
    const o = {};
    for (const k of keys) o[k] = [];
    return o;
  };
  const plan = [
    ['rung_00_c0', 50, 0],
    ['rung_01_c10', 20, 0],
    ['rung_02_c20', 0, 0],
    ['rung_03_c30', 0, 0],
    ['rung_99_settle', 30, 12],
  ];
  const files = plan.map(([name, back, late]) => {
    globalThis.__settleFixture = {
      back: Array.from(
        {length: back},
        shaped(['cacheVersion', 'next', 'prev']),
      ),
      late: Array.from({length: late}, shaped(['memoizedProps', 'stateNode'])),
    };
    return v8.writeHeapSnapshot(
      path.join(out, 'snapshots', `${name}.heapsnapshot`),
    );
  });
  delete globalThis.__settleFixture;
  fs.writeFileSync(
    path.join(out, 'run.json'),
    JSON.stringify({
      rungs: files
        .slice(0, 4)
        .map((f, i) => ({index: i, path: f, cycles: i * 10})),
      settle_rung: {path: files[4], after_rung_index: 3},
    }),
  );
  const handler = handlerOf(registerCensus);
  const text = textOf(
    await handler({
      run_dir: out,
      metrics: ['lru_cache_nodes', 'react_fibers'],
    }),
  );
  const row = name => text.split('\n').find(l => l.startsWith(`| ${name} `));
  // 50 → 20 → 0 → 0, then 30 at settle: it was there at the first rung.
  assert.match(row('lru_cache_nodes'), /\|\s*50\s*\|\s*20\s*\|\s*0\s*\|/, text);
  assert.doesNotMatch(
    row('lru_cache_nodes'),
    /appeared only after settle/,
    text,
  );
  assert.match(
    row('react_fibers'),
    /\|\s*0\s*\|\s*12\s*\|.*appeared only after settle\s*\|$/,
    text,
  );
});

test('pending promises by creator does not count a creator back at its baseline as held', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-creator-'));
  fs.mkdirSync(path.join(out, 'snapshots'));
  const plan = [
    ['rung_00_c0', 1],
    ['rung_01_c10', 50],
    ['rung_02_c20', 100],
    ['rung_03_c30', 1],
    ['rung_99_settle', 1],
  ];
  const files = plan.map(([name, n]) => {
    globalThis.__settleFixture = {
      promises: Array.from({length: n}, () => {
        const pending = new Promise(() => {});
        pending.then(function backToBaselineFixture() {
          return 1;
        });
        return pending;
      }),
    };
    return v8.writeHeapSnapshot(
      path.join(out, 'snapshots', `${name}.heapsnapshot`),
    );
  });
  delete globalThis.__settleFixture;
  fs.writeFileSync(
    path.join(out, 'run.json'),
    JSON.stringify({
      rungs: files
        .slice(0, 4)
        .map((f, i) => ({index: i, path: f, cycles: i * 10})),
      settle_rung: {path: files[4], after_rung_index: 3},
    }),
  );
  const handler = handlerOf(registerPendingPromises);
  const text = textOf(
    await handler({
      run_dir: out,
      top: 5,
      group_by: 'creator',
      include_settle: true,
    }),
  );
  assert.match(text, /backToBaselineFixture/, text);
  assert.doesNotMatch(text, /creator\(s\) gain reactions every/, text);
});
