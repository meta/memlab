/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import {execFileSync, spawnSync} from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const timeout = 5 * 60 * 1000;
const snapshotFiles = [
  '01-Heap-baseline.heapsnapshot',
  '02-Heap-target.heapsnapshot',
  '03-Heap-final.heapsnapshot',
];
const curDataDir = path.join('memlab', 'data', 'cur');
let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-find-leaks-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, {recursive: true, force: true});
});

function writeSnapshots(dir: string, files: string[]): void {
  fs.mkdirSync(dir, {recursive: true});
  execFileSync(
    process.execPath,
    [
      '-e',
      'const {writeHeapSnapshot} = require("v8"); ' +
        'for (const file of process.argv.slice(1)) writeHeapSnapshot(file);',
      ...files,
    ],
    {cwd: dir},
  );
}

function invokeCLI(...args: string[]) {
  return spawnSync(
    process.execPath,
    [path.join(__dirname, '../../../runner.js'), ...args],
    {
      cwd: tmpDir,
      encoding: 'utf8',
      env: {...process.env, TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir},
    },
  );
}

function runCLI(...args: string[]) {
  const {status, stderr} = invokeCLI(...args);
  const parsedFiles = [
    ...stderr.matchAll(/parsing (.*\.heapsnapshot) \.\.\./g),
  ].map(([, file]) => path.basename(file));
  return {status, parsedFiles};
}

test.each([
  ['snapshots', snapshotFiles],
  [curDataDir, snapshotFiles],
  ['numbered', ['s1.heapsnapshot', 's2.heapsnapshot', 's10.heapsnapshot']],
])(
  'find-leaks reads snapshots in filename order from %s without a manifest',
  (dir, files) => {
    writeSnapshots(path.join(tmpDir, dir), [...files].reverse());

    expect(runCLI('find-leaks', '--snapshot-dir', dir)).toEqual({
      status: 0,
      parsedFiles: files,
    });
  },
  timeout,
);

test(
  'find-leaks --snapshot-dir fails clearly when the snapshot count does not match the steps',
  () => {
    const dir = path.join(tmpDir, 'snapshots');
    writeSnapshots(dir, [...snapshotFiles, '04-Heap-extra.heapsnapshot']);

    const {status, stderr} = invokeCLI('find-leaks', '--snapshot-dir', dir);
    expect(status).toBe(1);
    expect(stderr).toContain(`expected 3 heap snapshots in ${dir}, found 4`);
  },
  timeout,
);

test(
  'find-leaks --snapshot-dir reads s1 to s3 when a numbered directory has more snapshots',
  () => {
    const files = [
      's1.heapsnapshot',
      's2.heapsnapshot',
      's3.heapsnapshot',
      's4.heapsnapshot',
    ];
    writeSnapshots(path.join(tmpDir, 'numbered'), files);

    expect(runCLI('find-leaks', '--snapshot-dir', 'numbered')).toEqual({
      status: 0,
      parsedFiles: files.slice(0, 3),
    });
  },
  timeout,
);

test(
  'find-leaks uses explicit snapshot paths with a stale work directory manifest',
  () => {
    writeSnapshots(path.join(tmpDir, 'snapshots'), snapshotFiles);
    const dataDir = path.join(tmpDir, curDataDir);
    fs.mkdirSync(dataDir, {recursive: true});
    fs.writeFileSync(
      path.join(dataDir, 'snap-seq.json'),
      JSON.stringify([
        {
          idx: 1,
          name: 'target',
          type: 'target',
          snapshot: true,
          snapshotFile: 'old.heapsnapshot',
        },
        {
          idx: 2,
          name: 'final',
          type: 'final',
          snapshot: true,
          snapshotFile: 'old.heapsnapshot',
        },
      ]),
    );

    expect(
      runCLI(
        'find-leaks',
        '--baseline',
        path.join('snapshots', snapshotFiles[0]),
        '--target',
        path.join('snapshots', snapshotFiles[1]),
        '--final',
        path.join('snapshots', snapshotFiles[2]),
      ),
    ).toEqual({status: 0, parsedFiles: snapshotFiles});
  },
  timeout,
);

test(
  'find-leaks discovers a replacement snapshot after run data is cleared',
  () => {
    const dataDir = path.join(tmpDir, curDataDir);
    const old = 'old.heapsnapshot';
    const replacement = 'replacement.heapsnapshot';
    writeSnapshots(dataDir, [old]);
    expect(runCLI('find-leaks')).toEqual({
      status: 0,
      parsedFiles: [old, old],
    });

    expect(runCLI('clear-run-data').status).toBe(0);
    writeSnapshots(dataDir, [replacement]);

    expect(runCLI('find-leaks')).toEqual({
      status: 0,
      parsedFiles: [replacement, replacement],
    });
  },
  timeout,
);
