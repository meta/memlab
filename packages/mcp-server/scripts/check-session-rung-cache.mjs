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
 * Unit tests for the session rung cache bookkeeping (heap-state.ts): cached
 * rungs are found by path but not listed as resident, a rewritten file is
 * not served from the cache or from a load, and a cached rung the user
 * switches to is theirs.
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
import v8 from 'v8';
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'heap-state.js'))) {
  console.error(
    'check-session-rung-cache: dist/heap-state.js is missing; build first.',
  );
  process.exit(1);
}
const hs = await import(pathToFileURL(path.join(dist, 'heap-state.js')).href);
const {reparseNote, withRungLine} = await import(
  pathToFileURL(path.join(dist, 'guardrail.js')).href
);
const {
  adaptiveRungCap,
  DEFAULT_SESSION_RUNGS,
  mapResidentFirst,
  residentFirst,
  runWithRungStats,
  sessionRungCap,
  sessionRungCapFixed,
  withSnapshotAt,
} = await import(pathToFileURL(path.join(dist, 'snapshot-borrow.js')).href);
const {registerLoadSnapshot} = await import(
  pathToFileURL(path.join(dist, 'tools', 'load-snapshot.js')).href
);
const {perfSnapshot} = await import(
  pathToFileURL(path.join(dist, 'perf-stats.js')).href
);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rung-cache-'));
const file = name => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, 'x');
  return p;
};
const meta = name => ({
  fileName: name,
  nodeCount: 1,
  edgeCount: 0,
  totalSize: 0,
  env: 'browser',
});

test('a cached rung is found by path but not listed', () => {
  hs.clearAllSnapshots();
  const mine = file('mine.heapsnapshot');
  const rung = file('rung_01.heapsnapshot');
  const a = hs.setSnapshot({}, mine, meta('mine.heapsnapshot'));
  const b = hs.setSnapshot({}, rung, meta('rung_01.heapsnapshot'), {
    replace: false,
  });
  hs.restoreCurrentHandle(a.handle);
  hs.setCachedHandle(b.handle, true);
  assert.deepEqual(
    hs.listSnapshots().map(m => m.handle),
    [a.handle],
  );
  assert.equal(hs.listSnapshots({includeCached: true}).length, 2);
  assert.equal(hs.findResidentByPath(rung)?.handle, b.handle);
});

test('an alias given to a resident snapshot resolves to it while resident', () => {
  hs.clearAllSnapshots();
  const a = hs.setSnapshot(
    {},
    file('rung_00_c0.heapsnapshot'),
    meta('rung_00_c0.heapsnapshot'),
  );
  const b = hs.setSnapshot(
    {},
    file('other.heapsnapshot'),
    meta('other.heapsnapshot'),
    {
      alias: 'base',
      replace: false,
    },
  );
  assert.equal(hs.addSnapshotAlias(a.handle, 'r67b'), true);
  assert.equal(hs.resolveHandle('r67b'), a.handle);
  assert.equal(hs.addSnapshotAlias(a.handle, b.handle), false);
  hs.clearAllSnapshots();
  assert.equal(hs.resolveHandle('r67b'), null);
});

test('a rewritten rung file is not served from the cache', () => {
  hs.clearAllSnapshots();
  const rung = file('rung_02.heapsnapshot');
  const a = hs.setSnapshot({}, file('cur.heapsnapshot'), meta('cur'));
  const b = hs.setSnapshot({}, rung, meta('rung_02'), {replace: false});
  hs.restoreCurrentHandle(a.handle);
  hs.setCachedHandle(b.handle, true);
  fs.writeFileSync(rung, 'a different, longer capture');
  assert.equal(hs.findResidentByPath(rung), null);
  assert.equal(hs.getMetadataByHandle(b.handle), null);
});

test('a loaded snapshot whose file was rewritten is kept, not served', () => {
  hs.clearAllSnapshots();
  const rung = file('after.heapsnapshot');
  const a = hs.setSnapshot({}, rung, meta('after'));
  fs.writeFileSync(rung, 'the capture taken after the fix');
  assert.equal(hs.findResidentByPath(rung), null);
  assert.equal(hs.getMetadataByHandle(a.handle)?.handle, a.handle);
  const b = hs.setSnapshot({}, rung, meta('after'), {replace: false});
  assert.equal(hs.findResidentByPath(rung)?.handle, b.handle);
});

test("a rung path resolves to that file, not another round's rung of that name", () => {
  hs.clearAllSnapshots();
  const round = name => {
    const d = path.join(dir, name, 'snapshots');
    fs.mkdirSync(d, {recursive: true});
    const p = path.join(d, 'rung_00_c0.heapsnapshot');
    fs.writeFileSync(p, name);
    return p;
  };
  const r494 = round('r494');
  const r495 = round('r495');
  const a = hs.setSnapshot({}, r494, meta('rung_00_c0.heapsnapshot'));
  hs.setCachedHandle(a.handle, true);
  assert.equal(hs.resolveHandle(r495), null);
  assert.equal(hs.getSnapshotByHandle(r495), null);
  assert.equal(hs.resolveHandle(r495.replace(/\.heapsnapshot$/, '')), null);
  assert.equal(hs.resolveHandle(r494), a.handle);
  assert.equal(hs.resolveHandle('rung_00_c0.heapsnapshot'), a.handle);
  const b = hs.setSnapshot({}, r495, meta('rung_00_c0.heapsnapshot'), {
    replace: false,
  });
  assert.equal(hs.resolveHandle(r495), b.handle);
  assert.equal(hs.resolveHandle(r494), a.handle);
});

test('a rung path whose file was rewritten does not resolve to the old parse', () => {
  hs.clearAllSnapshots();
  const p = file('redriven.heapsnapshot');
  hs.setSnapshot({}, p, meta('redriven.heapsnapshot'));
  fs.writeFileSync(p, 'the capture of the retried round');
  assert.equal(hs.resolveHandle(p), null);
});

test('switching to a cached rung makes it a listed snapshot', () => {
  hs.clearAllSnapshots();
  const a = hs.setSnapshot({}, file('one.heapsnapshot'), meta('one'));
  const b = hs.setSnapshot({}, file('two.heapsnapshot'), meta('two'), {
    replace: false,
  });
  hs.restoreCurrentHandle(a.handle);
  hs.setCachedHandle(b.handle, true);
  hs.setCurrentSnapshot(b.handle);
  hs.setCurrentSnapshot(a.handle);
  assert.equal(hs.listSnapshots().length, 2);
});

test('removing the active snapshot never falls back to a cached rung', () => {
  hs.clearAllSnapshots();
  const a = hs.setSnapshot({}, file('p.heapsnapshot'), meta('p'));
  const b = hs.setSnapshot({}, file('q.heapsnapshot'), meta('q'), {
    replace: false,
  });
  const c = hs.setSnapshot({}, file('r.heapsnapshot'), meta('r'), {
    replace: false,
  });
  hs.restoreCurrentHandle(a.handle);
  hs.setCachedHandle(b.handle, true);
  hs.removeSnapshot(a.handle);
  assert.equal(hs.getCurrentHandle(), c.handle);
});

test('with only cached rungs left, no snapshot is active', () => {
  hs.clearAllSnapshots();
  const a = hs.setSnapshot({}, file('only.heapsnapshot'), meta('only'));
  const b = hs.setSnapshot({}, file('kept.heapsnapshot'), meta('kept'), {
    replace: false,
  });
  hs.restoreCurrentHandle(a.handle);
  hs.setCachedHandle(b.handle, true);
  hs.removeSnapshot(a.handle);
  assert.equal(hs.getCurrentHandle(), null);
});

test('a stat taken before the parse is the one recorded', () => {
  hs.clearAllSnapshots();
  const p = file('early.heapsnapshot');
  const early = {size: 1, mtimeMs: 1};
  const m = hs.setSnapshot({}, p, {...meta('early'), fileStat: early});
  assert.deepEqual(m.fileStat, early);
});

test('a rung pinned by another call is kept, and evicted once released', async () => {
  hs.clearAllSnapshots();
  const prev = process.env.MEMLAB_SESSION_RUNGS;
  process.env.MEMLAB_SESSION_RUNGS = '1';
  try {
    const snap = name => v8.writeHeapSnapshot(path.join(dir, name));
    const [a, b, c] = ['a', 'b', 'c'].map(n => snap(`${n}.heapsnapshot`));
    await withSnapshotAt(a, () => null);
    const ha = hs.findResidentByPath(a).handle;
    hs.pinHandle(ha);
    // Another call borrows `b` while this one ends.
    let hb = null;
    await withSnapshotAt(b, () => {
      hb = hs.findResidentByPath(b).handle;
      hs.pinHandle(hb);
    });
    assert.notEqual(hs.getMetadataByHandle(ha), null);
    assert.notEqual(hs.getMetadataByHandle(hb), null);
    hs.unpinHandle(ha);
    hs.unpinHandle(hb);
    await withSnapshotAt(c, () => null);
    assert.equal(hs.getMetadataByHandle(ha), null);
    assert.equal(hs.getMetadataByHandle(hb), null);
  } finally {
    if (prev == null) {
      delete process.env.MEMLAB_SESSION_RUNGS;
    } else {
      process.env.MEMLAB_SESSION_RUNGS = prev;
    }
  }
});

test("a replace-mode load during a borrow stays the session's, and the borrow's cleanup leaves it alone", async () => {
  hs.clearAllSnapshots();
  const a0 = hs.setSnapshot({}, file('A0.heapsnapshot'), meta('A0'));
  const roundA = fs.mkdtempSync(path.join(dir, 'rA-'));
  const roundB = fs.mkdtempSync(path.join(dir, 'rB-'));
  const rungA = v8.writeHeapSnapshot(
    path.join(roundA, 'rung_03_c80.heapsnapshot'),
  );
  const rungB = path.join(roundB, 'rung_03_c80.heapsnapshot');
  fs.writeFileSync(rungB, 'round B');
  const user = {};
  let borrowed = null;
  await withSnapshotAt(rungA, () => {
    borrowed = hs.getCurrentHandle();
    hs.clearAllSnapshots();
    hs.setSnapshot(user, rungB, meta('rung_03_c80.heapsnapshot'));
    assert.equal(hs.getCurrentHandle(), borrowed);
  });
  const session = hs.getSessionHandle();
  assert.notEqual(session, null);
  assert.notEqual(session, borrowed);
  assert.equal(hs.getSnapshotByHandle(session), user);
  assert.equal(hs.isCachedHandle(session), false);
  assert.deepEqual(
    hs.listSnapshots().map(m => m.filePath),
    [rungB],
  );
  assert.equal(hs.findResidentByPath(rungA), null);
  assert.equal(hs.getMetadataByHandle(a0.handle), null);
  assert.equal(hs.takeActiveNotice(), null);
});

test('a borrowed rung the call made the active snapshot stays loaded after the call', async () => {
  hs.clearAllSnapshots();
  hs.setSnapshot({}, file('prev.heapsnapshot'), meta('prev'));
  const ladder = fs.mkdtempSync(path.join(dir, 'activate-'));
  const rung = v8.writeHeapSnapshot(
    path.join(ladder, 'rung_02_c20.heapsnapshot'),
  );
  let borrowed = null;
  // Without the session rung cache, a rung not kept is removed when its call ends.
  const cap = process.env.MEMLAB_SESSION_RUNGS;
  process.env.MEMLAB_SESSION_RUNGS = '0';
  try {
    await withSnapshotAt(rung, () => {
      borrowed = hs.getCurrentHandle();
      assert.equal(hs.retainOnlySnapshot(borrowed), true);
    });
  } finally {
    if (cap == null) delete process.env.MEMLAB_SESSION_RUNGS;
    else process.env.MEMLAB_SESSION_RUNGS = cap;
  }
  assert.equal(hs.getSessionHandle(), borrowed);
  assert.notEqual(hs.getMetadataByHandle(borrowed), null);
  assert.equal(hs.isCachedHandle(borrowed), false);
});

test('a load that finishes during a borrow parse stays active', async () => {
  hs.clearAllSnapshots();
  hs.setSnapshot({}, file('before.heapsnapshot'), meta('before'));
  const ladder = fs.mkdtempSync(path.join(dir, 'span-'));
  const rung = v8.writeHeapSnapshot(
    path.join(ladder, 'rung_01_c10.heapsnapshot'),
  );
  const user = {};
  const read = withSnapshotAt(rung, () => null);
  for (let i = 0; i < 2000 && !hs.isParseInFlight(rung); i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(hs.isParseInFlight(rung), true);
  const mine = hs.setSnapshot(user, file('mine-now.heapsnapshot'), meta('m'), {
    replace: false,
  });
  await read;
  assert.equal(hs.getSessionHandle(), mine.handle);
  assert.equal(hs.getSnapshotByHandle(mine.handle), user);
});

test('a borrow reads its own snapshot across a replace-mode load, and fails loudly once it is unloaded', async () => {
  hs.clearAllSnapshots();
  hs.setSnapshot({tag: 'A'}, file('A.heapsnapshot'), meta('A'));
  const r1Path = file('rung_01_c10.heapsnapshot');
  const r1 = hs.setSnapshot({tag: 'R1'}, r1Path, meta('rung_01_c10'), {
    replace: false,
  }).handle;
  hs.restoreCurrentHandle('A');
  const seen = [];
  await hs.runWithBorrowedHandle(r1, async () => {
    seen.push(hs.getSnapshot().tag);
    hs.clearAllSnapshots();
    seen.push(hs.getSnapshot().tag);
    await new Promise(resolve => setTimeout(resolve, 5));
    hs.setSnapshot({tag: 'B'}, file('B.heapsnapshot'), meta('B'));
    seen.push(hs.getSnapshot().tag, hs.getFilePath());
    assert.deepEqual(
      hs.listSnapshots().map(m => m.handle),
      ['B'],
    );
  });
  assert.deepEqual(seen, ['R1', 'R1', 'R1', r1Path]);
  assert.equal(hs.getSnapshot().tag, 'B');
  assert.equal(hs.getMetadataByHandle(r1), null);
  assert.equal(hs.isPinned(r1), false);

  const r2 = hs.setSnapshot({tag: 'R2'}, r1Path, meta('rung_01_c10'), {
    replace: false,
  }).handle;
  hs.restoreCurrentHandle('B');
  await hs.runWithBorrowedHandle(r2, async () => {
    hs.removeSnapshot(r2);
    assert.throws(() => hs.getSnapshot(), /was unloaded while the call ran/);
    assert.throws(() => hs.getFilePath(), /was unloaded while the call ran/);
  });
  assert.equal(hs.getSnapshot().tag, 'B');
});

test("a snapshot cleared while a ladder read borrows it as the session's own is freed, not made active again", async () => {
  hs.clearAllSnapshots();
  const p = file('own.heapsnapshot');
  const own = hs.setSnapshot({}, p, meta('own.heapsnapshot'));
  await withSnapshotAt(p, () => {
    assert.equal(hs.getCurrentHandle(), own.handle);
    hs.clearAllSnapshots();
  });
  assert.equal(hs.getSessionHandle(), null);
  assert.equal(hs.getMetadataByHandle(own.handle), null);
  assert.equal(hs.isPinned(own.handle), false);
});

test("a handle never names a second capture, so a saved population is refused on another round's rung", async () => {
  hs.clearAllSnapshots();
  const {resolveSavedNodeIds} = await import(
    pathToFileURL(path.join(dist, 'result-handles.js')).href
  );
  const rung = name => {
    const d = path.join(dir, name, 'snapshots');
    fs.mkdirSync(d, {recursive: true});
    const p = path.join(d, 'rung_00_c0.heapsnapshot');
    fs.writeFileSync(p, name);
    return p;
  };
  const a = hs.setSnapshot({}, rung('pop-A'), meta('rung_00_c0.heapsnapshot'));
  hs.setSavedResult('pop', [1, 2, 3], a.handle);
  hs.removeSnapshot(a.handle);
  const b = hs.setSnapshot({}, rung('pop-B'), meta('rung_00_c0.heapsnapshot'));
  assert.notEqual(b.handle, a.handle);
  assert.throws(() => resolveSavedNodeIds('pop'), /Node ids are per capture/);
  // The same capture parsed again is the same handle, and its ids still hold.
  hs.clearAllSnapshots();
  const again = hs.setSnapshot(
    {},
    path.join(dir, 'pop-A', 'snapshots', 'rung_00_c0.heapsnapshot'),
    meta('rung_00_c0.heapsnapshot'),
  );
  assert.equal(again.handle, a.handle);
  assert.deepEqual(resolveSavedNodeIds('pop'), [1, 2, 3]);
});

test('a ladder read parses a full copy instead of borrowing a LIGHT resident', async () => {
  hs.clearAllSnapshots();
  await withEnv({MEMLAB_SESSION_RUNGS: '6'}, async () => {
    const ladder = fs.mkdtempSync(path.join(dir, 'light-'));
    const p = v8.writeHeapSnapshot(
      path.join(ladder, 'rung_00_c0.heapsnapshot'),
    );
    const lightGraph = {};
    hs.setSnapshot(lightGraph, p, {
      ...meta('rung_00_c0.heapsnapshot'),
      light: true,
    });
    const read = () =>
      withSnapshotAt(p, snap => {
        let full = true;
        try {
          hs.getSnapshot();
        } catch {
          full = false;
        }
        return {snap, full};
      });
    const first = await read();
    assert.notEqual(first.snap, lightGraph);
    assert.equal(first.full, true);
    assert.ok(first.snap.nodes.get(0).retainedSize > 0);
    const again = await runWithRungStats(read);
    assert.equal(again.result.snap, first.snap);
    assert.deepEqual(again.stats, {parsed: 0, cached: 1});
    assert.deepEqual(residentFirst([p]), [0]);
    assert.equal(hs.getSnapshotByHandle(hs.getSessionHandle()), lightGraph);
  });
});

test('a result that read rungs says how many were cached', () => {
  hs.clearAllSnapshots();
  const r = withRungLine({content: [{type: 'text', text: 'done'}]}, 1, 3);
  assert.match(
    r.content[0].text,
    /^done\n\n_rungs: 3 cached \/ 1 parsed · server RSS [\d.]+ GB \(peak [\d.]+ GB\) · 0 resident \(rung cache 0\/\d+( auto)?\)_$/,
  );
  const none = {content: [{type: 'text', text: 'done'}]};
  assert.equal(withRungLine(none, 0, 0), none);
});

test('pinned rungs count against the cap, so an unpinned one is evicted', async () => {
  hs.clearAllSnapshots();
  const prev = process.env.MEMLAB_SESSION_RUNGS;
  process.env.MEMLAB_SESSION_RUNGS = '1';
  const pinned = [];
  try {
    const snap = name => v8.writeHeapSnapshot(path.join(dir, name));
    const [a, b, c] = ['pa', 'pb', 'pc'].map(n => snap(`${n}.heapsnapshot`));
    await withSnapshotAt(a, () => null);
    pinned.push(hs.findResidentByPath(a).handle);
    hs.pinHandle(pinned[0]);
    await withSnapshotAt(b, () => {
      pinned.push(hs.findResidentByPath(b).handle);
      hs.pinHandle(pinned[1]);
    });
    await withSnapshotAt(c, () => null);
    assert.equal(hs.findResidentByPath(c), null);
    for (const h of pinned) {
      assert.notEqual(hs.getMetadataByHandle(h), null);
    }
  } finally {
    for (const h of pinned) {
      hs.unpinHandle(h);
    }
    if (prev == null) {
      delete process.env.MEMLAB_SESSION_RUNGS;
    } else {
      process.env.MEMLAB_SESSION_RUNGS = prev;
    }
  }
});

const withEnv = async (vars, fn) => {
  const prev = Object.fromEntries(
    Object.keys(vars).map(k => [k, process.env[k]]),
  );
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v == null) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  }
};

test('residentFirst visits the parsed rungs first, the rest in order', () => {
  hs.clearAllSnapshots();
  const [p0, p1, p2, p3] = ['o0', 'o1', 'o2', 'o3'].map(n =>
    file(`${n}.heapsnapshot`),
  );
  const a = hs.setSnapshot({}, file('active.heapsnapshot'), meta('active'));
  for (const p of [p3, p1]) {
    const m = hs.setSnapshot({}, p, meta(path.basename(p)), {replace: false});
    hs.setCachedHandle(m.handle, true);
  }
  hs.restoreCurrentHandle(a.handle);
  assert.deepEqual(residentFirst([p0, p1, p2, p3]), [1, 3, 0, 2]);
  assert.deepEqual(residentFirst([p0, p2]), [0, 1]);
});

test('a repeated walk with a cache smaller than the ladder reuses it', async () => {
  hs.clearAllSnapshots();
  await withEnv({MEMLAB_SESSION_RUNGS: '2'}, async () => {
    const snap = name => v8.writeHeapSnapshot(path.join(dir, name));
    const rungs = ['w0', 'w1', 'w2'].map(n => snap(`${n}.heapsnapshot`));
    const walk = () =>
      runWithRungStats(() =>
        mapResidentFirst(
          rungs,
          p => p,
          p => withSnapshotAt(p, s => s.nodes.length),
        ),
      );
    const first = await walk();
    assert.deepEqual(first.stats, {parsed: 3, cached: 0});
    assert.ok(first.result.every(n => n > 0));
    const second = await walk();
    // Ladder order would evict each rung just before it is needed: 3 parsed.
    assert.deepEqual(second.stats, {parsed: 1, cached: 2});
    assert.deepEqual(second.result, first.result);
  });
});

test('a rung borrowed again inside its own borrow counts once', async () => {
  hs.clearAllSnapshots();
  const p = v8.writeHeapSnapshot(path.join(dir, 'nested.heapsnapshot'));
  const nested = () =>
    runWithRungStats(() =>
      withSnapshotAt(p, () => withSnapshotAt(p, s => s.nodes.length)),
    );
  assert.deepEqual((await nested()).stats, {parsed: 1, cached: 0});
  assert.deepEqual((await nested()).stats, {parsed: 0, cached: 1});
});

test('the cache keeps a rung while the next parse fits the headroom', async () => {
  hs.clearAllSnapshots();
  const p = v8.writeHeapSnapshot(path.join(dir, 'room.heapsnapshot'));
  await withSnapshotAt(p, () => null);
  assert.notEqual(hs.findResidentByPath(p), null);
  hs.clearAllSnapshots();
  await withEnv({MEMLAB_SESSION_RUNG_HEADROOM: '1e12'}, () =>
    withSnapshotAt(p, () => null),
  );
  assert.equal(hs.findResidentByPath(p), null);
});

test('a rung evicted during a call is named with its reason', async () => {
  hs.clearAllSnapshots();
  await withEnv({MEMLAB_SESSION_RUNGS: '1'}, async () => {
    const snap = name => v8.writeHeapSnapshot(path.join(dir, name));
    const rungs = ['e0', 'e1', 'e2'].map(n => snap(`${n}.heapsnapshot`));
    const {stats, evicted} = await runWithRungStats(async () => {
      for (const p of rungs) await withSnapshotAt(p, () => null);
    });
    assert.deepEqual(stats, {parsed: 3, cached: 0});
    assert.equal(evicted.count, 2);
    assert.deepEqual(
      evicted.recent.map(e => [e.file, e.reason]),
      [
        ['e0.heapsnapshot', 'cap'],
        ['e1.heapsnapshot', 'cap'],
      ],
    );
    assert.ok(
      perfSnapshot().evictions.some(
        e => e.file === 'e1.heapsnapshot' && e.reason === 'cap',
      ),
    );
    const r = withRungLine(
      {content: [{type: 'text', text: 'done'}]},
      stats.parsed,
      stats.cached,
      evicted,
    );
    assert.match(
      r.content[0].text,
      / · 1 resident \(rung cache 1\/1\) · evicted e0\.heapsnapshot \(cap\), e1\.heapsnapshot \(cap\)_$/,
    );
  });
});

test('the rung cache cap follows free memory unless it is fixed', async () => {
  // No rung parsed yet: nothing to size by.
  assert.equal(adaptiveRungCap([], 1e6, null), DEFAULT_SESSION_RUNGS);
  // Two 1 GB rungs held, 10 GB free: room for ten more.
  assert.equal(adaptiveRungCap([1000, 1000], 10_000, null), 12);
  // The JS heap's headroom binds before the machine's free memory.
  assert.equal(adaptiveRungCap([1000], 100_000, 3000), 4);
  assert.equal(adaptiveRungCap([100], 1e9, null), 16);
  assert.equal(adaptiveRungCap([5000], 0, 0), 2);
  assert.equal(adaptiveRungCap([5000, 5000, 5000], 100, null), 3);
  await withEnv({MEMLAB_SESSION_RUNGS: '3'}, () => {
    assert.equal(sessionRungCap(), 3);
    assert.equal(sessionRungCapFixed(), true);
  });
  await withEnv({MEMLAB_SESSION_RUNGS: ''}, () => {
    assert.equal(sessionRungCapFixed(), false);
    assert.ok(sessionRungCap() >= 2);
  });
});

test('a call that re-parses an evicted rung says so, with the cost', async () => {
  hs.clearAllSnapshots();
  await withEnv({MEMLAB_SESSION_RUNGS: '1'}, async () => {
    const snap = name => v8.writeHeapSnapshot(path.join(dir, name));
    const [a, b] = ['ra', 'rb'].map(n => snap(`${n}.heapsnapshot`));
    const first = await runWithRungStats(async () => {
      await withSnapshotAt(a, () => null);
      await withSnapshotAt(b, () => null);
    });
    assert.equal(first.reparsed.count, 0);
    const again = await runWithRungStats(() => withSnapshotAt(a, () => null));
    assert.equal(again.reparsed.count, 1);
    assert.ok(again.reparsed.ms >= 0);
    // Counted once per eviction: a's parse cleared it; b was evicted now.
    const once = await runWithRungStats(() => withSnapshotAt(a, () => null));
    assert.equal(once.reparsed.count, 0);
    // A failed parse of an evicted rung (b) keeps the marker for the retry.
    // A corrupt archive fails in the decompression, before the parser.
    fs.renameSync(b, `${b}.away`);
    fs.writeFileSync(`${b}.gz`, 'not gzip');
    await assert.rejects(runWithRungStats(() => withSnapshotAt(b, () => null)));
    fs.unlinkSync(`${b}.gz`);
    fs.renameSync(`${b}.away`, b);
    const retry = await runWithRungStats(() => withSnapshotAt(b, () => null));
    assert.equal(retry.reparsed.count, 1);
    const r = withRungLine(
      {content: [{type: 'text', text: 'done'}]},
      1,
      0,
      again.evicted,
      {count: 1, ms: 12_400},
    );
    assert.match(
      r.content[0].text,
      /rungs: 0 cached \/ 1 parsed · re-parsed 1 evicted rung\(s\) \(12s\): batch per-rung work/,
    );
    assert.equal(reparseNote({count: 0, ms: 0}), '');
  });
});

test('two concurrent readers of one rung parse it once, and `last` still resolves', async () => {
  hs.clearAllSnapshots();
  await withEnv({MEMLAB_SESSION_RUNGS: '6'}, async () => {
    const ladder = fs.mkdtempSync(path.join(dir, 'ladder-'));
    const [r0, r1, r3] = ['rung_00_c0', 'rung_01_c35', 'rung_03_c80'].map(n =>
      v8.writeHeapSnapshot(path.join(ladder, `${n}.heapsnapshot`)),
    );
    await withSnapshotAt(r0, () => null);
    await withSnapshotAt(r3, () => null);
    const read = () =>
      runWithRungStats(() =>
        withSnapshotAt(r1, async () => {
          await new Promise(resolve => setTimeout(resolve, 20));
          return hs.getCurrentHandle();
        }),
      );
    const runs = await Promise.all([read(), read()]);
    assert.deepEqual(
      runs.map(r => r.stats),
      [
        {parsed: 1, cached: 0},
        {parsed: 0, cached: 1},
      ],
    );
    assert.equal(runs[0].result, runs[1].result);
    const copies = hs
      .listSnapshots({includeCached: true})
      .filter(m => m.filePath === r1);
    assert.equal(copies.length, 1);
    assert.ok(!copies[0].handle.includes('#'), copies[0].handle);
    assert.equal(hs.resolveHandle('last'), hs.findResidentByPath(r3).handle);
    assert.equal(hs.resolveHandle('r1'), copies[0].handle);
  });
});

test("a reader waiting on another call's parse borrows a live graph, even when that call drops its copy at once", async () => {
  hs.clearAllSnapshots();
  await withEnv({MEMLAB_SESSION_RUNGS: '0'}, async () => {
    const ladder = fs.mkdtempSync(path.join(dir, 'drop-'));
    const r1 = v8.writeHeapSnapshot(
      path.join(ladder, 'rung_01_c35.heapsnapshot'),
    );
    const read = () =>
      runWithRungStats(() =>
        withSnapshotAt(r1, snapshot => {
          const handle = hs.getCurrentHandle();
          return {handle, live: hs.getSnapshotByHandle(handle) === snapshot};
        }),
      );
    const runs = await Promise.all([read(), read()]);
    assert.deepEqual(
      runs.map(r => r.result.live),
      [true, true],
    );
    assert.deepEqual(
      runs.map(r => r.stats),
      [
        {parsed: 1, cached: 0},
        {parsed: 0, cached: 1},
      ],
    );
    assert.equal(runs[0].result.handle, runs[1].result.handle);
    assert.equal(hs.isPinned(runs[0].result.handle), false);
  });
});

test('memlab_load_snapshot marks its parse in flight, so a ladder read of the file waits for it', async () => {
  hs.clearAllSnapshots();
  let shape;
  let handler;
  registerLoadSnapshot({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const ladder = fs.mkdtempSync(path.join(dir, 'load-'));
  const r1 = v8.writeHeapSnapshot(
    path.join(ladder, 'rung_01_c35.heapsnapshot'),
  );
  const load = handler(z.object(shape).parse({file_path: r1}), {});
  let inFlight = false;
  for (let i = 0; i < 2000 && !inFlight; i++) {
    await new Promise(resolve => setImmediate(resolve));
    inFlight = hs.isParseInFlight(r1);
  }
  assert.equal(inFlight, true);
  const read = await runWithRungStats(() =>
    withSnapshotAt(r1, () => hs.getCurrentHandle()),
  );
  const loaded = await load;
  assert.ok(!loaded.isError, JSON.stringify(loaded.content));
  assert.deepEqual(read.stats, {parsed: 0, cached: 1});
  assert.equal(
    hs.listSnapshots({includeCached: true}).filter(m => m.filePath === r1)
      .length,
    1,
  );
  assert.equal(hs.isParseInFlight(r1), false);
});

test("a full load waiting on a ladder read's parse pins and reuses that full copy, not a LIGHT resident", async () => {
  hs.clearAllSnapshots();
  let shape;
  let handler;
  registerLoadSnapshot({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  await withEnv({MEMLAB_SESSION_RUNGS: '0'}, async () => {
    const ladder = fs.mkdtempSync(path.join(dir, 'light-wait-'));
    const r1 = v8.writeHeapSnapshot(
      path.join(ladder, 'rung_01_c35.heapsnapshot'),
    );
    const light = hs.setSnapshot({}, r1, {
      ...meta('rung_01_c35.heapsnapshot'),
      light: true,
    }).handle;
    const read = withSnapshotAt(r1, snap => snap);
    for (let i = 0; i < 2000 && !hs.isParseInFlight(r1); i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(hs.isParseInFlight(r1), true);
    const load = handler(z.object(shape).parse({file_path: r1}), {});
    const full = await read;
    const loaded = await load;
    assert.ok(!loaded.isError, JSON.stringify(loaded.content));
    assert.match(loaded.content[0].text, /cache: \*\*hit\*\*/);
    assert.equal(hs.getSnapshotByHandle(hs.getSessionHandle()), full);
    assert.equal(hs.getMetadataByHandle(light), null);
  });
});

test('a load says whether its name is held now or named another capture earlier', async () => {
  hs.clearAllSnapshots();
  let shape;
  let handler;
  registerLoadSnapshot({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const load = async params =>
    (await handler(z.object(shape).parse(params), {})).content
      .map(c => c.text)
      .join('\n');
  const [a, b, c] = ['round-a', 'round-b', 'round-c'].map(name => {
    const d = fs.mkdtempSync(path.join(dir, `${name}-`));
    return v8.writeHeapSnapshot(path.join(d, 'rung_07_c70.heapsnapshot'));
  });
  await load({file_path: a});
  const held = await load({file_path: b, keep_previous: true});
  assert.match(
    held,
    new RegExp(
      `⚠ Handle \`rung_07_c70\` is taken by \`${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\`, so this snapshot is \`rung_07_c70#2\``,
    ),
  );
  const earlier = await load({file_path: c});
  assert.doesNotMatch(earlier, /is taken/);
  assert.match(
    earlier,
    /⚠ `rung_07_c70` named another capture earlier in this session, so this one is `rung_07_c70#3`\./,
  );
});

test('a second resident of the same file does not make `first` / `last` ambiguous', () => {
  hs.clearAllSnapshots();
  const ladder = fs.mkdtempSync(path.join(dir, 'dup-'));
  const f = n => {
    const p = path.join(ladder, `${n}.heapsnapshot`);
    fs.writeFileSync(p, 'x');
    return p;
  };
  const [a, b, c] = ['rung_00_c0', 'rung_01_c10', 'rung_02_c20'].map(f);
  hs.setSnapshot({}, a, meta('rung_00_c0.heapsnapshot'), {replace: false});
  const hb = hs.setSnapshot({}, b, meta('rung_01_c10.heapsnapshot'), {
    replace: false,
  }).handle;
  const hb2 = hs.setSnapshot({}, b, meta('rung_01_c10.heapsnapshot'), {
    replace: false,
  }).handle;
  const hc = hs.setSnapshot({}, c, meta('rung_02_c20.heapsnapshot'), {
    replace: false,
  }).handle;
  assert.notEqual(hb2, hb);
  assert.match(hb2, /^rung_01_c10#\d+$/);
  assert.equal(hs.resolveHandle('last'), hc);
  assert.equal(hs.resolveHandle('r1'), hb);
  assert.equal(hs.snapshotRefAmbiguity('last'), null);
  // Another round's rung 1 is a real second rung 1: refused, and said why.
  const other = fs.mkdtempSync(path.join(dir, 'other-'));
  const b9 = path.join(other, 'rung_01_c10.heapsnapshot');
  fs.writeFileSync(b9, 'y');
  hs.setSnapshot({}, b9, meta('rung_01_c10.heapsnapshot'), {replace: false});
  assert.equal(hs.resolveHandle('last'), null);
  assert.match(
    hs.snapshotRefAmbiguity('last'),
    /^`last` is ambiguous: rung 1 is resident from 2 files \(.*dup-.*rung_01_c10\.heapsnapshot, .*other-.*rung_01_c10\.heapsnapshot\)/,
  );
  assert.equal(hs.snapshotRefAmbiguity('r2'), null);
});

test("a compressed rung's handle and `r<N>` are the rung's, not its temp file's", async () => {
  hs.clearAllSnapshots();
  const {resolveSnapshotPath} = await import(
    pathToFileURL(path.join(dist, 'tools', 'load-snapshot.js')).href
  );
  const zlib = await import('zlib');
  const ladder = fs.mkdtempSync(path.join(dir, 'gz-'));
  const plain = v8.writeHeapSnapshot(
    path.join(ladder, 'rung_01_c35.heapsnapshot'),
  );
  fs.writeFileSync(`${plain}.gz`, zlib.gzipSync(fs.readFileSync(plain)));
  fs.unlinkSync(plain);
  const {localPath} = resolveSnapshotPath(plain);
  assert.notEqual(localPath, plain);
  await withEnv({MEMLAB_SESSION_RUNGS: '2'}, () =>
    withSnapshotAt(localPath, () => null),
  );
  const handle = hs.findResidentByPath(localPath)?.handle;
  assert.match(handle, /^rung_01_c35(#\d+)?$/);
  assert.equal(hs.resolveHandle('r1'), handle);
});

test('a resident rung compressed afterwards is reused through its decompressed copy, not parsed again', async () => {
  hs.clearAllSnapshots();
  const {resolveSnapshotPath} = await import(
    pathToFileURL(path.join(dist, 'tools', 'load-snapshot.js')).href
  );
  const zlib = await import('zlib');
  const ladder = fs.mkdtempSync(path.join(dir, 'pruned-'));
  const compress = p => {
    fs.writeFileSync(`${p}.gz`, zlib.gzipSync(fs.readFileSync(p)));
    fs.unlinkSync(p);
  };
  const [p0, p1] = ['rung_00_c0', 'rung_01_c20'].map(n => {
    const p = path.join(ladder, `${n}.heapsnapshot`);
    fs.writeFileSync(p, `capture ${n}`);
    return p;
  });
  hs.setSnapshot({}, p0, meta('rung_00_c0.heapsnapshot'), {replace: false});
  const h1 = hs.setSnapshot({}, p1, meta('rung_01_c20.heapsnapshot'), {
    replace: false,
  }).handle;
  compress(p1);
  const copy = resolveSnapshotPath(p1).localPath;
  assert.notEqual(copy, p1);
  assert.equal(hs.findResidentByPath(copy)?.handle, h1);
  const again = await runWithRungStats(() =>
    withSnapshotAt(copy, () => hs.getCurrentHandle()),
  );
  assert.equal(again.result, h1);
  assert.deepEqual(again.stats, {parsed: 0, cached: 1});
  assert.equal(hs.resolveHandle('last'), h1);
  assert.equal(hs.snapshotRefAmbiguity('last'), null);
  // Re-driven into the same directory and compressed again: another capture.
  fs.unlinkSync(`${p1}.gz`);
  fs.writeFileSync(p1, 'the capture of the re-driven round');
  compress(p1);
  assert.equal(hs.findResidentByPath(resolveSnapshotPath(p1).localPath), null);
});

test('a rung read through one decompressed copy is not the resident of a later archive of the same length', async () => {
  hs.clearAllSnapshots();
  const {resolveSnapshotPath} = await import(
    pathToFileURL(path.join(dist, 'tools', 'load-snapshot.js')).href
  );
  const zlib = await import('zlib');
  const ladder = fs.mkdtempSync(path.join(dir, 'recompressed-'));
  const rung = path.join(ladder, 'rung_02_c40.heapsnapshot');
  const archive = (text, mtime) => {
    fs.writeFileSync(`${rung}.gz`, zlib.gzipSync(text));
    fs.utimesSync(`${rung}.gz`, mtime, mtime);
  };
  archive('capture one', new Date(Date.now() - 60_000));
  const first = resolveSnapshotPath(rung).localPath;
  const h = hs.setSnapshot({}, first, meta('rung_02_c40.heapsnapshot'), {
    replace: false,
  }).handle;
  assert.equal(hs.findResidentByPath(first)?.handle, h);
  // Re-driven, the same length, and compressed again.
  archive('capture two', new Date());
  const second = resolveSnapshotPath(rung).localPath;
  assert.notEqual(second, first);
  assert.equal(hs.findResidentByPath(second), null);
});

test('the rung cache is listed where the resident snapshots are', async () => {
  hs.clearAllSnapshots();
  assert.equal(hs.cachedRungLine(), null);
  const p = file('rung_02_c20.heapsnapshot');
  const {handle} = hs.setSnapshot(
    {},
    p,
    {...meta('rung_02_c20.heapsnapshot'), totalSize: 3 << 20},
    {
      replace: false,
    },
  );
  hs.setCachedHandle(handle, true);
  hs.restoreCurrentHandle(null);
  assert.equal(hs.listSnapshots().length, 0);
  assert.equal(
    hs.cachedRungLine(),
    `1 parsed rung(s) in the rung cache (not listed above; 3 MB of heap): ${handle}`,
  );
  const {registerServerStatus} = await import(
    pathToFileURL(path.join(dist, 'tools', 'server-status.js')).href
  );
  let handler;
  registerServerStatus({
    tool: (...a) => {
      handler = a.at(-1);
    },
  });
  const text = (await handler({all: false}, {})).content
    .map(c => c.text)
    .join('\n');
  assert.match(
    text,
    /- Resident snapshots: 0\n {2}\(none loaded by memlab_load_snapshot\)/,
  );
  assert.match(
    text,
    new RegExp(
      `- 1 parsed rung\\(s\\) in the rung cache \\(not listed above; 3 MB of heap\\): ${handle}$`,
      'm',
    ),
  );
});
