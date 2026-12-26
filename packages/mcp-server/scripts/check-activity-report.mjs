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
 * Unit tests for tools/activity-report.ts: crediting sampled counters to the
 * label that was driving, and the per-rung request roll-up.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'tools', 'activity-report.js');
if (!fs.existsSync(built)) {
  console.error(
    'check-activity-report: dist/tools/activity-report.js is missing; build first.',
  );
  process.exit(1);
}
const {
  parseSamples,
  activityByLabel,
  topRequests,
  activityFromRungWindows,
  registerActivityReport,
  workNets,
  readAbArmSpans,
  samplesByArm,
} = await import(pathToFileURL(built).href);

const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n');

test('increments are credited to the phase the interval ran in', () => {
  const acts = activityByLabel(
    parseSamples(
      jsonl([
        {t_s: 0, tag: 'a', xhr: 0, fetch: 0, time_origin: 1},
        {t_s: 10, tag: 'a', xhr: 5, fetch: 1, time_origin: 1},
        {t_s: 20, tag: 'b', xhr: 105, fetch: 1, error_ui: 1, time_origin: 1},
        {t_s: 30, tag: 'b', xhr: 107, fetch: 1, time_origin: 1},
      ]),
    ),
  );
  const by = Object.fromEntries(acts.map(a => [a.label, a]));
  // a ran until b began: the a → b interval is a's.
  assert.equal(by.a.totals.requests, 106);
  assert.equal(by.a.errorUiSeconds, 10);
  assert.equal(by.a.seconds, 20);
  assert.equal(by.b.totals.requests, 2);
});

test('an interval between driving and a rung is driving work, either way round', () => {
  const s = (t, tag, cycles, n) => ({
    t_s: t,
    tag,
    cycles,
    work: {'idb.get:chat': n},
    time_origin: 1,
  });
  const acts = activityByLabel(
    parseSamples(
      jsonl([
        s(0, 'rung', 0, 0),
        s(5, 'chat', 1, 11),
        s(10, 'chat', 2, 22),
        s(15, 'rung', 3, 33),
        s(20, 'rung', 3, 33),
      ]),
    ),
  );
  const by = Object.fromEntries(acts.map(a => [a.label, a]));
  assert.equal(by.chat.work['idb.get:chat'], 33);
  assert.equal(by.chat.workCycles, 3);
  assert.deepEqual(by.rung.work, {});
});

test('a reload resets counters without crediting a negative or a jump', () => {
  const acts = activityByLabel(
    parseSamples(
      jsonl([
        {t_s: 0, xhr: 50, time_origin: 1},
        {t_s: 5, xhr: 2, reloaded: true, time_origin: 2},
        {t_s: 10, xhr: 4, time_origin: 2},
        {t_s: 11, error: 'sample failed'},
      ]),
    ),
  );
  assert.equal(acts.length, 1);
  assert.equal(acts[0].totals.requests, 2);
  assert.equal(acts[0].seconds, 5);
});

test('other samplers: `t`, `res`, `resErr`, `longTaskMs`, `errUiNow`', () => {
  const [a] = activityByLabel(
    parseSamples(
      jsonl([
        {t: 100, tag: 'x', res: 1, resErr: 0, longTaskMs: 0, origin: 9},
        {
          t: 160,
          tag: 'x',
          res: 61,
          resErr: 3,
          longTaskMs: 500,
          errUiNow: 1,
          origin: 9,
        },
      ]),
    ),
  );
  assert.equal(a.totals.resources, 60);
  assert.equal(a.totals.resource_errors, 3);
  assert.equal(a.totals.long_task_ms, 500);
  assert.equal(a.errorUiSeconds, 60);
});

test('per-rung request windows roll up by path, with statuses', () => {
  const rows = topRequests(
    [
      {requests: {top: [{path: '/avatar', count: 3, status: {403: 3}}]}},
      {
        requests: {
          top: [
            {path: '/avatar', count: 2, status: {403: 1, 200: 1}},
            {path: '/a', count: 1, status: {200: 1}},
          ],
        },
      },
      {},
    ],
    5,
  );
  assert.deepEqual(rows[0], {
    path: '/avatar',
    count: 5,
    status: {403: 4, 200: 1},
  });
  assert.equal(rows.length, 2);
});

test('an idle control with no samples is read from its request windows', () => {
  const act = activityFromRungWindows([
    {requests: {total: 30, window_s: 60}},
    {requests: {total: 10, window_s: 60}},
    {requests: {error: 'unreadable'}},
    {},
  ]);
  assert.equal(act.seconds, 120);
  assert.equal(act.totals.resources, 40);
  assert.equal(act.totals.requests, 0);
  assert.equal(activityFromRungWindows([{}]), null);
});

test('with a windows-only control, a rejection loop still outranks a quiet row', async () => {
  let handler;
  registerActivityReport({tool: (...args) => (handler = args.at(-1))});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-'));
  const round = path.join(root, 'r1');
  const idle = path.join(root, 'r1-idle');
  fs.mkdirSync(round);
  fs.mkdirSync(idle);
  // A finished control: the idle-floor lookup skips a round without its marker.
  fs.writeFileSync(
    path.join(idle, 'round.done'),
    JSON.stringify({status: 'DONE'}),
  );
  fs.writeFileSync(
    path.join(round, 'samples.jsonl'),
    jsonl([
      {t_s: 0, tag: 'quiet', res: 0, rejections: 0, time_origin: 1},
      {t_s: 60, tag: 'quiet', res: 30, rejections: 0, time_origin: 1},
      {t_s: 120, tag: 'rejecty', res: 60, rejections: 200, time_origin: 1},
    ]),
  );
  fs.writeFileSync(
    path.join(idle, 'run.json'),
    JSON.stringify({rungs: [{requests: {total: 30, window_s: 60}}]}),
  );
  const res = await handler({run_dir: round, limit: 10});
  const text = res.content[0].text;
  assert.match(text, /resources per minute only/);
  assert.ok(
    text.indexOf('| rejecty') < text.indexOf('| quiet'),
    text.slice(0, 1200),
  );
  fs.rmSync(root, {recursive: true, force: true});
});

test('an idle control on another build than the round is called out', async () => {
  const {controlBuildMismatch} = await import(
    pathToFileURL(path.join(here, '..', 'dist', 'tools', 'leak-report.js')).href
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctl-build-'));
  const round = (name, dev) => {
    const d = path.join(root, name);
    fs.mkdirSync(d);
    fs.writeFileSync(
      path.join(d, 'run.json'),
      JSON.stringify(dev == null ? {} : {environment: {dev_build: dev}}),
    );
    return d;
  };
  const dev = round('r1', true);
  const prod = round('idle-control', false);
  const dev2 = round('r2', true);
  const unknown = round('r3', null);
  assert.match(
    controlBuildMismatch(dev, prod),
    /ran a prod-like build and this round a dev build, .* overstate this round/,
  );
  const prodRound = round('r4', false);
  const devControl = round('idle-control-dev', true);
  const flipped = controlBuildMismatch(prodRound, devControl);
  assert.match(
    flipped,
    /ran a dev build and this round a prod-like build, .* understate this round/,
  );
  assert.doesNotMatch(flipped, /overstate/);
  assert.equal(controlBuildMismatch(dev, dev2), null);
  assert.equal(controlBuildMismatch(unknown, prod), null);
  fs.rmSync(root, {recursive: true});
});

test('work counters: per-cycle rates against the idle control, and paired nets', async () => {
  let handler;
  registerActivityReport({tool: (...args) => (handler = args.at(-1))});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-work-'));
  const round = path.join(root, 'r1');
  const idle = path.join(root, 'r1-idle');
  fs.mkdirSync(round);
  fs.mkdirSync(idle);
  // A finished control: the idle-floor lookup skips a round without its marker.
  fs.writeFileSync(
    path.join(idle, 'round.done'),
    JSON.stringify({status: 'DONE'}),
  );
  fs.writeFileSync(path.join(idle, 'run.json'), '{}');
  const w = (t, tag, cycles, work) => ({
    t_s: t,
    tag,
    cycles,
    work,
    time_origin: 1,
  });
  fs.writeFileSync(
    path.join(round, 'samples.jsonl'),
    jsonl([
      w(0, 'setup', 0, {'idb.get:msg': 0}),
      w(60, 'chip', 10, {
        'idb.get:msg': 23000,
        'listen.add:focusin': 620,
        'listen.remove:focusin': 0,
        'listen.add:click': 50,
        'listen.remove:click': 50,
        'timer.set': 30,
      }),
    ]),
  );
  fs.writeFileSync(
    path.join(idle, 'samples.jsonl'),
    jsonl([
      w(0, 'idle', 0, {'idb.get:msg': 0}),
      w(60, 'idle', 0, {'idb.get:msg': 6, 'timer.set': 60}),
    ]),
  );
  try {
    const acts = activityByLabel(
      parseSamples(fs.readFileSync(path.join(round, 'samples.jsonl'), 'utf8')),
    );
    const chip = acts.find(a => a.label === 'chip');
    assert.equal(chip.work['idb.get:msg'], 23000);
    assert.equal(chip.workCycles, 10);
    assert.equal(chip.workSeconds, 60);

    const text = (await handler({run_dir: round, limit: 10})).content[0].text;
    assert.match(text, /### Work counters \(per cycle, vs idle\)/);
    assert.match(text, /ratios against the idle control r1-idle/);
    // 23,000 reads in 10 cycles: 2,300 per cycle, 23,000/min vs 6/min idle.
    assert.match(
      text,
      /\| chip +\| `idb\.get:msg` +\| +2300 \| +23000 \| +×3833 \|/,
    );
    // timer.set runs at half the idle rate.
    assert.match(text, /`timer\.set` +\| +3\.0 \| +30\.0 \| +×0\.50 \|/);
    assert.ok(text.indexOf('idb.get:msg') < text.indexOf('`timer.set`'));
    assert.match(
      text,
      /⚠ \*\*chip: `listen\.add:focusin` − `listen\.remove:focusin` = \+62\.0 per cycle\.\*\*/,
    );
    assert.doesNotMatch(text, /listen\.add:click` −/);
    assert.match(text, /`timer\.set` − `timer\.clear` = \+3\.0 per cycle/);
    assert.doesNotMatch(text, /\| setup/);

    // An idle control without work counters: ranked against the round.
    fs.writeFileSync(
      path.join(idle, 'samples.jsonl'),
      jsonl([
        {t_s: 0, xhr: 0, time_origin: 1},
        {t_s: 60, xhr: 1, time_origin: 1},
      ]),
    );
    const t2 = (await handler({run_dir: round, limit: 10})).content[0].text;
    assert.match(
      t2,
      /the round as a whole \(the idle control r1-idle recorded no work counters\)/,
    );

    // No `work` anywhere: no section.
    fs.writeFileSync(
      path.join(round, 'samples.jsonl'),
      jsonl([
        {t_s: 0, xhr: 0, time_origin: 1},
        {t_s: 60, tag: 'a', xhr: 4, time_origin: 1},
      ]),
    );
    const t3 = (await handler({run_dir: round, limit: 10})).content[0].text;
    assert.doesNotMatch(t3, /Work counters/);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('work nets pair only `.add` / `.set` / `.observe` as a whole op', () => {
  const s = (t, cycles, work) => ({
    t_s: t,
    tag: 'chip',
    cycles,
    work,
    time_origin: 1,
  });
  const acts = activityByLabel(
    parseSamples(
      [
        s(0, 0, {'kv.setItem': 0, 'x.settings': 0, 'timer.set': 0}),
        s(60, 10, {'kv.setItem': 100, 'x.settings': 100, 'timer.set': 100}),
      ]
        .map(r => JSON.stringify(r))
        .join('\n'),
    ),
  );
  assert.deepEqual(
    workNets(acts).map(n => n.counter),
    ['timer.set'],
  );
});

test('per-cycle work counts only the intervals that carry cycles', () => {
  const rows = [
    {t_s: 0, tag: 'chip', cycles: 0, work: {'x.add': 0}, time_origin: 1},
    {t_s: 60, tag: 'chip', cycles: 5, work: {'x.add': 50}, time_origin: 1},
    {t_s: 120, tag: 'chip', work: {'x.add': 100}, time_origin: 1},
  ];
  const acts = activityByLabel(
    parseSamples(rows.map(r => JSON.stringify(r)).join('\n')),
  );
  const [net] = workNets(acts);
  assert.equal(net.perCycle, 10);
  assert.equal(acts[0].work['x.add'], 100);
});

test('an interval where cycles did not advance adds nothing per cycle', () => {
  const rows = [
    {t_s: 0, tag: 'chip', cycles: 0, work: {'x.add': 0}, time_origin: 1},
    {t_s: 60, tag: 'chip', cycles: 10, work: {'x.add': 50}, time_origin: 1},
    {t_s: 120, tag: 'chip', cycles: 10, work: {'x.add': 550}, time_origin: 1},
  ];
  const acts = activityByLabel(
    parseSamples(rows.map(r => JSON.stringify(r)).join('\n')),
  );
  const [net] = workNets(acts);
  assert.equal(net.perCycle, 5);
  assert.equal(acts[0].work['x.add'], 550);
});

test('removes in an interval without cycles still undo the adds', () => {
  const rows = [
    {t_s: 0, tag: 'chip', cycles: 0, work: {'x.add': 0}, time_origin: 1},
    {t_s: 60, tag: 'chip', cycles: 10, work: {'x.add': 100}, time_origin: 1},
    {
      t_s: 120,
      tag: 'chip',
      cycles: 10,
      work: {'x.add': 100, 'x.remove': 100},
      time_origin: 1,
    },
  ];
  const acts = activityByLabel(
    parseSamples(rows.map(r => JSON.stringify(r)).join('\n')),
  );
  assert.deepEqual(workNets(acts), []);
});

function abRound(samples) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-ab-'));
  const round = path.join(root, 'r9');
  fs.mkdirSync(round);
  fs.writeFileSync(path.join(round, 'samples.jsonl'), jsonl(samples));
  fs.writeFileSync(
    path.join(round, 'run.json'),
    JSON.stringify({
      ab: {
        off: {
          prop: 'fix_gate',
          value: false,
          rungs: [0, 1],
          cycles: 10,
          cycles_at_phase_end: 10,
        },
        on: {
          prop: 'fix_gate',
          value: true,
          rungs: [2, 3],
          cycles: 10,
          cycles_at_phase_end: 20,
        },
        off2: {
          prop: 'fix_gate',
          value: false,
          rungs: [4],
          cycles: 10,
          cycles_at_phase_end: 30,
        },
        order: 'ABA',
      },
      rungs: [
        {
          index: 0,
          requests: {
            top: [{path: '/api/poll', count: 4000, status: {200: 4000}}],
          },
        },
        {
          index: 1,
          requests: {
            top: [{path: '/api/poll', count: 4290, status: {200: 4290}}],
          },
        },
        {
          index: 2,
          requests: {top: [{path: '/api/poll', count: 12, status: {200: 12}}]},
        },
        {
          index: 3,
          requests: {top: [{path: '/api/send', count: 5, status: {200: 5}}]},
        },
        {
          index: 4,
          requests: {
            top: [{path: '/api/poll', count: 3900, status: {200: 3900}}],
          },
        },
      ],
    }),
  );
  return {root, round};
}

// A storm in both OFF arms, none in ON. The OFF arm's settle (same document,
// cycles at its end) stays OFF; the reload at that count starts ON.
const abSamples = [
  {t: 0, tag: 'chat', cycles: 0, xhr: 0, time_origin: 1},
  {t: 60, tag: 'chat', cycles: 10, xhr: 2400, time_origin: 1},
  {t: 120, tag: 'settle', cycles: 10, xhr: 4800, time_origin: 1},
  {t: 130, tag: 'settle', cycles: 10, xhr: 0, time_origin: 2},
  {t: 190, tag: 'chat', cycles: 20, xhr: 6, time_origin: 2},
  {t: 200, tag: 'chat', cycles: 20, xhr: 0, time_origin: 3},
  {t: 260, tag: 'chat', cycles: 30, xhr: 2400, time_origin: 3},
];

test('an A/B round reads its arms from run.json in driving order', () => {
  const {root, round} = abRound(abSamples);
  const arms = readAbArmSpans(round);
  assert.deepEqual(
    arms.map(a => [a.name, a.endCycles, a.rungs.length]),
    [
      ['off', 10, 2],
      ['on', 20, 2],
      ['off2', 30, 1],
    ],
  );
  assert.equal(arms[0].label, 'off (fix_gate=false)');
  fs.writeFileSync(path.join(round, 'run.json'), JSON.stringify({rungs: []}));
  assert.equal(readAbArmSpans(round), null);
  fs.rmSync(root, {recursive: true, force: true});
});

test('samples split by arm: settle stays with its arm, the reload starts the next', () => {
  const {root, round} = abRound(abSamples);
  const split = samplesByArm(
    parseSamples(jsonl(abSamples)),
    readAbArmSpans(round),
  );
  assert.deepEqual(
    split.byArm.map(arm => arm.map(s => s.t)),
    [
      [0, 60, 120],
      [130, 190],
      [200, 260],
    ],
  );
  assert.deepEqual(split.after, []);
  assert.equal(
    samplesByArm(parseSamples(jsonl([{t: 0, xhr: 1}])), readAbArmSpans(round)),
    null,
  );
  fs.rmSync(root, {recursive: true, force: true});
});

test('the report splits rates and request paths by arm on an A/B round', async () => {
  let handler;
  registerActivityReport({tool: (...args) => (handler = args.at(-1))});
  const {root, round} = abRound(abSamples);
  const text = (await handler({run_dir: round, limit: 10})).content[0].text;
  const section = text.slice(text.indexOf('### By A/B arm'));
  assert.ok(text.includes('### By A/B arm'), text);
  const row = name =>
    section.split('\n').find(l => l.startsWith(`| ${name} (fix_gate`)) ?? '';
  // OFF: 4800 requests over 120 s; ON: 6 over 60 s.
  assert.match(row('off'), /\|\s+2400\s+\|/);
  assert.match(row('on'), /\|\s+6\.0\s+\|/);
  assert.match(row('off2'), /\|\s+2400\s+\|/);
  const poll = section.split('\n').find(l => l.startsWith('| /api/poll')) ?? '';
  assert.match(poll, /8290\s+\|\s+12\s+\|\s+3900/);
  fs.rmSync(root, {recursive: true, force: true});
});

// The third arm is aborted while it is armed: ON's settle (same document)
// stays ON, and the reloads that follow are no arm's.
const abortedSamples = [
  ...abSamples.slice(0, 5),
  {t: 250, tag: 'settle', cycles: 20, xhr: 6, time_origin: 2},
  {t: 260, tag: 'settle', cycles: 20, xhr: 0, time_origin: 3},
  {t: 270, tag: 'settle', cycles: 20, xhr: 0, time_origin: 4},
  {t: 790, tag: 'settle', cycles: 20, xhr: 900, time_origin: 4},
];

function abortedRound(aborted) {
  const {root, round} = abRound(abortedSamples);
  const file = path.join(round, 'run.json');
  const run = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete run.ab.off2;
  if (aborted) {
    run.ab.aborted = {arm: 'off2', reason: 'could not set it'};
  }
  fs.writeFileSync(file, JSON.stringify(run));
  return {root, round};
}

test('samples after the last arm on a new document belong to no arm', async () => {
  let handler;
  registerActivityReport({tool: (...args) => (handler = args.at(-1))});
  for (const aborted of [true, false]) {
    const {root, round} = abortedRound(aborted);
    const split = samplesByArm(
      parseSamples(jsonl(abortedSamples)),
      readAbArmSpans(round),
    );
    assert.deepEqual(
      split.byArm.map(arm => arm.map(s => s.t)),
      [
        [0, 60, 120],
        [130, 190, 250],
      ],
    );
    assert.deepEqual(
      split.after.map(s => s.t),
      [260, 270, 790],
    );
    const text = (await handler({run_dir: round, limit: 10})).content[0].text;
    const section = text.slice(text.indexOf('### By A/B arm'));
    const row = name =>
      section.split('\n').find(l => l.startsWith(`| ${name}`)) ?? '';
    // ON is its own 120 s, not the 640 s up to the end of the round.
    assert.match(row('on (fix_gate'), /\|\s+120s\s+\|/);
    assert.match(row('(no arm)'), /^\| \(no arm\)\s+\|\s+0\s+\|\s+520s\s+\|/);
    assert.match(
      section,
      aborted
        ? /_\(no arm\): the samples from the first reload after arm on's last cycle on, while arm off2 was being armed; it was aborted before it drove/
        : /_\(no arm\): .* which no recorded arm drove\. They are not arm on's\._/,
    );
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('a single-arm round has no arm section', async () => {
  let handler;
  registerActivityReport({tool: (...args) => (handler = args.at(-1))});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-one-'));
  const round = path.join(root, 'r1');
  fs.mkdirSync(round);
  fs.writeFileSync(path.join(round, 'samples.jsonl'), jsonl(abSamples));
  fs.writeFileSync(path.join(round, 'run.json'), JSON.stringify({rungs: []}));
  const text = (await handler({run_dir: round, limit: 10})).content[0].text;
  assert.doesNotMatch(text, /By A\/B arm/);
  fs.rmSync(root, {recursive: true, force: true});
});
