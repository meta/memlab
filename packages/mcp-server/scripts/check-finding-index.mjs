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
 * Unit tests for `memlab_finding_index` fix bookkeeping: `fixed_by_commits`,
 * `explainer`, the fixed-without-A/B warning, `amend` of `title`, and `stale`
 * listing a recorded fix whose entry is not `fixed`.
 *
 *   npm run build-pkg && node scripts/check-finding-index.mjs
 *
 * Runs against the BUILT dist/. Every test points MEMLAB_FINDINGS_INDEX at a
 * temporary file, so the index in the home directory is never read or written.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import {after, beforeEach, test} from 'node:test';
import os from 'os';
import path from 'path';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'finding-index.js'))) {
  console.error(
    'check-finding-index: dist/tools/finding-index.js is missing; build first.',
  );
  process.exit(1);
}
const {registerFindingIndex, coverageLines, coverFromRun} = await import(
  pathToFileURL(path.join(dist, 'tools', 'finding-index.js')).href
);
const {z} = await import('zod');

let shape;
let handler;
registerFindingIndex({
  tool: (...a) => {
    shape = a[2];
    handler = a.at(-1);
  },
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-findings-'));
const previousIndex = process.env.MEMLAB_FINDINGS_INDEX;
const indexFile = path.join(tmpDir, 'findings.json');
beforeEach(() => {
  process.env.MEMLAB_FINDINGS_INDEX = indexFile;
  fs.rmSync(indexFile, {force: true});
});
after(() => {
  if (previousIndex == null) {
    delete process.env.MEMLAB_FINDINGS_INDEX;
  } else {
    process.env.MEMLAB_FINDINGS_INDEX = previousIndex;
  }
  fs.rmSync(tmpDir, {recursive: true, force: true});
});

/** Calls the tool with its arguments parsed by its own schema. */
async function call(args) {
  const parsed = z.object(shape).safeParse(args);
  if (!parsed.success) {
    return {refused: true, text: parsed.error.issues[0].message};
  }
  const res = await handler(parsed.data, {});
  return {
    refused: res.isError === true,
    text: res.content.map(c => c.text).join('\n'),
  };
}

const PATH_A = 'Window -> cache (property) -> LeakyThing';
const fingerprintIn = text => text.match(/`([0-9a-f]{12})`/)[1];
const stored = () =>
  Object.values(JSON.parse(fs.readFileSync(indexFile)).findings);

test('check on an index with no app findings is UNAVAILABLE, not NEW', async () => {
  const {text} = await call({action: 'check', retainer_path: PATH_A});
  assert.match(text, /^## UNAVAILABLE — no app history/m, text);
  assert.doesNotMatch(text, /NEW finding|is EMPTY|\(\d+ finding\(s\)\)/);
  assert.match(
    text,
    /no findings for this app\*\* \(only the \d+ built-in artifact families/,
  );
  await call({action: 'record', retainer_path: PATH_A, round: 'r1'});
  const other = await call({
    action: 'check',
    retainer_path: 'Window -> other (property) -> Thing',
  });
  assert.match(other.text, /^## NEW finding/m, other.text);
  assert.match(
    other.text,
    /\(1 app finding\(s\), plus \d+ built-in artifact families\)/,
  );
  assert.doesNotMatch(other.text, /no findings for this app/);
});

test('record fixed with commits only: the A/B warning, not the no-gate one', async () => {
  const {text} = await call({
    action: 'record',
    retainer_path: PATH_A,
    round: 'r1',
    status: 'fixed',
    fixed_by_commits: ['247ce858a201'],
    explainer: 'https://example.com/write-up',
  });
  assert.match(text, /fixed by 247ce858a201/);
  assert.match(text, /explainer https:\/\/example\.com\/write-up/);
  assert.match(text, /Fixed without `verified_by_ab`/);
  assert.doesNotMatch(text, /no gate, diff or commit/);
  const [f] = stored().filter(e => e.signature.includes('LeakyThing'));
  assert.deepEqual(f.fixed_by_commits, ['247ce858a201']);
  assert.equal(f.explainer, 'https://example.com/write-up');
});

test('record fixed with nothing behind it gets both warnings; with an A/B and a diff, neither', async () => {
  const bare = await call({
    action: 'record',
    retainer_path: PATH_A,
    status: 'fixed',
  });
  assert.match(bare.text, /no gate, diff or commit/);
  assert.match(bare.text, /Fixed without `verified_by_ab`/);
  const full = await call({
    action: 'record',
    retainer_path: 'Window -> other (property) -> Thing',
    status: 'fixed',
    fixed_by_diffs: ['D1'],
    verified_by_ab: {round: 'r2', metric: 'Thing/cycle', off: 30, on: 0},
  });
  assert.doesNotMatch(full.text, /\u26a0/);
});

test('a malformed commit hash is refused and nothing is written', async () => {
  const res = await call({
    action: 'record',
    retainer_path: PATH_A,
    status: 'fixed',
    fixed_by_commits: ['not-a-hash'],
  });
  assert.equal(res.refused, true);
  assert.match(res.text, /7 to 40 lowercase hex/);
  assert.equal(fs.existsSync(indexFile), false);
});

test('amend to fixed warns; amend sets the title, commits and explainer', async () => {
  const fp = fingerprintIn(
    (await call({action: 'record', retainer_path: PATH_A, round: 'r1'})).text,
  );
  const amended = await call({
    action: 'amend',
    fingerprint: fp,
    status: 'fixed',
    title: 'cache keeps every LeakyThing',
    fixed_by_commits: ['abcdef1'],
    explainer: 'write-up 42',
  });
  assert.match(
    amended.text,
    /Amended `[0-9a-f]{12}`: status, fixed_by_commits, explainer, title\./,
  );
  assert.match(amended.text, /Fixed without `verified_by_ab`/);
  const [f] = stored().filter(e => e.fingerprint === fp);
  assert.equal(f.title, 'cache keeps every LeakyThing');
  assert.equal(f.explainer, 'write-up 42');
  const titleOnly = await call({
    action: 'amend',
    fingerprint: fp,
    title: 'renamed',
  });
  assert.match(titleOnly.text, /Amended `[0-9a-f]{12}`: title\./);
  assert.doesNotMatch(titleOnly.text, /\u26a0/);
  const check = await call({action: 'check', retainer_path: PATH_A});
  assert.match(check.text, /Title: renamed/);
  assert.match(check.text, /Fixed by: abcdef1 \(NOT A\/B verified/);
  assert.match(check.text, /Explainer: write-up 42/);
});

test('stale lists a known entry that carries a recorded fix', async () => {
  const fp = fingerprintIn(
    (
      await call({
        action: 'record',
        retainer_path: PATH_A,
        round: 'r1',
        fixed_by_commits: ['abcdef1234'],
      })
    ).text,
  );
  const {text} = await call({action: 'stale'});
  assert.match(
    text,
    new RegExp(`${fp}.*abcdef1234.*fix recorded but status known`),
  );
  assert.match(text, /`amend` it with `status: "fixed"` and `verified_by_ab`/);
});

test('import keeps fixed_by_commits and explainer', async () => {
  await call({
    action: 'import',
    findings: [
      {
        signature: PATH_A,
        status: 'fixed',
        fixed_by_commits: ['abcdef1'],
        explainer: 'doc#3',
      },
    ],
  });
  const [f] = stored().filter(e => e.signature.includes('LeakyThing'));
  assert.deepEqual(f.fixed_by_commits, ['abcdef1']);
  assert.equal(f.explainer, 'doc#3');
});

test("a batch record keeps each entry's explainer (spread from the entry)", async () => {
  await call({
    action: 'record',
    findings: [
      {
        signature: PATH_A,
        status: 'fixed',
        fixed_by_commits: ['abcdef1'],
        explainer: 'doc#3',
      },
    ],
  });
  const [f] = stored().filter(e => e.signature.includes('LeakyThing'));
  assert.deepEqual(f.fixed_by_commits, ['abcdef1']);
  assert.equal(f.explainer, 'doc#3');
});

test('coverage rows tell long revisions apart, and a first row says not recorded', () => {
  const {lines, legend} = coverageLines([
    ['r1', ['a'], undefined],
    [
      'r2',
      ['a'],
      {served_revision: 'release-2026-11-25-build-001', preset_hash: 'p'},
    ],
    [
      'r3',
      ['a'],
      {served_revision: 'release-2026-11-25-build-002', preset_hash: 'p'},
    ],
  ]);
  assert.deepEqual(lines, [
    'r1: a (rev not recorded, preset not recorded)',
    'r2: a (rev `release-2026…5-build-001`, preset `p`)',
    'r3: a (rev `release-2026…5-build-002`)',
  ]);
  assert.match(legend, /has the one above it/);
});

test('a date-named revision is a name, not a hash, so two builds read apart', () => {
  const {lines} = coverageLines([
    ['r1', ['a'], {served_revision: '20261125-build-001'}],
    ['r2', ['a'], {served_revision: '20261125-build-002'}],
  ]);
  assert.deepEqual(lines, [
    'r1: a (rev `20261125-build-001`)',
    'r2: a (rev `20261125-build-002`)',
  ]);
  const spaced = coverageLines([
    ['r1', ['a'], {served_revision: '20261125 build-001'}],
    ['r2', ['a'], {served_revision: '20261125 build-002'}],
  ]);
  assert.deepEqual(spaced.lines, [
    'r1: a (rev `20261125 build-001`)',
    'r2: a (rev `20261125 build-002`)',
  ]);
  assert.equal(spaced.legend, null);
});

test('list prints a long served revision once, as a 12-character hash', async () => {
  const longRev =
    '6c204da695ab0123 [Codemod][RemoveRedundantCleanupCalls] [bot] Replace manual cleanup';
  for (const r of ['r487', 'r488', 'r489']) {
    const res = await call({
      action: 'cover',
      round: r,
      combos: ['open-chat'],
      served_revision: longRev,
      preset_hash: 'aaaaaaaaaaaa',
    });
    assert.match(res.text, /Served revision: `6c204da695ab`;/);
    assert.ok(!res.text.includes('Codemod'), res.text);
  }
  await call({
    action: 'cover',
    round: 'r490',
    combos: ['search'],
    served_revision: 'deadbeef1234567 Another change',
    preset_hash: 'aaaaaaaaaaaa',
  });
  await call({
    action: 'record',
    retainer_path: PATH_A,
    round: 'r489',
  });
  const {text} = await call({action: 'list'});
  const count = needle => text.split(needle).length - 1;
  assert.equal(count('[Codemod]'), 1, text);
  assert.equal(count('`6c204da695ab`'), 2, text); // r487 row + legend
  assert.equal(count('preset `aaaaaaaaaaaa`'), 1, text);
  assert.match(text, /- r488: open-chat\n/);
  assert.match(text, /- r490: search \(rev `deadbeef1234`\)/);
  assert.match(
    text,
    /Revisions: `6c204da695ab` = \[Codemod\]\[RemoveRedundantCleanupCalls\] \[bot\] Replace manual…; `deadbeef1234` = Another change\. A round without a rev or preset has the one above it\./,
  );
});

test('a round that verified no gating has nothing to hash, not a missing hash', async () => {
  const round = path.join(tmpDir, 'ungated');
  fs.mkdirSync(round, {recursive: true});
  fs.writeFileSync(
    path.join(round, 'run.json'),
    JSON.stringify({
      config: {combos: ['open']},
      served_revisions: [{at: 'bring-up', rev: 'abc123'}],
      gating_verified: {},
    }),
  );
  assert.equal(coverFromRun(round).preset_hash, 'none');
  const old = path.join(tmpDir, 'unrecorded');
  fs.mkdirSync(old, {recursive: true});
  fs.writeFileSync(
    path.join(old, 'run.json'),
    JSON.stringify({config: {combos: ['open']}}),
  );
  assert.equal(coverFromRun(old).preset_hash, undefined);
  const {text} = await call({action: 'cover', run_dir: round});
  assert.match(
    text,
    /preset hash: none \(the round verified no in-page gating/,
  );
  assert.doesNotMatch(text, /not recorded|cannot tell/);
});

test('a bare write after a scoped call says the scoped rounds will not see it', async () => {
  await call({action: 'list', workstream: 'ws-warn'});
  const rec = await call({
    action: 'record',
    retainer_path: 'Window -> warnCache -> Item',
    growing_classes: ['WarnItem'],
    title: 'warn',
  });
  assert.match(
    rec.text,
    /\(unscoped\)\. ⚠ The previous call used workstream `ws-warn`/,
  );
  const again = await call({
    action: 'record',
    retainer_path: 'Window -> warnCache2 -> Item',
    growing_classes: ['WarnItem2'],
    title: 'warn2',
  });
  assert.doesNotMatch(again.text, /⚠ The previous call used workstream/);
});

test("an empty index offers the asked workstream's seed, not another app's", async () => {
  const bare = await call({action: 'search', query: 'cache'});
  assert.match(bare.text, /findings\.<workstream>\.json/);
  assert.doesNotMatch(bare.text, /comet/);
  const scoped = await call({action: 'list', workstream: 'wa-web'});
  assert.match(scoped.text, /workstream: "wa-web"/);
  assert.match(scoped.text, /references\/findings\.wa-web\.json/);
  assert.doesNotMatch(scoped.text, /comet/);
});

test('an authoritative seed sets the status and fix of an entry the index holds', async () => {
  const previousDirs = process.env.MEMLAB_FAMILIES_DIR;
  const refs = fs.mkdtempSync(path.join(tmpDir, 'refs-'));
  const memory = fs.mkdtempSync(path.join(tmpDir, 'memory-'));
  process.env.MEMLAB_FAMILIES_DIR = [refs, memory].join(path.delimiter);
  const seed = path.join(memory, 'findings.ws-auth.json');
  try {
    await call({
      action: 'record',
      retainer_path: PATH_A,
      round: 'r5',
      status: 'known',
      workstream: 'ws-auth',
    });
    const row = {
      retainer_path: PATH_A,
      status: 'fixed',
      fixed_behind: 'web_gate',
      fixed_by_diffs: ['D1234567'],
      title: 'Leaky thing',
    };
    fs.writeFileSync(
      path.join(refs, 'findings.ws-auth.json'),
      JSON.stringify({findings: [{retainer_path: PATH_A, status: 'known'}]}),
    );
    // A seed that is not authoritative never overrides what the index holds.
    fs.writeFileSync(seed, JSON.stringify({findings: [row]}));
    const plain = await call({action: 'list', workstream: 'ws-auth'});
    assert.doesNotMatch(plain.text, /fixed \(web_gate\)/, plain.text);
    fs.writeFileSync(
      seed,
      JSON.stringify({authoritative: true, findings: [row]}),
    );
    const {text} = await call({action: 'list', workstream: 'ws-auth'});
    assert.match(text, /fixed \(web_gate\)/, text);
    assert.match(text, /Leaky thing/);
    // The sighting is still the index's own.
    assert.match(text, /\br5\b/);
  } finally {
    if (previousDirs == null) delete process.env.MEMLAB_FAMILIES_DIR;
    else process.env.MEMLAB_FAMILIES_DIR = previousDirs;
    fs.rmSync(path.join(tmpDir, 'findings.ws-auth.json'), {force: true});
  }
});

test('an authoritative row clears the fix it leaves out, and an empty title keeps the old one', async () => {
  const previousDirs = process.env.MEMLAB_FAMILIES_DIR;
  const refs = fs.mkdtempSync(path.join(tmpDir, 'refs-'));
  const memory = fs.mkdtempSync(path.join(tmpDir, 'memory-'));
  process.env.MEMLAB_FAMILIES_DIR = [refs, memory].join(path.delimiter);
  try {
    await call({
      action: 'record',
      retainer_path: PATH_A,
      round: 'r7',
      status: 'fixed',
      fixed_behind: 'old_gate',
      title: 'Leaky thing',
      workstream: 'ws-reopen',
    });
    fs.writeFileSync(
      path.join(refs, 'findings.ws-reopen.json'),
      JSON.stringify({
        findings: [
          {retainer_path: PATH_A, status: 'fixed', fixed_behind: 'old_gate'},
        ],
      }),
    );
    // Memory reopened the finding: known, no gate, no title.
    fs.writeFileSync(
      path.join(memory, 'findings.ws-reopen.json'),
      JSON.stringify({
        authoritative: true,
        findings: [{retainer_path: PATH_A, status: 'known', title: ''}],
      }),
    );
    const {text} = await call({action: 'list', workstream: 'ws-reopen'});
    assert.doesNotMatch(text, /old_gate/, text);
    assert.match(text, /\| known /, text);
    assert.match(text, /Leaky thing/);
  } finally {
    if (previousDirs == null) delete process.env.MEMLAB_FAMILIES_DIR;
    else process.env.MEMLAB_FAMILIES_DIR = previousDirs;
    fs.rmSync(path.join(tmpDir, 'findings.ws-reopen.json'), {force: true});
  }
});

test('check names the authoritative seed row that decided an entry the index holds', async () => {
  const previousDirs = process.env.MEMLAB_FAMILIES_DIR;
  const memory = fs.mkdtempSync(path.join(tmpDir, 'memory-'));
  process.env.MEMLAB_FAMILIES_DIR = memory;
  try {
    await call({
      action: 'record',
      retainer_path: PATH_A,
      round: 'r9',
      status: 'known',
      note: 'seen on the chat list',
      workstream: 'ws-decided',
    });
    fs.writeFileSync(
      path.join(memory, 'findings.ws-decided.json'),
      JSON.stringify({
        source: 'team record',
        authoritative: true,
        findings: [
          {
            retainer_path: PATH_A,
            status: 'retracted',
            note: 'record item-0042: retracted',
          },
        ],
      }),
    );
    const {text} = await call({
      action: 'check',
      retainer_path: PATH_A,
      workstream: 'ws-decided',
    });
    assert.match(text, /^## RETRACTED/m, text);
    // The index's own note stays, and the deciding row is named beside it.
    assert.match(text, /^- Note: seen on the chat list$/m);
    assert.match(
      text,
      /^- Decided by the authoritative seed `findings\.ws-decided\.json` \(team record\): record item-0042: retracted$/m,
    );
    // An entry no authoritative row decided has no such line.
    fs.rmSync(path.join(memory, 'findings.ws-decided.json'));
    const plain = await call({
      action: 'check',
      retainer_path: PATH_A,
      workstream: 'ws-decided',
    });
    assert.doesNotMatch(plain.text, /Decided by/);
  } finally {
    if (previousDirs == null) delete process.env.MEMLAB_FAMILIES_DIR;
    else process.env.MEMLAB_FAMILIES_DIR = previousDirs;
    fs.rmSync(path.join(tmpDir, 'findings.ws-decided.json'), {force: true});
  }
});

test('a terse session keeps the Note and Decided by lines of check at any length', async () => {
  const {terseText} = await import(
    pathToFileURL(path.join(dist, 'terse-output.js')).href
  );
  const note = `merged into the chat list family; ${'history '.repeat(30)}end`;
  await call({
    action: 'record',
    retainer_path: PATH_A,
    round: 'r11',
    status: 'known',
    note,
  });
  const {text} = await call({action: 'check', retainer_path: PATH_A});
  const terse = terseText(text);
  assert.ok(terse.includes(`- Note: ${note}`), terse);
});
