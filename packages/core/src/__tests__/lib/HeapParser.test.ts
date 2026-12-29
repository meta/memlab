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
import fs from 'fs';
import os from 'os';
import path from 'path';
import HeapParser from '../../lib/HeapParser';

let dir: string;

beforeEach(() => {
  config.isTest = true;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-heap-parser-'));
});

afterEach(() => {
  fs.rmSync(dir, {recursive: true, force: true});
});

test('parsing a directory rejects instead of crashing the process', async () => {
  await expect(HeapParser.parse(dir)).rejects.toMatchObject({code: 'EISDIR'});
});

test('reading node ids from a directory rejects', async () => {
  await expect(HeapParser.getNodeIdsFromFile(dir)).rejects.toMatchObject({
    code: 'EISDIR',
  });
});

test('parsing a missing file rejects', async () => {
  await expect(
    HeapParser.parse(path.join(dir, 'missing.heapsnapshot')),
  ).rejects.toMatchObject({code: 'ENOENT'});
});
