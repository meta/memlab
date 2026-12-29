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
import stringLoader from '../../lib/StringLoader';

beforeEach(() => {
  config.isTest = true;
});

test('reading a directory rejects instead of throwing in the callback', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-stringloader-'));
  try {
    await expect(async () => stringLoader.readFile(dir)).rejects.toThrow();
    await expect(async () =>
      stringLoader.readFileAndExcludeTypedArray(dir, ['nodes']),
    ).rejects.toThrow();
    await expect(async () =>
      stringLoader.readFileAndExtractTypedArray(dir, 'nodes'),
    ).rejects.toThrow();
  } finally {
    fs.rmdirSync(dir);
  }
});

test('reading a regular file still resolves with its content', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-stringloader-'));
  const file = path.join(dir, 'snapshot.heapsnapshot');
  fs.writeFileSync(file, '{"nodes":[1,2,3]}');
  try {
    await expect(stringLoader.readFile(file)).resolves.toBe(
      '{"nodes":[1,2,3]}',
    );
  } finally {
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }
});
