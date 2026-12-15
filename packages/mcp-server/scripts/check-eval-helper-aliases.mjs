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
 * `helpers.help()` lists the aliases; `helpers.node` reads one node by id,
 * and describe_env says what a `mapEntryNodes` row holds. A saved value (`save_as`,
 * `helpers.save`) keeps node briefs, never the nodes, which reach the whole
 * snapshot. `h` is the same object as `helpers`, with the short aliases
 * (`retained`, `closureVars`, `str`), `moduleName` and `strongPath` (the root
 * path with no weak edge, null for a node only weak edges reach).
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
const {getSavedResult} = await load('heap-state.js');
const {getPopulation} = await load('result-handles.js');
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
globalThis.__aliasClosure = (() => {
  const capturedAliasVar = {x: 1};
  return function aliasClosureFixture() {
    return capturedAliasVar;
  };
})();
const file = v8.writeHeapSnapshot(path.join(dir, 'alias.heapsnapshot'));
delete globalThis.__aliasFixture;
delete globalThis.__aliasClosure;

/**
 * A hand-written snapshot: `HolderFixture` holds `StrongTargetFixture` by a
 * weak edge and, two hops longer, through `.a.b.t`; `WeakOnlyFixture` is
 * reached by a weak edge only.
 */
function writeWeakSnapshot(out) {
  const strings = [''];
  const str = s => {
    const i = strings.indexOf(s);
    return i >= 0 ? i : strings.push(s) - 1;
  };
  const PROPERTY = 2;
  const WEAK = 6;
  // [type, name, edges: [edgeType, name, toIndex]]
  const nodes = [
    [
      9,
      '',
      [
        [PROPERTY, 'p0', 1],
        [PROPERTY, 'p1', 2],
      ],
    ],
    [8, 'Window / https://app.example.test/', [[PROPERTY, 'global', 2]]],
    [
      3,
      'Window [JSGlobalObject] / https://app.example.test/',
      [[PROPERTY, 'holder', 3]],
    ],
    [
      3,
      'HolderFixture',
      [
        [WEAK, 'w', 4],
        [PROPERTY, 'a', 5],
        [WEAK, 'only', 7],
      ],
    ],
    [3, 'StrongTargetFixture', []],
    [3, 'AFixture', [[PROPERTY, 'b', 6]]],
    [3, 'BFixture', [[PROPERTY, 't', 4]]],
    [3, 'WeakOnlyFixture', []],
  ];
  const flatNodes = [];
  const flatEdges = [];
  nodes.forEach(([type, name, edges], i) => {
    flatNodes.push(type, str(name), i * 2 + 1, 16, edges.length, 0, 0);
    for (const [t, n, to] of edges) flatEdges.push(t, str(n), to * 7);
  });
  const meta = {
    node_fields: [
      'type',
      'name',
      'id',
      'self_size',
      'edge_count',
      'trace_node_id',
      'detachedness',
    ],
    node_types: [
      [
        'hidden',
        'array',
        'string',
        'object',
        'code',
        'closure',
        'regexp',
        'number',
        'native',
        'synthetic',
        'concatenated string',
        'sliced string',
        'symbol',
        'bigint',
        'object shape',
      ],
      'string',
      'number',
      'number',
      'number',
      'number',
      'number',
    ],
    edge_fields: ['type', 'name_or_index', 'to_node'],
    edge_types: [
      [
        'context',
        'element',
        'property',
        'internal',
        'hidden',
        'shortcut',
        'weak',
      ],
      'string_or_number',
      'node',
    ],
    trace_function_info_fields: [],
    trace_node_fields: [],
    sample_fields: [],
    location_fields: [],
  };
  fs.writeFileSync(
    out,
    JSON.stringify({
      snapshot: {
        meta,
        node_count: nodes.length,
        edge_count: flatEdges.length / 3,
        trace_function_count: 0,
      },
      nodes: flatNodes,
      edges: flatEdges,
      trace_function_infos: [],
      trace_tree: [],
      samples: [],
      locations: [],
      strings,
    }),
  );
  return out;
}
const weakFile = writeWeakSnapshot(path.join(dir, 'weak.heapsnapshot'));

async function evalOn(args, on = file) {
  let value;
  const r = await withSnapshotAt(on, () =>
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

test('helpers.node reads one node by id, "@id" or anything with an id', async () => {
  const {value, text, isError} = await evalOn({
    code: `${map} const row = helpers.mapEntryNodes(m)[0]; const a = helpers.node(m.id ?? m); const b = helpers.node('@' + a.id); const c = helpers.node(helpers.nodeBrief(a)); const k = helpers.node(row.valueNode); result = {same: a.id === b.id && b.id === c.id, refs: a.references.length > 0, key: k.id === row.valueNode.id, none: helpers.node(null), noKey: row.key === undefined && row[0] === undefined};`,
  });
  assert.equal(isError, false, text);
  assert.deepEqual(
    value,
    {same: true, refs: true, key: true, none: null, noKey: true},
    text,
  );
  const lint = await evalOn({code: 'result = helpers.node(1);', mode: 'lint'});
  assert.match(lint.text, /All exist/, lint.text);
});

test('describe_env says what a mapEntryNodes row holds, and documents helpers.node', async () => {
  const {text} = await evalOn({mode: 'describe_env', section: 'collection'});
  assert.match(
    text,
    /A row has exactly those two fields: `row\.key`, `row\.value` and `row\[0\]` are undefined/,
    text,
  );
  const all = await evalOn({mode: 'describe_env'});
  assert.match(all.text, /`helpers\.node\(idOrNode\) -> node \| null`/);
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
    /^Aliases: entryNodes → mapEntryNodes, groupCount → histogram, retained → retainedSize, closureVars → ctxVars, str → stringValue\.$/m,
  );
  assert.doesNotMatch(all, /^entryNodes/m);
  assert.match(
    helperHelp('entryNodes'),
    /^helpers\.entryNodes is an alias of helpers\.mapEntryNodes: helpers\.mapEntryNodes\(/,
  );
});

test('a saved node list keeps node briefs, not the nodes', async () => {
  const {value: ids, text} = await evalOn({
    code:
      "const ns = helpers.byIds(helpers.byClass('AliasRegistryFixture')); " +
      "helpers.save('alias_nodes_inline', new Map([['all', ns], ['first', ns[0]]])); " +
      'result = ns;',
    save_as: 'alias_nodes',
  });
  assert.equal(ids.length, 1, text);
  const saved = getSavedResult('alias_nodes').value;
  assert.deepEqual(Object.keys(saved[0]).sort(), [
    'id',
    'name',
    'self_size',
    'type',
  ]);
  assert.equal(saved[0].id, ids[0].id);
  const inline = getSavedResult('alias_nodes_inline').value;
  assert.ok(inline instanceof Map);
  assert.deepEqual(Object.keys(inline.get('first')).sort(), [
    'id',
    'name',
    'self_size',
    'type',
  ]);
  assert.equal(inline.get('all')[0], inline.get('first'));
  assert.deepEqual(getPopulation('alias_nodes').rungs[0].ids, [ids[0].id]);
  const back = await evalOn({
    code: "result = helpers.byIds('alias_nodes').map(n => n.id);",
  });
  assert.deepEqual(back.value, [ids[0].id], back.text);
});

test('a saved value without nodes is kept as it was', async () => {
  await evalOn({
    code: "result = new Set([1, 2]); helpers.save('alias_plain', result);",
    save_as: 'alias_plain_too',
  });
  const plain = getSavedResult('alias_plain').value;
  assert.equal(Object.prototype.toString.call(plain), '[object Set]');
  assert.deepEqual([...plain], [1, 2]);
});

test('a getter that throws hides no node from a saved value, and fails no save', async () => {
  const {text} = await evalOn({
    code:
      "const ns = helpers.byIds(helpers.byClass('AliasRegistryFixture')); " +
      "helpers.save('alias_getter', {get bad() { throw new Error('x'); }, n: ns[0]}); " +
      "helpers.save('alias_getter_too', {a: {ns}, b: {get boom() { throw new Error('y'); }}}); " +
      'result = 1;',
  });
  assert.deepEqual(
    Object.keys(getSavedResult('alias_getter').value.n).sort(),
    ['id', 'name', 'self_size', 'type'],
    text,
  );
  const saved = getSavedResult('alias_getter_too').value;
  assert.deepEqual(Object.keys(saved.a.ns[0]).sort(), [
    'id',
    'name',
    'self_size',
    'type',
  ]);
});

test('nodes put into a saved or loaded container later in the eval are kept as briefs', async () => {
  const brief = ['id', 'name', 'self_size', 'type'];
  const first = await evalOn({
    code:
      "const out = helpers.save('alias_late', []); " +
      "helpers.save('alias_late_map', new Map()); " +
      "out.push(...helpers.byIds(helpers.byClass('AliasRegistryFixture'))); " +
      'result = out.length;',
  });
  assert.equal(first.value, 1, first.text);
  assert.deepEqual(
    Object.keys(getSavedResult('alias_late').value[0]).sort(),
    brief,
  );
  const second = await evalOn({
    code:
      "helpers.load('alias_late_map').set('n', helpers.byIds(helpers.byClass('AliasRegistryFixture'))[0]); " +
      'result = 1;',
  });
  assert.equal(second.value, 1, second.text);
  assert.deepEqual(
    Object.keys(getSavedResult('alias_late_map').value.get('n')).sort(),
    brief,
  );
});

test('a saved object keeps every own field as a field: __proto__, shadowed getters, symbols, hidden keys', async () => {
  const brief = ['id', 'name', 'self_size', 'type'];
  const {text} = await evalOn({
    code:
      "const n = helpers.byIds(helpers.byClass('AliasRegistryFixture'))[0]; " +
      'const parsed = JSON.parse(\'{"__proto__": {"polluted": 1}}\'); parsed.n = n; ' +
      "helpers.save('alias_proto_key', parsed); " +
      'class Shadowed { get label() { return 0; } } ' +
      'const shadow = Object.create(Shadowed.prototype); ' +
      "Object.defineProperty(shadow, 'label', {value: 5, enumerable: true}); shadow.n = n; " +
      "helpers.save('alias_shadowed', shadow); " +
      "const hidden = {}; Object.defineProperty(hidden, 'n', {value: n}); " +
      "const err = new Error('e'); err.n = n; " +
      "helpers.save('alias_unlisted', {[Symbol.for('alias_n')]: n, hidden, err}); " +
      'result = 1;',
  });
  const parsed = getSavedResult('alias_proto_key').value;
  assert.ok(Object.hasOwn(parsed, '__proto__'), text);
  assert.equal(parsed.polluted, undefined);
  assert.deepEqual(Object.keys(parsed.n).sort(), brief);
  const shadow = getSavedResult('alias_shadowed').value;
  assert.equal(Object.getOwnPropertyDescriptor(shadow, 'label')?.value, 5);
  assert.deepEqual(Object.keys(shadow.n).sort(), brief);
  const unlisted = getSavedResult('alias_unlisted').value;
  assert.deepEqual(Object.keys(unlisted[Symbol.for('alias_n')]).sort(), brief);
  assert.deepEqual(Object.keys(unlisted.hidden.n).sort(), brief);
  assert.ok(!Object.keys(unlisted.hidden).includes('n'));
  assert.deepEqual(Object.keys(unlisted.err.n).sort(), brief);
});

test('h is helpers, and the lint reads h.<name> like helpers.<name>', async () => {
  const {value, text} = await evalOn({
    code: "result = {same: h === helpers, n: h.byClass('AliasRegistryFixture').length};",
  });
  assert.deepEqual(value, {same: true, n: 1}, text);
  const ok = await evalOn({
    code: 'result = h.retained(1) + h.str(1).length;',
    mode: 'lint',
  });
  assert.match(ok.text, /All exist/, ok.text);
  const bad = await evalOn({code: 'result = h.retainedd(1);'});
  assert.equal(bad.isError, true, bad.text);
  assert.match(
    bad.text,
    /`helpers\.retainedd` does not exist\. Did you mean retained/,
    bad.text,
  );
  const shadowed = await evalOn({code: 'const h = 2; result = h + 1;'});
  assert.equal(shadowed.value, 3, shadowed.text);
});

test('a local h of its own is not read as the helpers shorthand', async () => {
  for (const code of [
    'result = [{id: 4}, {id: 5}].map(h => h.id);',
    'result = [{id: 4}].map((h, i) => h.id + i);',
    'const h = {id: 7}; result = h.id;',
    'function pick(h) { return h.id; } result = pick({id: 9});',
  ]) {
    const r = await evalOn({code});
    assert.equal(r.isError, false, `${code}\n${r.text}`);
    assert.doesNotMatch(r.text, /does not exist/, code);
  }
  // `helpers.` is still checked when `h` is a local.
  const bad = await evalOn({
    code: 'result = [1].map(h => h.id); helpers.retainedd(1);',
  });
  assert.equal(bad.isError, true, bad.text);
  assert.match(bad.text, /`helpers\.retainedd` does not exist/);
});

test('retained, closureVars and str answer as their targets', async () => {
  const {value, text} = await evalOn({
    code:
      "const id = h.byClass('AliasRegistryFixture')[0]; " +
      "const fn = h.byClass('aliasClosureFixture', {type: 'closure'})[0]; " +
      "const k = h.mapEntryNodes(h.edgeTarget(id, 'byId'))[0].keyNode; " +
      'result = {retained: h.retained(id) === helpers.retainedSize(id) && h.retained(id) > 0, ' +
      'vars: Object.keys(h.closureVars(fn)), same: JSON.stringify(h.closureVars(fn)) === JSON.stringify(helpers.ctxVars(fn)), ' +
      'str: h.str(k), module: h.moduleName(id) === (helpers.sourceOf(id)?.module ?? null)};',
  });
  assert.deepEqual(
    value,
    {
      retained: true,
      vars: ['capturedAliasVar'],
      same: true,
      str: 'k0',
      module: true,
    },
    text,
  );
  assert.match(
    helperHelp('closureVars'),
    /^helpers\.closureVars is an alias of helpers\.ctxVars/,
  );
});

test('strongPath is a root path of strong edges, and null when only weak edges reach the node', async () => {
  const {value, text} = await evalOn(
    {
      code:
        "result = {held: h.strongPath(h.byClass('StrongTargetFixture')[0]), " +
        "weak: h.strongPath(h.byClass('WeakOnlyFixture')[0])};",
    },
    weakFile,
  );
  assert.equal(value.weak, null, text);
  const held = value.held;
  assert.equal(held[0].edge, null, text);
  assert.deepEqual(
    held.slice(-4).map(s => `${s.name} ${s.edge}`),
    [
      'HolderFixture holder [property]',
      'AFixture a [property]',
      'BFixture b [property]',
      'StrongTargetFixture t [property]',
    ],
    text,
  );
  const real = await evalOn({
    code:
      "const id = h.byClass('AliasRegistryFixture')[0]; const p = h.strongPath(id); " +
      "result = {end: p[p.length - 1].id === id, root: p[0].edge === null, weak: p.some(s => /\\[(weak|shortcut)\\]/.test(s.edge ?? ''))};",
  });
  assert.deepEqual(real.value, {end: true, root: true, weak: false}, real.text);
});

test('describe_env documents h, moduleName and strongPath', async () => {
  const {text} = await evalOn({mode: 'describe_env'});
  assert.match(text, /^- `h` — the same object as `helpers`/m);
  assert.match(
    text,
    /`helpers\.strongPath\(nodeOrId, \{maxNodes = 2000000\}\) -> \[\{id, name, type, edge\}\] \| null`/,
  );
  assert.match(text, /`helpers\.moduleName\(nodeOrId\) -> string \| null`/);
  const recipes = await evalOn({mode: 'recipes'});
  assert.match(recipes.text, /### 19\. Collectable or held/);
  const lint = await evalOn({
    code: recipes.text
      .split('### 19.')[1]
      .split('\n')
      .filter(l => l.startsWith('    '))
      .join('\n'),
    mode: 'lint',
  });
  assert.match(lint.text, /All exist/, lint.text);
});
