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
 * memlab_observer_census on hand-built Blink graphs shaped like a real
 * browser snapshot: an Animation reaches its target through its
 * KeyframeEffect, a MutationObserver through the registration on the
 * observed node's rare data, and a callback through its V8 callback record.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'tools', 'observer-census.js');
if (!fs.existsSync(built)) {
  console.error(
    'check-observer-census: dist/tools/observer-census.js is missing; build first.',
  );
  process.exit(1);
}
const {collectBindings, groupBindings, observerKindOf, registerObserverCensus} =
  await import(pathToFileURL(built).href);

let nextId = 1000;
const all = [];
function node(name, type = 'native', extra = {}) {
  const n = {
    id: nextId++,
    name,
    type,
    self_size: 16,
    retainedSize: 100,
    references: [],
    referrers: [],
    ...extra,
  };
  all.push(n);
  return n;
}
function link(from, name, to, type = 'element') {
  const e = {type, name_or_index: name, fromNode: from, toNode: to};
  from.references.push(e);
  to.referrers.push(e);
  return to;
}
function snapshotOf(nodes) {
  return {nodes: {forEach: fn => nodes.forEach(fn)}};
}
/** A Blink binding: its JS wrapper and C++ object are one node. */
function binding(name) {
  const n = node(name);
  link(n, '__proto__', node(`${name} (prototype)`, 'object'), 'property');
  link(n, 9, n);
  return n;
}
function callback(observer, kind, fnName) {
  const delegate = link(observer, 3, node(`${kind}::Delegate`));
  const v8 = link(delegate, 1, node(`V8${kind}Callback`));
  const fn = node(fnName, 'closure', {location: {line: 41, column: 4}});
  link(
    fn,
    'shared',
    node(`system / SharedFunctionInfo / ${fnName}`, 'code'),
    'internal',
  );
  link(v8, 1, fn);
}
function observedBy(observer, element) {
  const rare = link(element, 1, node('NodeRareData'));
  const registry = link(rare, 1, node('InternalNode'));
  const reg = link(registry, 1, node('MutationObserverRegistration'));
  link(reg, 1, observer);
}

test('an Animation reaches its detached target through its KeyframeEffect; a Set entry holds it', () => {
  all.length = 0;
  const anim = binding('Animation');
  const effect = link(anim, 5, node('KeyframeEffect'));
  link(effect, 3, anim);
  const button = node('Detached <button class="jump">');
  link(effect, 1, button);
  link(anim, 6, node('HTMLDocument'));
  const set = node('Set', 'object');
  const table = link(set, 'table', node('', 'array'), 'internal');
  link(table, 5, anim, 'internal');
  link(node('Object', 'object'), 'animationsByNode', set, 'property');

  const [b] = collectBindings(snapshotOf(all));
  assert.equal(b.kind, 'animation');
  assert.equal(b.detached, 1);
  assert.equal(b.attached, 0);
  assert.equal(b.exampleTarget, button.id);
  assert.equal(b.holder, `Set @${set.id} (entry)`);
  assert.equal(b.callback, null);
});

test('a MutationObserver: callback via the V8 callback, target via the registration on the observed node', () => {
  all.length = 0;
  const mo = binding('MutationObserver');
  callback(mo, 'MutationObserver', 'onMutate');
  const div = node('<div class="list">');
  observedBy(mo, div);
  link(node('Panel', 'object'), 'observer', mo, 'property');
  const idle = binding('ResizeObserver');
  link(node('InternalNode'), 1, idle);
  // A plain JS object of the same name is not a Blink binding.
  node('MutationObserver', 'object');

  const bs = collectBindings(snapshotOf(all));
  assert.equal(bs.length, 2);
  const m = bs.find(b => b.kind === 'mutation');
  assert.equal(m.attached, 1);
  assert.equal(m.detached, 0);
  assert.equal(m.exampleTarget, div.id);
  assert.equal(m.callback, 'onMutate:42:5');
  assert.equal(m.holder, 'Panel.observer');
  const r = bs.find(b => b.kind === 'resize');
  assert.equal(r.attached + r.detached, 0);
  assert.equal(r.holder, 'browser only (InternalNode)');
  assert.deepEqual(
    collectBindings(snapshotOf(all), ['resize']).map(b => b.kind),
    ['resize'],
  );
});

test('a JS wrapper of the same name does not hide its native; two native halves count once', () => {
  all.length = 0;
  const wrapped = node('MutationObserver');
  link(node('MutationObserver', 'object'), 'native', wrapped, 'internal');
  const a = node('ResizeObserver');
  const b = node('ResizeObserver');
  link(a, 1, b);
  link(b, 1, a);
  const ids = collectBindings(snapshotOf(all)).map(x => x.id);
  assert.deepEqual(ids, [wrapped.id, a.id]);
});

test('the hidden native half is searched for targets, and the holder is found past the JS wrapper', () => {
  all.length = 0;
  const a = node('MutationObserver');
  const b = node('MutationObserver');
  link(a, 1, b);
  link(b, 1, a);
  const section = node('Detached <section>');
  observedBy(b, section);
  link(node('Panel', 'object'), 'observer', a, 'property');
  const [m] = collectBindings(snapshotOf(all));
  assert.equal(m.id, a.id);
  assert.equal(m.detached, 1);
  assert.equal(m.exampleTarget, section.id);
  assert.equal(m.holder, 'Panel.observer');

  all.length = 0;
  const native = node('ResizeObserver');
  const wrapper = node('ResizeObserver', 'object');
  link(wrapper, 'native', native, 'internal');
  link(native, 1, wrapper);
  link(node('Panel', 'object'), 'observer', wrapper, 'property');
  const [r] = collectBindings(snapshotOf(all));
  assert.equal(r.id, native.id);
  assert.equal(r.holder, 'Panel.observer');

  all.length = 0;
  const native2 = node('ResizeObserver');
  const wrapper2 = node('ResizeObserver', 'object');
  link(wrapper2, 'native', native2, 'internal');
  link(native2, 1, wrapper2);
  const panel = node('Panel', 'object');
  link(wrapper2, 'owner', panel, 'property');
  link(panel, 'observer', wrapper2, 'property');
  const [back] = collectBindings(snapshotOf(all));
  assert.equal(back.holder, 'Panel.observer');
});

test('bindings group by kind, target state, callback and holder, detached first', () => {
  all.length = 0;
  const holder = node('Hook', 'object');
  for (let i = 0; i < 3; i++) {
    const mo = binding('MutationObserver');
    callback(mo, 'MutationObserver', 'useObserver');
    link(holder, `o${i}`, mo, 'property');
  }
  // Same holder label for all three: one property name.
  for (const e of holder.references) e.name_or_index = 'observer';
  const leaked = binding('MutationObserver');
  callback(leaked, 'MutationObserver', 'useObserver');
  observedBy(leaked, node('Detached <section>'));
  link(holder, 'observer', leaked, 'property');

  const rows = groupBindings(collectBindings(snapshotOf(all)));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].state, 'detached');
  assert.equal(rows[0].count, 1);
  assert.equal(rows[1].state, 'none');
  assert.equal(rows[1].count, 3);
  assert.equal(rows[1].callback, 'useObserver:42:5');
});

test("observers in one JS array are labelled by the array's holder and group as one row", () => {
  all.length = 0;
  const arr = node('Array', 'object');
  link(node('Hook', 'object'), 'observers', arr, 'property');
  const store = link(
    arr,
    'elements',
    node('(object elements)', 'array'),
    'internal',
  );
  for (let i = 0; i < 3; i++) {
    const mo = binding('MutationObserver');
    callback(mo, 'MutationObserver', 'useObserver');
    link(store, i, mo);
  }
  const bs = collectBindings(snapshotOf(all));
  assert.deepEqual(
    bs.map(b => b.holder),
    ['Hook.observers[]', 'Hook.observers[]', 'Hook.observers[]'],
  );
  const rows = groupBindings(bs);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 3);

  all.length = 0;
  const kept = node('Array', 'object');
  link(node('system / Context', 'hidden'), 'pending', kept, 'context');
  const els = link(
    kept,
    'elements',
    node('(object elements)', 'array'),
    'internal',
  );
  link(els, 0, binding('ResizeObserver'));
  const [r] = collectBindings(snapshotOf(all));
  assert.equal(r.holder, 'closure var pending[]');
});

test('a `blink::` native and its unprefixed JS wrapper are one binding', () => {
  all.length = 0;
  const native = node('blink::ResizeObserver');
  const wrapper = node('ResizeObserver', 'object');
  link(wrapper, 'native', native, 'internal');
  link(native, 1, wrapper);
  link(node('Panel', 'object'), 'observer', wrapper, 'property');
  const [r] = collectBindings(snapshotOf(all));
  assert.equal(r.id, native.id);
  assert.equal(r.holder, 'Panel.observer');
});

test("an observer's own callback scope is not its holder; another closure's is", () => {
  all.length = 0;
  const mo = binding('MutationObserver');
  callback(mo, 'MutationObserver', 'onMutate');
  const fn = all.find(n => n.type === 'closure' && n.name === 'onMutate');
  const scope = link(
    fn,
    'context',
    node('system / Context', 'hidden'),
    'internal',
  );
  link(scope, 'mo', mo, 'context');
  observedBy(mo, node('Detached <section>'));
  const [self] = collectBindings(snapshotOf(all));
  assert.equal(self.holder, 'browser only (MutationObserverRegistration)');

  link(node('render', 'closure'), 'context', scope, 'internal');
  const [shared] = collectBindings(snapshotOf(all));
  assert.equal(shared.holder, 'closure var mo');
});

test('an own callback scope is a holder when something outside the binding keeps the callback', () => {
  all.length = 0;
  const mo = binding('MutationObserver');
  callback(mo, 'MutationObserver', 'cb');
  const fn = all.find(n => n.type === 'closure' && n.name === 'cb');
  const scope = link(
    fn,
    'context',
    node('system / Context', 'hidden'),
    'internal',
  );
  link(scope, 'mo', mo, 'context');
  link(scope, 'cb', fn, 'context');
  const proto = link(fn, 'prototype', node('Object', 'object'), 'property');
  link(proto, 'constructor', fn, 'property');
  observedBy(mo, node('Detached <section>'));
  const [self] = collectBindings(snapshotOf(all));
  assert.equal(self.holder, 'browser only (MutationObserverRegistration)');

  link(node('Window', 'object'), 'handler', fn, 'property');
  const [kept] = collectBindings(snapshotOf(all));
  assert.equal(kept.holder, 'closure var mo');
});

test('kind detection is by native Blink name', () => {
  const k = (name, type = 'native') => observerKindOf({name, type});
  assert.equal(k('CSSAnimation'), 'animation');
  assert.equal(k('blink::IntersectionObserver'), 'intersection');
  assert.equal(k('ResizeObserver'), 'resize');
  assert.equal(k('MutationObserverRegistration'), null);
  assert.equal(k('PerformanceObserver'), null);
  assert.equal(k('MutationObserver', 'object'), null);
});

test('the tool registers with run_dir, paths, kinds and limit', () => {
  let shape = null;
  registerObserverCensus({
    tool: (name, _d, s) => {
      if (name === 'memlab_observer_census') shape = s;
    },
  });
  assert.deepEqual(Object.keys(shape).sort(), [
    'kinds',
    'limit',
    'paths',
    'run_dir',
  ]);
});
