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
 * The scaffold registry (`scaffolds.json`) and the code agree: every scaffold
 * group the server can turn off is registered with its layer, lifecycle
 * state, owner, expiry and code, and every `scaffoldOn('<group>')` in the
 * source names a registered group. A scaffold nobody registered cannot be
 * measured or retired (design doc tab 15, R3).
 *
 *   npm run test-units
 *
 * Reads the source and the registry; needs no build.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath} from 'url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const registry = JSON.parse(
  fs.readFileSync(path.join(root, 'scaffolds.json'), 'utf8'),
);
const LAYERS = ['boundary', 'capability', 'verification', 'guidance'];
const STATES = ['mandatory', 'default', 'available', 'retired'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function sourceFiles(dir) {
  return fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith('.ts') ? [p] : [];
  });
}

const profileSource = fs.readFileSync(
  path.join(root, 'src', 'harness-profile.ts'),
  'utf8',
);
const groups = [
  ...(/SCAFFOLD_GROUPS = \[([^\]]*)\]/.exec(profileSource)?.[1] ?? '').matchAll(
    /'([a-z_]+)'/g,
  ),
].map(m => m[1]);

test('every scaffold group the server can turn off is registered once, and nothing else is', () => {
  assert.ok(groups.length > 0, 'no SCAFFOLD_GROUPS found');
  const ids = registry.scaffolds
    .filter(s => s.state !== 'retired')
    .map(s => s.id);
  assert.deepEqual([...ids].sort(), [...groups].sort());
  const all = registry.scaffolds.map(s => s.id);
  assert.equal(new Set(all).size, all.length, 'an id is registered twice');
});

test('every scaffoldOn() in the source names a registered scaffold', () => {
  const registered = new Set(registry.scaffolds.map(s => s.id));
  for (const file of sourceFiles(path.join(root, 'src'))) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/scaffoldOn\(\s*'([a-z_]+)'/g)) {
      assert.ok(
        registered.has(m[1]),
        `${path.relative(root, file)} turns off unregistered scaffold ${m[1]}`,
      );
    }
  }
});

test('each entry has a layer, a lifecycle state, an owner, an expiry, its code and its measurements', () => {
  for (const s of registry.scaffolds) {
    const where = `scaffold ${s.id}`;
    assert.ok(LAYERS.includes(s.layer), `${where}: layer ${s.layer}`);
    assert.ok(STATES.includes(s.state), `${where}: state ${s.state}`);
    assert.notEqual(
      s.layer,
      'boundary',
      `${where}: a boundary is not a scaffold`,
    );
    assert.ok(typeof s.owner === 'string' && s.owner !== '', `${where}: owner`);
    assert.ok(
      typeof s.added_for === 'string' && s.added_for !== '',
      `${where}: added_for`,
    );
    assert.match(s.expires, DATE, `${where}: expires`);
    assert.ok(Array.isArray(s.code) && s.code.length > 0, `${where}: code`);
    // A retired scaffold keeps its history; the code it named may be deleted.
    if (s.state !== 'retired') {
      for (const file of s.code) {
        assert.ok(
          fs.existsSync(path.join(root, file)),
          `${where}: ${file} is gone`,
        );
      }
    }
    for (const m of s.measured) {
      assert.ok(typeof m.model === 'string', `${where}: measured.model`);
      assert.match(m.date, DATE, `${where}: measured.date`);
      assert.ok(
        typeof m.arena_run === 'string',
        `${where}: measured.arena_run`,
      );
      assert.ok(
        ['helps', 'neutral', 'hurts', 'mixed'].includes(m.verdict),
        `${where}: measured.verdict ${m.verdict}`,
      );
    }
  }
});

test('an expired scaffold is reported for re-measurement, not failed', () => {
  const today = new Date().toISOString().slice(0, 10);
  const expired = registry.scaffolds.filter(
    s => s.state !== 'retired' && s.expires < today,
  );
  for (const s of expired) {
    console.log(
      `scaffold ${s.id} expired on ${s.expires}: re-measure it on the arena (leak-hunt-arena ablate).`,
    );
  }
  assert.ok(Array.isArray(expired));
});

test('a scaffold is off under the default profile exactly when it is available', () => {
  const full = /\[\s*'full',\s*\[([^\]]*)\]\s*,?\s*\]/.exec(profileSource);
  assert.ok(
    full,
    "harness-profile.ts: no ['full', [...]] entry in PROFILE_OFF",
  );
  const fullOff = [...full[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
  const available = registry.scaffolds
    .filter(s => s.state === 'available')
    .map(s => s.id);
  assert.deepEqual([...fullOff].sort(), [...available].sort());
});
