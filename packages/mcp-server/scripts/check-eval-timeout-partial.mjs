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
 * A timed-out `memlab_eval` keeps its work (tools/eval.ts): the partial
 * `result`, or the code's top-level variables when `result` was never
 * assigned, plus `{edges_visited, nodes_visited, elapsed_ms}`; a node's
 * `references` / `referrers` iterate lazily over the snapshot's edge arrays;
 * the lint pass estimates a per-edge `stableKey` loop (eval-cost.ts). A run
 * that a limit stopped (timeout, max_nodes, server memory) also carries
 * `structuredContent.error = {kind, limit, elapsed_ms, nodes_visited, ...}`.
 *
 *   npm run build-pkg && node scripts/check-eval-timeout-partial.mjs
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
    'check-eval-timeout-partial: dist/tools/eval.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {
  lazyEdgesForTest,
  runEval,
  setEvalHeapFractionForTest,
  EVAL_HEAP_FRACTION,
} = await load('tools/eval.js');
const {FULL_HEAP_WALK, edgeLoopCostHints, pathWalksPerEdge} =
  await load('eval-cost.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const {getSnapshot} = await load('heap-state.js');
const {probeRung} = await load('tools/ladder-probe.js');
const {registerEvalAcross} = await load('tools/eval-across.js');
const {getPopulation} = await load('result-handles.js');
const {endAnalysisBudget} = await load('analysis-budget.js');
const {z} = await import('zod');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-timeout-partial-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class TimeoutPartialRegistry {
  constructor() {
    this.byName = {};
    for (let i = 0; i < 3000; i++) this.byName[`entry${i}`] = {i};
  }
}
globalThis.__timeoutPartialFixture = new TimeoutPartialRegistry();
const file = v8.writeHeapSnapshot(path.join(dir, 'partial.heapsnapshot'));
delete globalThis.__timeoutPartialFixture;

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
  const text = r.content.map(c => c.text).join('\n');
  return {
    value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)),
    text,
    isError: r.isError === true,
    error: r.structuredContent?.error,
  };
}

const dict =
  "const holder = helpers.byClass('TimeoutPartialRegistry')[0]; " +
  "const dict = helpers.edgeTarget(holder, 'byName');";

test('lazy references / referrers match the eager getters', async () => {
  await withSnapshotAt(file, () => {
    const snap = getSnapshot({allowLight: true});
    let checked = 0;
    for (let i = 0; i < snap.nodes.length && checked < 400; i += 97) {
      const node = snap.nodes.get(i);
      for (const prop of ['references', 'referrers']) {
        const lazy = lazyEdgesForTest(node, prop);
        assert.ok(lazy != null, `lazy ${prop} for @${node.id}`);
        const eager = node[prop].map(e => `${e.type}:${e.name_or_index}`);
        assert.deepEqual(
          [...lazy].map(e => `${e.type}:${e.name_or_index}`),
          eager,
        );
        assert.equal(lazy.length, eager.length);
      }
      checked++;
    }
    assert.ok(checked > 50);
  });
  const {value, text} = await evalOn({
    code: `${dict} const n = snapshot.getNodeById(dict); let first = null; for (const e of n.references) { first = e.name_or_index; break; } result = {len: n.references.length, count: [...n.references].length, mapped: n.references.map(e => 1).length, first: first != null};`,
  });
  assert.ok(value.len >= 3000, text);
  assert.equal(value.len, value.count, text);
  assert.equal(value.len, value.mapped, text);
  assert.equal(value.first, true, text);
});

test('a lazy list counts only the edges its iteration yields', () => {
  const good = {type: 'property', name_or_index: 'a'};
  const slots = [good, null, {type: 7, name_or_index: 'b'}, good];
  const node = {
    nodeIndex: 0,
    snapshot: {
      _firstEdgePointers: new Uint32Array([0, slots.length]),
      _edgeFieldsCount: 1,
      edges: {get: i => slots[i]},
    },
  };
  const lazy = lazyEdgesForTest(node, 'references');
  assert.equal(lazy.length, 2);
});

test('a timeout keeps the partial result and reports edges, nodes, elapsed', async () => {
  const {value, text} = await evalOn({
    code: `${dict} const n = snapshot.getNodeById(dict); result = {seen: 0}; for (;;) { for (const e of n.references) result.seen++; }`,
    timeout_ms: 400,
  });
  assert.ok(value.seen > 0, text);
  assert.match(text, /WALL-CLOCK TIMEOUT after 400ms/);
  const m = text.match(/partial: (\{[^\n]*\})/);
  assert.ok(m != null, text);
  const stats = JSON.parse(m[1]);
  assert.ok(stats.edges_visited >= value.seen, text);
  assert.ok(stats.elapsed_ms >= 300, text);
  assert.equal(typeof stats.nodes_visited, 'number');
});

test('a stopped run reports which limit as structuredContent.error', async () => {
  const timeout = await evalOn({
    code: `${dict} const n = snapshot.getNodeById(dict); result = {seen: 0}; for (;;) { for (const e of n.references) result.seen++; }`,
    timeout_ms: 300,
  });
  assert.equal(timeout.error.kind, 'timeout', timeout.text);
  assert.equal(timeout.error.limit, 300);
  assert.equal(timeout.error.partial, true);
  assert.ok(timeout.error.edges_visited > 0);
  assert.ok(timeout.error.elapsed_ms >= 200);
  const nothing = await evalOn({
    code: 'for (;;) {} result = 1;',
    timeout_ms: 300,
  });
  assert.equal(nothing.isError, true);
  assert.deepEqual(
    [nothing.error.kind, nothing.error.limit, nothing.error.partial],
    ['timeout', 300, false],
  );
  const walk =
    'result = {n: 0}; snapshot.nodes.forEach(() => { result.n++; });';
  const nodes = await evalOn({code: walk, max_nodes: 1000});
  assert.deepEqual(
    [
      nodes.error.kind,
      nodes.error.limit,
      nodes.error.partial,
      nodes.error.nodes_visited,
    ],
    ['max_nodes', 1000, true, 1001],
    nodes.text,
  );
  assert.equal(nodes.value.n, 1000);
  const noValue = await evalOn({
    code: 'let n = 0; snapshot.nodes.forEach(() => { n++; }); result = n;',
    max_nodes: 1000,
  });
  assert.equal(noValue.isError, true, noValue.text);
  assert.deepEqual(
    [noValue.error.kind, noValue.error.partial],
    ['max_nodes', false],
  );
  const clean = await evalOn({code: 'result = 1;'});
  assert.equal(clean.error, undefined, clean.text);
});

test('a walk past the server heap limit stops with kind "memory"', async () => {
  assert.equal(EVAL_HEAP_FRACTION, 0.9);
  setEvalHeapFractionForTest(1e-6);
  try {
    const partial = await evalOn({
      code: 'result = {n: 0}; snapshot.nodes.forEach(() => { result.n++; });',
    });
    assert.equal(partial.isError, false, partial.text);
    assert.equal(partial.error.kind, 'memory', partial.text);
    assert.equal(partial.error.partial, true);
    assert.ok(partial.error.heap_used_bytes > 0);
    assert.equal(
      partial.error.limit,
      Math.round(1e-6 * partial.error.heap_limit_bytes),
    );
    assert.ok(partial.value.n > 0 && partial.value.n <= 65536, partial.text);
    assert.match(
      partial.text,
      /MEMORY LIMIT — the walk was stopped: the server heap reached/,
    );
    const none = await evalOn({
      code: 'let n = 0; snapshot.nodes.forEach(() => { n++; }); result = n;',
    });
    assert.equal(none.isError, true, none.text);
    assert.deepEqual([none.error.kind, none.error.partial], ['memory', false]);
    assert.match(none.text, /and the code assigned no `result`/);
  } finally {
    setEvalHeapFractionForTest(EVAL_HEAP_FRACTION);
  }
  const after = await evalOn({
    code: 'result = {n: 0}; snapshot.nodes.forEach(() => { result.n++; });',
  });
  assert.equal(after.error, undefined, after.text);
});

test('a timeout before `result =` returns the top-level variables', async () => {
  const {value, text} = await evalOn({
    code: `${dict} const counts = {}; let edges = 0; const n = snapshot.getNodeById(dict); for (;;) { for (const e of n.references) { edges++; counts[e.type] = (counts[e.type] ?? 0) + 1; } } result = counts;`,
    timeout_ms: 400,
  });
  assert.equal(value != null && typeof value === 'object', true, text);
  assert.ok(value.edges > 0, text);
  assert.ok(Object.keys(value.counts).length > 0, text);
  assert.equal(value.dict != null, true, text);
  assert.match(text, /top-level variables `holder`, `dict`, `counts`, `edges`/);
  assert.match(text, /partial: \{"edges_visited":\d+/);
});

test('a timeout with nothing to keep says how to keep the next one', async () => {
  const {text, isError} = await evalOn({
    code: 'for (;;) {} result = 1;',
    timeout_ms: 300,
  });
  assert.equal(isError, true);
  assert.match(text, /timed out after 300ms with nothing assigned to `result`/);
  assert.match(text, /BEFORE the loop/);
  assert.match(text, /partial: \{"edges_visited":0,"nodes_visited":0,/);
});

test('a probe that timed out is a failed reading, not its partial value', async () => {
  const out = await probeRung(
    file,
    [
      {name: 'spin', code: 'result = 0; for (;;) result++;'},
      {
        name: 'count',
        code: "result = helpers.byClass('TimeoutPartialRegistry').length;",
      },
    ],
    300,
    10_000_000,
  );
  assert.equal(out.get('spin').value, null);
  assert.match(out.get('spin').error, /timed out after 300ms/);
  assert.deepEqual(out.get('count'), {value: 1, error: null});
});

test('eval_across saves no population on a rung whose eval timed out', async () => {
  let shape;
  let handler;
  registerEvalAcross({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const res = await handler(
    z.object(shape).parse({
      paths: [file],
      code: "result = helpers.byClass('TimeoutPartialRegistry'); for (;;) {}",
      timeout_ms: 300,
      save_as: 'partial_pop',
    }),
    {},
  );
  // The guardrail disarms the budget a tool arms; this calls the bare handler.
  endAnalysisBudget();
  const text = res.content.map(c => c.text).join('\n');
  assert.equal(getPopulation('partial_pop'), null, text);
  assert.match(text, /Not saved as "partial_pop"/, text);
  assert.match(text, /WALL-CLOCK TIMEOUT/, text);
});

test('eval_across compare: "growth" fits no rung whose eval timed out', async () => {
  const second = path.join(dir, 'partial_c20.heapsnapshot');
  fs.copyFileSync(file, second);
  let shape;
  let handler;
  registerEvalAcross({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const res = await handler(
    z.object(shape).parse({
      paths: [file, second],
      code: 'result = {spins: 0}; for (;;) result.spins++;',
      timeout_ms: 300,
      compare: 'growth',
    }),
    {},
  );
  endAnalysisBudget();
  const text = res.content.map(c => c.text).join('\n');
  assert.match(text, /result; 0 had one/, text);
  assert.match(text, /`partial_c20\.heapsnapshot`: stopped at its/, text);
});

test('lint measures a per-edge stableKey loop on the loaded snapshot', async () => {
  const {value: id} = await evalOn({code: `${dict} result = dict.id;`});
  assert.equal(typeof id, 'number');
  const code = `const out = {}; for (const e of snapshot.getNodeById(${id}).references) { out[helpers.stableKey(e.toNode)] = 1; } result = out;`;
  const {text} = await evalOn({code, mode: 'lint'});
  assert.match(
    text,
    new RegExp(
      `Cost: \`helpers\\.stableKey\` per edge × [\\d,]+ edges of @${id} ≈ [\\d.]+ (ms|s|min) .*ms per call, median of \\d+ measured\\)`,
    ),
    text,
  );
  const dry = await evalOn({code, dry_run: true});
  assert.match(dry.text, /Cost: `helpers\.stableKey` per edge/, dry.text);
});

test('the textual check: forms that loop per edge, and ones that do not', () => {
  assert.deepEqual(
    pathWalksPerEdge(
      'n.references.forEach(e => { keys.push(helpers.stableKey(e.toNode)); });',
    ),
    [{helper: 'stableKey', over: 'references'}],
  );
  assert.deepEqual(
    pathWalksPerEdge(
      'for (const e of node.referrers) total += helpers.stableKey(e.fromNode).length;',
    ),
    [{helper: 'stableKey', over: 'referrers'}],
  );
  assert.deepEqual(
    pathWalksPerEdge(
      'const k = helpers.stableKey(id); for (const e of n.references) c++;',
    ),
    [],
  );
  assert.deepEqual(
    pathWalksPerEdge(
      'for (const n of nodes) out[helpers.stableKey(n)] = n.references.length;',
    ),
    [],
  );
  const [hint] = edgeLoopCostHints(
    'for (const e of n.references) helpers.stableKey(e.toNode);',
    null,
    60000,
  );
  assert.match(hint, /^Cost: `helpers\.stableKey` per edge of `\.references`/);
  assert.match(hint, /`mode: "lint"` measures/);
  assert.deepEqual(
    edgeLoopCostHints('result = helpers.stableKey(5);', null, 60000),
    [],
  );
  const measured = edgeLoopCostHints(
    'for (const e of snapshot.getNodeById(1805005).references) helpers.stableKey(e.toNode);',
    (call, id) => ({nodeId: id, edges: 23104, perCallMs: 3.7, sampled: 12}),
    60000,
  );
  assert.match(
    measured[0],
    /^Cost: `helpers\.stableKey` per edge × 23,104 edges of @1805005 ≈ 85 s, past the 60 s timeout \(3\.70 ms per call, median of 12 measured\)\. stableKey walks/,
  );
});

test('a full-heap walk by for-of is a full walk, and stableKey in it is priced', async () => {
  const code =
    'let k = 0; for (const n of snapshot.nodes) { helpers.stableKey(n.id); k++; } result = k;';
  assert.deepEqual(pathWalksPerEdge(code), [
    {helper: 'stableKey', over: 'nodes'},
  ]);
  assert.deepEqual(
    pathWalksPerEdge(
      'snapshot.nodes.forEach(n => { if (n.name === "X") helpers.stableKey(n); });',
    ),
    [{helper: 'stableKey', over: 'nodes'}],
  );
  const {text} = await evalOn({code, mode: 'lint'});
  assert.match(text, /- \*\*Full-heap walk:\*\* yes/, text);
  assert.match(
    text,
    /Cost: `helpers\.stableKey` per node of a full-heap walk \(`snapshot\.nodes`\) × [\d,]+ nodes ≈ [\d.]+ (ms|s|min).*ms per call, median of \d+ measured\)/,
    text,
  );
});

test('helpers.nodes() and helpers.forEachNode are full-heap walks in the lint and the cost hint', async () => {
  for (const code of [
    'let k = 0; for (const n of helpers.nodes()) { helpers.stableKey(n.id); k++; } result = k;',
    'let k = 0; helpers.forEachNode(n => { helpers.stableKey(n.id); k++; }); result = k;',
    'let k = 0; helpers.nodes().forEach(n => { helpers.stableKey(n.id); k++; }); result = k;',
  ]) {
    assert.equal(FULL_HEAP_WALK.test(code), true, code);
    assert.deepEqual(
      pathWalksPerEdge(code),
      [{helper: 'stableKey', over: 'nodes'}],
      code,
    );
    const {text} = await evalOn({code, mode: 'lint'});
    assert.match(text, /- \*\*Full-heap walk:\*\* yes/, text);
    assert.match(
      text,
      /Cost: `helpers\.stableKey` per node of a full-heap walk/,
      text,
    );
    const dry = await evalOn({code, dry_run: true});
    assert.match(dry.text, /The code contains a full-heap walk/, dry.text);
  }
  assert.equal(
    FULL_HEAP_WALK.test('result = helpers.nodesByClass("X").length;'),
    false,
  );
});

test('a local `nodes` subset is not priced as a full-heap walk', () => {
  assert.deepEqual(
    pathWalksPerEdge(
      'const nodes = helpers.byClass("X"); nodes.forEach(n => helpers.stableKey(n));',
    ),
    [],
  );
  assert.deepEqual(
    pathWalksPerEdge('snapshot . nodes.forEach(n => helpers.stableKey(n));'),
    [{helper: 'stableKey', over: 'nodes'}],
  );
});

test('on a light load the cost hint says stableKey returns at once, not to load the snapshot', () => {
  const light = (call, id) => ({
    nodeId: id,
    edges: call.over === 'nodes' ? 5000 : 200,
    perCallMs: null,
    sampled: 0,
    light: true,
  });
  const [full] = edgeLoopCostHints(
    'snapshot.nodes.forEach(n => helpers.stableKey(n));',
    light,
    60000,
  );
  assert.match(
    full,
    /^Cost: `helpers\.stableKey` per node of a full-heap walk \(`snapshot\.nodes`\) × 5,000 nodes\. This snapshot is a light load: it has no retainer paths, so each call returns at once/,
  );
  assert.doesNotMatch(full, /With the snapshot loaded/);
  const [edge] = edgeLoopCostHints(
    'for (const e of snapshot.getNodeById(1805005).references) helpers.stableKey(e.toNode);',
    light,
    60000,
  );
  assert.match(
    edge,
    /^Cost: `helpers\.stableKey` per edge × 200 edges of @1805005\. This snapshot is a light load/,
  );
  assert.doesNotMatch(edge, /one path walk per edge\./);
});
