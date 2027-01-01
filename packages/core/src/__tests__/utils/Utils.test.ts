/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import config from '../../lib/Config';
import {IHeapEdge, IHeapNode, LeakTracePathItem} from '../../lib/Types';
import utils from '../../lib/Utils';

beforeEach(() => {
  config.isTest = true;
});

const strackTraceFrameNodeMock = {
  type: 'hidden',
  name: 'system / StackTraceFrame',
} as IHeapNode;
const oddBallNodeMock = {name: 'system / Oddball'} as IHeapNode;
const detachedFiberNodeMock = {
  type: 'object',
  name: 'Detached FiberNode',
} as IHeapNode;
const fiberNodeMock = {type: 'object', name: 'FiberNode'} as IHeapNode;
const weakMapEdgeMock = {
  type: 'internal',
  name_or_index:
    '4 / part of key Object @474899 -> value Object @474901 pair in WeakMap table @654951',
} as IHeapEdge;
const edgeMock = {
  type: 'property',
  name_or_index: 'intersectionObserver',
} as IHeapEdge;

test('Check getReadableBytes', async () => {
  expect(utils.getReadableBytes(0)).toBe('0 byte');
  expect(utils.getReadableBytes(1)).toBe('1 byte');
  expect(utils.getReadableBytes(2)).toBe('2 bytes');
  expect(utils.getReadableBytes(10)).toBe('10 bytes');
  expect(utils.getReadableBytes(1000)).toBe('1KB');
  expect(utils.getReadableBytes(1010)).toBe('1KB');
  expect(utils.getReadableBytes(1130)).toBe('1.1KB');
  expect(utils.getReadableBytes(1200000)).toBe('1.2MB');
  expect(utils.getReadableBytes(980000000)).toBe('980MB');
  expect(utils.getReadableBytes(2212312313)).toBe('2.2GB');
  expect(utils.getReadableBytes(5432212312313)).toBe('5.4TB');
});

test('Check getNumberAtPercentile', async () => {
  expect(utils.getNumberAtPercentile([], 80)).toBe(0);
  expect(utils.getNumberAtPercentile([10, 20, 30, 40, 50], 100)).toBe(50);
  expect(utils.getNumberAtPercentile([7], 100)).toBe(7);
  expect(utils.getNumberAtPercentile([10, 20, 30, 40, 50], 0)).toBe(10);
  expect(utils.getNumberAtPercentile([10, 20, 30, 40, 50], 80)).toBe(50);
  expect(utils.getNumberAtPercentile([5, 3, 1, 4, 2], 50)).toBe(3.5);
  // out-of-range percentiles are clamped rather than returning undefined/NaN
  expect(utils.getNumberAtPercentile([10, 20, 30, 40, 50], -10)).toBe(10);
  expect(utils.getNumberAtPercentile([10, 20, 30, 40, 50], 120)).toBe(50);
});

test('Check isStackTraceFrame', async () => {
  expect(utils.isStackTraceFrame(strackTraceFrameNodeMock)).toBe(true);
  expect(utils.isStackTraceFrame(oddBallNodeMock)).toBe(false);
  expect(utils.isStackTraceFrame(detachedFiberNodeMock)).toBe(false);
  expect(utils.isStackTraceFrame(fiberNodeMock)).toBe(false);
});

test('Check isDetachedFiberNode', async () => {
  expect(utils.isDetachedFiberNode(detachedFiberNodeMock)).toBe(true);
  expect(utils.isDetachedFiberNode(fiberNodeMock)).toBe(false);
  expect(utils.isDetachedFiberNode(strackTraceFrameNodeMock)).toBe(false);
  expect(utils.isDetachedFiberNode(oddBallNodeMock)).toBe(false);
});

test('Check isFiberNode', async () => {
  expect(utils.isFiberNode(detachedFiberNodeMock)).toBe(true);
  expect(utils.isFiberNode(fiberNodeMock)).toBe(true);
  expect(utils.isFiberNode(strackTraceFrameNodeMock)).toBe(false);
  expect(utils.isFiberNode(oddBallNodeMock)).toBe(false);
});

test('Check isWeakMapEdge', async () => {
  expect(utils.isWeakMapEdge(weakMapEdgeMock)).toBe(true);
  expect(utils.isWeakMapEdge(edgeMock)).toBe(false);
});

test('Check getReadablePercent', async () => {
  expect(utils.getReadablePercent(0)).toBe('0%');
  expect(utils.getReadablePercent(0.5)).toBe('50%');
  expect(utils.getReadablePercent(1)).toBe('100%');
  expect(utils.getReadablePercent(1.5)).toBe('150%');
  expect(utils.getReadablePercent(-0.25)).toBe('-25%');
  // at most two decimals, and trailing zeros are dropped
  expect(utils.getReadablePercent(0.123)).toBe('12.3%');
  expect(utils.getReadablePercent(0.1234)).toBe('12.34%');
  expect(utils.getReadablePercent(0.12344)).toBe('12.34%');
  expect(utils.getReadablePercent(0.00001)).toBe('0%');
  expect(utils.getReadablePercent(NaN)).toBe('NaN%');
});

test('Check getReadableTime', async () => {
  expect(utils.getReadableTime(0)).toBe('0ms');
  expect(utils.getReadableTime(999)).toBe('999ms');
  expect(utils.getReadableTime(1000)).toBe('1s');
  expect(utils.getReadableTime(1500)).toBe('1.5s');
  // one decimal, truncated rather than rounded, so 59.99s stays in seconds
  expect(utils.getReadableTime(59999)).toBe('59.9s');
  expect(utils.getReadableTime(60 * 1000)).toBe('1min');
  expect(utils.getReadableTime(90 * 1000)).toBe('1.5min');
  expect(utils.getReadableTime(60 * 60 * 1000)).toBe('1hr');
  expect(utils.getReadableTime(90 * 60 * 1000)).toBe('1.5hr');
  expect(utils.getReadableTime(24 * 60 * 60 * 1000)).toBe('1 day');
  expect(utils.getReadableTime(25 * 60 * 60 * 1000)).toBe('1 day');
  expect(utils.getReadableTime(36 * 60 * 60 * 1000)).toBe('1.5 days');
  expect(utils.getReadableTime(60 * 60 * 60 * 1000)).toBe('2.5 days');
});

test('Check camelCaseToReadableString', async () => {
  expect(utils.camelCaseToReadableString('fooBarBaz')).toBe('foo bar baz');
  expect(utils.camelCaseToReadableString('FooBar')).toBe('foo bar');
  expect(utils.camelCaseToReadableString('  leadingSpace ')).toBe(
    'leading space',
  );
  expect(utils.camelCaseToReadableString('already lower')).toBe(
    'already lower',
  );
  expect(utils.camelCaseToReadableString('')).toBe('');
  expect(
    utils.camelCaseToReadableString('fooBarBaz', {capitalizeFirstWord: true}),
  ).toBe('Foo bar baz');
  expect(utils.camelCaseToReadableString('', {capitalizeFirstWord: true})).toBe(
    '',
  );
});

test('Check convertCLIArgsToReadableCommand', async () => {
  expect(utils.convertCLIArgsToReadableCommand([])).toBe('');
  expect(utils.convertCLIArgsToReadableCommand(['memlab', 'run'])).toBe(
    'memlab run',
  );
  // arguments with whitespace are quoted
  expect(
    utils.convertCLIArgsToReadableCommand(['--scenario', '/tmp/a b.js']),
  ).toBe('--scenario "/tmp/a b.js"');
  // arguments already wrapped in escaped quotes are unescaped, not re-quoted
  expect(
    utils.convertCLIArgsToReadableCommand(['--work-dir', '\\"/tmp/x y\\"']),
  ).toBe('--work-dir "/tmp/x y"');
});

test('Check isURLEqual', async () => {
  expect(utils.isURLEqual('https://a.com/x', 'https://a.com/x')).toBe(true);
  // a trailing slash on the path does not matter
  expect(utils.isURLEqual('https://a.com/x/', 'https://a.com/x')).toBe(true);
  expect(utils.isURLEqual('https://a.com', 'https://a.com/')).toBe(true);
  // query parameters compare as a multiset, in any order
  expect(
    utils.isURLEqual('https://a.com/x?a=1&b=2', 'https://a.com/x?b=2&a=1'),
  ).toBe(true);
  expect(
    utils.isURLEqual('https://a.com/x?a=1&a=2', 'https://a.com/x?a=2&a=1'),
  ).toBe(true);
  expect(
    utils.isURLEqual('https://a.com/x?a=2&a=1', 'https://a.com/x?a=1&a=2'),
  ).toBe(true);
  expect(utils.isURLEqual('https://a.com/x?a=1', 'https://a.com/x?a=2')).toBe(
    false,
  );
  expect(utils.isURLEqual('https://a.com/x?a=1', 'https://a.com/x')).toBe(
    false,
  );
  // every other part of the URL has to match exactly
  expect(utils.isURLEqual('https://a.com/x#h', 'https://a.com/x')).toBe(false);
  expect(utils.isURLEqual('http://a.com/x', 'https://a.com/x')).toBe(false);
  expect(utils.isURLEqual('https://a.com:8080/x', 'https://a.com/x')).toBe(
    false,
  );
  expect(utils.isURLEqual('https://a.com/x', 'https://b.com/x')).toBe(false);
  expect(utils.isURLEqual('https://a.com/x', 'https://a.com/X')).toBe(false);
  // a string that does not parse as a URL is never equal, even to itself
  expect(utils.isURLEqual('not a url', 'not a url')).toBe(false);
});

test('Check normalizeBaseUrl', async () => {
  expect(utils.normalizeBaseUrl('')).toBe('');
  expect(utils.normalizeBaseUrl('https://a.com')).toBe('https://a.com/');
  expect(utils.normalizeBaseUrl('https://a.com/')).toBe('https://a.com/');
  expect(utils.normalizeBaseUrl('https://a.com/app')).toBe(
    'https://a.com/app/',
  );
  // a URL that names a page keeps it as-is
  expect(utils.normalizeBaseUrl('https://a.com/index.html')).toBe(
    'https://a.com/index.html',
  );
  expect(utils.normalizeBaseUrl('https://a.com/page.htm')).toBe(
    'https://a.com/page.htm',
  );
});

test('Check equalOrMatch', async () => {
  expect(utils.equalOrMatch('target', 'target')).toBe(true);
  expect(utils.equalOrMatch('target', 'final')).toBe(false);
  expect(utils.equalOrMatch(1, 1)).toBe(true);
  // a string is matched against a RegExp, in either argument position
  expect(utils.equalOrMatch('target', /^tar/)).toBe(true);
  expect(utils.equalOrMatch(/^tar/, 'target')).toBe(true);
  expect(utils.equalOrMatch('final', /^tar/)).toBe(false);
  // values of different types are never equal
  expect(utils.equalOrMatch('1', 1)).toBe(false);
  expect(utils.equalOrMatch(1, /1/)).toBe(false);
  expect(utils.equalOrMatch(undefined, /.*/)).toBe(false);
  // two objects compare by identity, so two RegExps never match each other
  const re = /.*/;
  expect(utils.equalOrMatch(re, re)).toBe(true);
  expect(utils.equalOrMatch(/.*/, /.*/)).toBe(false);
});

test('Check mapToObject and objectToMap', async () => {
  const map = new Map([
    ['branch', 'main'],
    ['gk', 'on'],
  ]);
  const obj = utils.mapToObject(map);
  expect(obj).toEqual({branch: 'main', gk: 'on'});
  // a null-prototype record, so keys like `__proto__` stay plain entries
  expect(Object.getPrototypeOf(obj)).toBe(null);
  const withProtoKey = utils.mapToObject(new Map([['__proto__', 'x']]));
  expect(Object.keys(withProtoKey)).toEqual(['__proto__']);
  expect(withProtoKey['__proto__']).toBe('x');
  expect(utils.mapToObject(new Map())).toEqual({});

  // insertion order survives a round trip
  const back = utils.objectToMap(obj);
  expect(Array.from(back.entries())).toEqual([
    ['branch', 'main'],
    ['gk', 'on'],
  ]);
  // only own enumerable keys are copied
  const inherited = Object.create({fromProto: 'no'});
  inherited.own = 'yes';
  expect(Array.from(utils.objectToMap(inherited).entries())).toEqual([
    ['own', 'yes'],
  ]);
  expect(utils.objectToMap({}).size).toBe(0);
});

test('Check upperCaseFirstCharacter', async () => {
  expect(utils.upperCaseFirstCharacter('')).toBe('');
  expect(utils.upperCaseFirstCharacter('heap')).toBe('Heap');
  expect(utils.upperCaseFirstCharacter('Heap')).toBe('Heap');
  expect(utils.upperCaseFirstCharacter('a')).toBe('A');
  // only the first character changes
  expect(utils.upperCaseFirstCharacter('heap snapshot')).toBe('Heap snapshot');
  expect(utils.upperCaseFirstCharacter('1st')).toBe('1st');
});

test('Check repeat', async () => {
  expect(utils.repeat('ab', 3)).toBe('ababab');
  expect(utils.repeat('-', 1)).toBe('-');
  expect(utils.repeat('', 5)).toBe('');
  // a count of zero or less gives an empty string instead of throwing
  expect(utils.repeat('x', 0)).toBe('');
  expect(utils.repeat('x', -1)).toBe('');
});

test('Check getLeakTracePathLength', async () => {
  expect(utils.getLeakTracePathLength({})).toBe(1);
  const path = {
    node: strackTraceFrameNodeMock,
    next: {
      edge: weakMapEdgeMock,
      next: {node: fiberNodeMock},
    },
  };
  expect(utils.getLeakTracePathLength(path)).toBe(3);
  // the length is counted from the item passed in
  expect(utils.getLeakTracePathLength(path.next)).toBe(2);
});

function leakTracePath(): LeakTracePathItem {
  // Window --eventListeners--> Array --0--> FiberNode
  return {
    node: {id: 1, name: 'Window', type: 'object'} as IHeapNode,
    next: {
      edge: {
        name_or_index: 'eventListeners',
        type: 'property',
        edgeIndex: 7,
      } as IHeapEdge,
      next: {
        node: {id: 2, name: 'Array', type: 'array'} as IHeapNode,
        next: {
          edge: {name_or_index: 0, type: 'element', edgeIndex: 9} as IHeapEdge,
          next: {node: {id: 3, name: 'FiberNode', type: 'object'} as IHeapNode},
        },
      },
    },
  };
}

test('Check pathHasEdgeWithName', async () => {
  const path = leakTracePath();
  expect(utils.pathHasEdgeWithName(path, 'eventListeners')).toBe(true);
  // the edge name has to match exactly
  expect(utils.pathHasEdgeWithName(path, 'eventlisteners')).toBe(false);
  expect(utils.pathHasEdgeWithName(path, 'Listeners')).toBe(false);
  // node names are not edge names
  expect(utils.pathHasEdgeWithName(path, 'Window')).toBe(false);
  // an element index is a number, so its string form does not match
  expect(utils.pathHasEdgeWithName(path, '0')).toBe(false);
});

test('Check pathHasEdgeWithIndex', async () => {
  const path = leakTracePath();
  expect(utils.pathHasEdgeWithIndex(path, 7)).toBe(true);
  expect(utils.pathHasEdgeWithIndex(path, 9)).toBe(true);
  expect(utils.pathHasEdgeWithIndex(path, 8)).toBe(false);
});

test('Check pathHasNodeOrEdgeWithName', async () => {
  const path = leakTracePath();
  // no name matches every path
  expect(utils.pathHasNodeOrEdgeWithName(path, null)).toBe(true);
  expect(utils.pathHasNodeOrEdgeWithName(path, undefined)).toBe(true);
  // a case-insensitive substring of a node name or an edge name
  expect(utils.pathHasNodeOrEdgeWithName(path, 'fiber')).toBe(true);
  expect(utils.pathHasNodeOrEdgeWithName(path, 'LISTENERS')).toBe(true);
  expect(utils.pathHasNodeOrEdgeWithName(path, '0')).toBe(true);
  expect(utils.pathHasNodeOrEdgeWithName(path, 'Detached')).toBe(false);
});

test('Check getLastNodeId', async () => {
  expect(utils.getLastNodeId(leakTracePath())).toBe(3);
  expect(utils.getLastNodeId({node: {id: 5} as IHeapNode})).toBe(5);
  // a path that ends on an edge has no last node
  expect(
    utils.getLastNodeId({
      node: {id: 5} as IHeapNode,
      next: {edge: {name_or_index: 'x'} as IHeapEdge},
    }),
  ).toBe(-1);
});

function nodeWithEdges(names: string[]): IHeapNode {
  const edges = names.map(name => ({type: 'property', name_or_index: name}));
  return {
    forEachReference(callback: (edge: IHeapEdge) => unknown) {
      for (const edge of edges) {
        const ret = callback(edge as IHeapEdge) as {stop?: boolean} | null;
        if (ret?.stop) {
          break;
        }
      }
    },
  } as unknown as IHeapNode;
}

test('hasReactEdges finds a React edge after other edges', () => {
  expect(utils.hasReactEdges(nodeWithEdges(['__reactFiber$abc']))).toBe(true);
  expect(
    utils.hasReactEdges(nodeWithEdges(['__proto__', '__reactFiber$abc'])),
  ).toBe(true);
  expect(
    utils.hasReactEdges(nodeWithEdges(['__proto__', '__reactProps$abc'])),
  ).toBe(true);
  expect(utils.hasReactEdges(nodeWithEdges(['__proto__', 'map']))).toBe(false);
});
