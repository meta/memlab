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
 * Unit tests for caveat ids (caveat-id.ts): the same id for a caveat in every
 * round of a sweep, whatever its counts.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'caveat-id.js');
if (!fs.existsSync(built)) {
  console.error('check-caveat-id: dist/caveat-id.js is missing; build first.');
  process.exit(1);
}
const {caveatId, caveatRef, isEnvironmentCaveat} = await import(
  pathToFileURL(built).href
);

test('counts do not change the id; a different name does', () => {
  const a = caveatId(
    'DEAD PROP: web_memlab_fixes_4 is read by no served code (scanned 12/40)',
  );
  assert.equal(
    a,
    caveatId(
      'DEAD PROP: web_memlab_fixes_4 is read by no served code (scanned 31/40)',
    ),
  );
  assert.notEqual(
    a,
    caveatId(
      'DEAD PROP: web_memlab_fixes_5 is read by no served code (scanned 12/40)',
    ),
  );
  assert.match(a, /^[0-9a-f]{6}$/);
  assert.notEqual(
    caveatId('DEAD PROP: flag_14 is read by no served code'),
    caveatId('DEAD PROP: flag_15 is read by no served code'),
  );
});

test('a reference is the id and the text cut short', () => {
  const ref = caveatRef('x'.repeat(100), 20);
  assert.match(ref, /^`#[0-9a-f]{6}` x{19}…$/);
});

test('a caveat about the whole round is environment-level', () => {
  for (const c of [
    'Stream.available was false at every driven rung: the user was idle for the whole round.',
    'ENV: the page ran a dev build',
    'the network was offline throughout',
    'the account was logged out throughout every rung',
    'the tab was hidden throughout the whole round',
    'the tab was hidden throughout the measured rungs',
    'the account was logged out throughout the rungs',
  ]) {
    assert.equal(isEnvironmentCaveat(c), true, c);
  }
  for (const c of [
    'object URL tracer could not be installed',
    'snapshot capture failed at rung 3: timeout',
    'session was re-established at rung 4',
    'GC pauses were noisy throughout rung 3',
    'the socket was down throughout the settle step',
    'requests stalled throughout the 2nd cycle',
    'GC pauses were noisy throughout rungs 2-4',
    'GC pauses were noisy throughout rungs two to four',
    'the socket was down throughout the later rungs',
    'requests stalled throughout the final steps',
    'requests stalled throughout the first three rungs',
    'requests stalled throughout the final measured rungs',
  ]) {
    assert.equal(isEnvironmentCaveat(c), false, c);
  }
});
