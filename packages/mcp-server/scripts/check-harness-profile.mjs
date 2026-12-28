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
 * Unit tests for harness profiles and scaffold groups (harness-profile.ts).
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
const built = path.join(here, '..', 'dist', 'harness-profile.js');
if (!fs.existsSync(built)) {
  console.error(
    'check-harness-profile: dist/harness-profile.js is missing; build first.',
  );
  process.exit(1);
}
const {SCAFFOLD_GROUPS, harnessProfile, meterOn, scaffoldOn, scaffoldsOff} =
  await import(pathToFileURL(built).href);
const {detectAgent} = await import(
  pathToFileURL(path.join(here, '..', 'dist', 'agent-attribution.js')).href
);

test('full turns nothing off and lean turns every scaffold group off', () => {
  assert.deepEqual(scaffoldsOff({}), []);
  assert.deepEqual(scaffoldsOff({MEMLAB_HARNESS_PROFILE: 'full'}), []);
  assert.deepEqual(scaffoldsOff({MEMLAB_HARNESS_PROFILE: ' Lean '}), [
    ...SCAFFOLD_GROUPS,
  ]);
  assert.deepEqual(scaffoldsOff({MEMLAB_HARNESS_PROFILE: 'a/b'}), []);
  assert.equal(harnessProfile({MEMLAB_HARNESS_PROFILE: 'a/b'}), 'other');
  assert.equal(harnessProfile({MEMLAB_HARNESS_PROFILE: ''}), 'full');
});

test('single groups turn off over full and back on over lean, for ablations', () => {
  assert.deepEqual(
    scaffoldsOff({MEMLAB_SCAFFOLDS_OFF: 'pointers, job-polling, nonsense'}),
    ['pointers', 'job_polling'],
  );
  const env = {
    MEMLAB_HARNESS_PROFILE: 'lean',
    MEMLAB_SCAFFOLDS_ON: 'specialists',
  };
  assert.equal(scaffoldOn('specialists', env), true);
  assert.equal(scaffoldOn('pointers', env), false);
});

test('the meter is on under lean or MEMLAB_METER=1', () => {
  assert.equal(meterOn({}), false);
  assert.equal(meterOn({MEMLAB_HARNESS_PROFILE: 'lean'}), true);
  assert.equal(meterOn({MEMLAB_METER: '1'}), true);
});

test('records name the groups that are off, and nothing when none are', () => {
  const home = fs.mkdtempSync(path.join(process.env.HOME ?? '/tmp', 'hp-'));
  assert.equal('scaffolds_off' in detectAgent({HOME: home}), false);
  assert.deepEqual(
    detectAgent({HOME: home, MEMLAB_SCAFFOLDS_OFF: 'digests'}).scaffolds_off,
    ['digests'],
  );
  assert.equal(
    detectAgent({HOME: home, MEMLAB_HARNESS_PROFILE: 'lean'}).profile,
    'lean',
  );
});

const {stripNextSteps} = await import(
  pathToFileURL(path.join(here, '..', 'dist', 'terse-output.js')).href
);
const {withMeter} = await import(
  pathToFileURL(path.join(here, '..', 'dist', 'guardrail.js')).href
);

test('with pointers off, next-call blocks and items go and explanation stays', () => {
  const text = [
    '## Leak report',
    '',
    '| Class | Δ |',
    '|---|---|',
    '| Foo | +40 |',
    '',
    '_Why this reads as a leak: it grows at one rate and survives settle._',
    '',
    '**Next:** call memlab_retainer_trace on Foo.',
    '',
    '- kept: 40 per cycle',
    '- **Next:** memlab_settle_check',
    '',
    '### Suggested next steps',
    '',
    '1. memlab_retainer_trace',
    '',
    '## Caveats',
    '',
    'none',
  ].join('\n');
  const out = stripNextSteps(text);
  assert.ok(out.includes('| Foo | +40 |'));
  assert.ok(out.includes('_Why this reads as a leak'));
  assert.ok(out.includes('- kept: 40 per cycle'));
  assert.ok(out.includes('## Caveats'));
  for (const gone of [
    '**Next:**',
    'Suggested next steps',
    '1. memlab_retainer_trace',
  ]) {
    assert.ok(!out.includes(gone), gone);
  }
  assert.equal(stripNextSteps('{"a": 1}'), '{"a": 1}');
});

test('the meter closes the last text part with the time, and memory unless already shown', () => {
  const result = {content: [{type: 'text', text: 'answer'}]};
  const none = {count: 0, recent: []};
  const metered = withMeter(result, 1234, false, none).content[0].text;
  assert.match(metered, /^answer\n\n_meter: 1\.2 s · server RSS [\d.]+ GB/);
  assert.match(metered, / resident \(rung cache /);
  assert.equal(
    withMeter(result, 500, true, none).content[0].text,
    'answer\n\n_meter: 0.5 s_',
  );
  const evicted = {
    count: 1,
    recent: [{file: 's3.heapsnapshot', reason: 'cap'}],
  };
  assert.match(
    withMeter(result, 500, false, evicted).content[0].text,
    /evicted s3\.heapsnapshot \(cap\)_$/,
  );
});
