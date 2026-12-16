/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {IHeapSnapshot} from '@memlab/core';
import fs from 'fs';
import os from 'os';
import path from 'path';
import v8 from 'v8';
import zlib from 'zlib';
import crypto from 'crypto';
import {execFile, execFileSync} from 'child_process';
import {isCheckpointRef, resolveCheckpointRef} from '../checkpoints.js';
import {
  SNAPSHOT_STRING_LIMIT,
  identityKeyCut,
  identityKeyText,
  stringIdentityKey,
} from '../string-identity.js';
import {callFileSizeLimit, envFileSizeLimit} from '../file-size-scope.js';
import {recordEviction, timedLoad} from '../perf-stats.js';
import {minifiedWarning} from '../minified.js';
import {z} from 'zod';
import memlabCore from '@memlab/core';
import memlabHeapAnalysis from '@memlab/heap-analysis';
const {getFullHeapFromFile} = memlabHeapAnalysis;
// `getFullHeapFromFile` = parse + `analysis.preparePathFinder`. Light mode calls
// only the parse half, so the two pieces are reached directly here. Measured on
// a 380 MB / 4.19M-node browser snapshot: parse 7.9s, preparePathFinder 9.9s.
const {utils: memlabUtils} = memlabCore;
import {
  SNAPSHOT_SUFFIX,
  setSnapshot,
  getSnapshotMetadata,
  getSessionConfig,
  setSessionConfig,
  listSnapshots,
  clearAllSnapshots,
  evictLeastRecentlyUsed,
  beginParse,
  addSnapshotAlias,
  findResidentByPath,
  isParseInFlight,
  noteDecompressedCopy,
  residentAfterParse,
  unpinHandle,
  retainOnlySnapshot,
  setCurrentSnapshot,
  resetEmittedNotes,
  shouldEmitNote,
} from '../heap-state.js';
import {
  currentProgress,
  makeProgressReporter,
  type ProgressReporter,
} from '../progress.js';
import {getRegisteredTool} from '../tool-registry.js';
import {
  INLINE_JOB_BUDGET_MS,
  predictLoadMs,
  prependNote,
  ranInlineNote,
  startJob,
} from './jobs.js';
import type {SnapshotEnv} from '../heap-state.js';
import {workerTitleFromFile} from '../realm.js';
import {detectAnonymizedStrings} from '../anonymized-snapshot.js';
import {
  formatBytes,
  formatNumber,
  truncateNodeName,
  detectAppName,
  errorResult,
  textResult,
  suggestionsSuppressed,
  envLabelOf,
} from '../utils.js';
import {
  ORIENT_MAX_NODES,
  orientationLines,
  shortNextStepMenu,
} from './orientation.js';
import {ScanTimeoutError} from '../analysis-budget.js';
import {appPriorsNote} from '../app-priors.js';
import {missingSnapshotMessage} from '../rung-select.js';
import {namedHolderPath} from '../holder-label.js';
import {beginLoad, endLoad} from '../load-history.js';

// The bucket the Nest auto-capture + the Manifold links in diffs use, so a
// bare snapshot filename resolves predictably (Feedback §7).
export const REMOTE_SNAPSHOT_SCHEME = 'manifold://'; // genericity-ok: the existing remote snapshot source
const REMOTE_SNAPSHOT_SCHEME_RE = /^manifold:\/\//; // genericity-ok: the existing remote snapshot source
export const DEFAULT_MANIFOLD_BUCKET = 'nest_server_nodejs_heap_snapshots';

// Size caps for the OOM guard. Server heap snapshots (Nest auto-capture, the
// Manifold bucket above) routinely run 550–2100 MB, so every one exceeds the
// conservative local-file default and a sweep previously had to pass
// max_file_size_mb on EVERY load call. When a snapshot is fetched from Manifold
// (a server capture, not an arbitrary local file) raise the effective cap to the
// analyzer's documented safe ceiling — larger than this reliably OOMs the parser
// — unless the caller set an explicit limit. Local files keep the tighter guard.
// (Sweep feedback round 6 §2.)
export const LOCAL_FILE_SIZE_LIMIT_MB = 900;
export const MANIFOLD_FETCH_SIZE_LIMIT_MB = 2100;

// A node/edge-count ceiling complements the file-size cap. The load computes a
// dominator tree via the Chrome-DevTools iterative fix-point algorithm, whose
// cost is ~O(passes × edges) and blows up with graph DEPTH and cycle density,
// not raw disk size — so a structurally deep snapshot only modestly larger on
// disk can take effectively forever. Worse, the whole load is one synchronous
// block the cooperative wall-clock guardrail cannot preempt, so there is no
// timeout to fall back on (P2403258184). We therefore refuse BEFORE starting the
// pass when the (cheaply peeked) node/edge counts exceed the ceiling, and warn
// above the soft threshold. File size is a poor proxy for dominator-pass cost,
// so these are separate from the MB caps. Override with max_nodes/max_edges, or
// bypass entirely with force:true (expect a long, uninterruptible load).
//
// These fixed values are FLOORS: the effective ceiling is auto-scaled UP from the
// process's configured old-space limit (see computeDefaultCeilings) and only
// falls back to these when the limit can't be read. A memory-starved server is
// therefore never less safe than before, while an 8 GB server admits the tier
// that previously required a hand-passed override on every call.
export const DEFAULT_MAX_NODES = 12_000_000;
export const DEFAULT_MAX_EDGES = 24_000_000;
export const WARN_NODE_COUNT = 2_000_000;

// Auto-scaling rates (sweep feedback: "the load ceiling is mismatched to Nest
// server snapshots"). Nest server captures are edge-dense (~4 edges/node), so the
// EDGE ceiling — not the node ceiling — is what rejected essentially the whole
// meaningful part of the 550–2100 MB band. Empirically, on a server started with
// --max-old-space-size=8192 the ~11–14M-node / ~45–49M-edge / ~1.1 GB tier loads
// cleanly in seconds-to-tens-of-seconds with no OOM, while the ~2 GB / 24M-node /
// 89M-edge tier is genuinely risky. Rather than hard-code one ceiling tuned to a
// single heap size, scale it from the process's actual old-space limit so an 8 GB
// server admits the 1.1 GB tier by default and a smaller server stays
// conservative. Rates chosen so ~8192 MB → ~13.9M nodes / ~55.7M edges (admits the
// 45–49M-edge band, still rejects the 89M-edge / 2 GB band).
export const NODES_PER_HEAP_MB = 1700;
export const EDGES_PER_HEAP_MB = 6800;

// Per-node / per-edge old-space estimate for a full load, fitted to the
// smallest --max-old-space-size each of five captures loads at (bisected,
// MB): 9.04M nodes / 19.7M edges 1,262; 7.37M / 34.2M 1,408; 9.09M / 49.9M
// 1,604; 11.95M / 67.4M 1,973; 16.1M / 44.2M 2,272. A least-squares fit is
// ~110 B/node + ~10 B/edge above the server's own baseline; these rates
// over-estimate every one of them, by 5-26%. Deliberately an OVER-estimate:
// the failure this guards against is an OOM that kills every resident
// snapshot, so erring toward "not enough headroom" is the cheap direction to
// be wrong in. File size is not used: it correlates poorly with graph cost,
// which is why the node/edge ceilings exist at all.
export const LOAD_BYTES_PER_NODE = 140;
export const LOAD_BYTES_PER_EDGE = 12;

// Share of the full-load projection charged to a light load. The parsed graph
// is mostly typed arrays outside the V8 heap; what a light load skips (the
// dominator / retained-size / shortest-path pass) is where most of the
// old-space peak comes from. Measured as the smallest --max-old-space-size that
// loads: a 16.1M-node / 44.2M-edge snapshot needed 761-1,012 MB light vs
// 2,021-2,272 MB full (ratio at most 0.50), and a 48.1M-node one needed
// 2,525-2,776 MB light vs 6,557-6,808 MB full. The old 0.85 refused a light load
// of a 2.4 GB capture at a projected 7.3 GB on an 8 GB server.
export const LIGHT_LOAD_FRACTION = 0.5;

// Fraction of remaining old-space a single load may be projected to consume
// before the guard fires. Well below 1.0 because the estimate is approximate,
// the parse allocates in bursts the GC cannot always keep up with, and analysis
// after the load needs room of its own.
export const HEADROOM_SAFETY_FRACTION = 0.8;

/**
 * How to actually raise this server's heap — and therefore the load ceilings,
 * which computeDefaultCeilings derives from the limit the process is running
 * with.
 *
 * Written once and parameterised, because the obvious phrasing is wrong in a
 * way that is easy to repeat. An explicit `--max-old-space-size` on the command
 * line OVERRIDES the same flag in NODE_OPTIONS, and the memlab plugin's
 * start.sh and bin/memlab-cli.js pass it explicitly. An operator told only to
 * set NODE_OPTIONS therefore changes nothing, restarts, and meets the
 * identical ceiling; that is what made the ceiling look like a hard property
 * of the tool rather than a configured number. bin/memlab-mcp.js is the
 * exception: it keeps a heap flag already in NODE_OPTIONS and reads
 * MEMLAB_MAX_OLD_SPACE_MB only when there is none.
 *
 * The suggested value is derived from the CURRENT limit rather than fixed at
 * 8192: telling a server already running at 8192 to restart at 8192 is exactly
 * the dead-end advice this replaces.
 */
export function raiseHeapHint(currentHeapMB: number): string {
  const doubled = currentHeapMB > 0 ? currentHeapMB * 2 : 16384;
  const target = Math.max(16384, Math.round(doubled / 1024) * 1024);
  return (
    `restart the server with a larger heap (~${formatNumber(target)} MB). ` +
    `Set MEMLAB_MAX_OLD_SPACE_MB=${target} if it is started by the memlab plugin ` +
    `or bin/memlab-cli.js — they pass --max-old-space-size explicitly, which OVERRIDES ` +
    `NODE_OPTIONS. memlab-mcp reads MEMLAB_MAX_OLD_SPACE_MB too, but keeps a ` +
    `--max-old-space-size already in NODE_OPTIONS: raise that one instead. ` +
    `If you run dist/index.js directly, set NODE_OPTIONS="--max-old-space-size=${target}". ` +
    `Raising it raises the node/edge ceiling with it.`
  );
}

/**
 * Projected additional heap (MB) a load of this graph will occupy; a light load
 * is charged {@link LIGHT_LOAD_FRACTION} of the full projection.
 */
export function estimateLoadHeapMB(
  counts: {nodeCount: number; edgeCount: number},
  light: boolean,
): number {
  const bytes =
    counts.nodeCount * LOAD_BYTES_PER_NODE +
    counts.edgeCount * LOAD_BYTES_PER_EDGE;
  return Math.round(
    (bytes / (1024 * 1024)) * (light ? LIGHT_LOAD_FRACTION : 1),
  );
}

/**
 * Old-space headroom (MB) left for a new load: the configured limit minus what
 * is already committed. Returns null when the limit can't be read, in which case
 * the caller skips the guard rather than guessing.
 */
export function getHeapHeadroomMB(): number | null {
  try {
    const s = v8.getHeapStatistics();
    const limit = s.heap_size_limit / (1024 * 1024);
    const used = s.used_heap_size / (1024 * 1024);
    if (!Number.isFinite(limit) || limit <= 0) return null;
    return Math.max(0, Math.round(limit - used));
  } catch {
    return null;
  }
}

/**
 * Configured V8 old-space limit in MB (reflects --max-old-space-size). Returns 0
 * when it can't be read, so callers fall back to the fixed floors.
 */
export function getOldSpaceLimitMB(): number {
  try {
    return Math.round(v8.getHeapStatistics().heap_size_limit / (1024 * 1024));
  } catch {
    return 0;
  }
}

/**
 * Default node/edge load ceilings, auto-scaled from the configured old-space
 * limit and floored at the historical fixed defaults so the ceiling never
 * regresses below what was previously safe. `heapLimitMB` is 0 when the limit
 * couldn't be read (ceilings then equal the fixed floors).
 */
export function computeDefaultCeilings(): {
  maxNodes: number;
  maxEdges: number;
  heapLimitMB: number;
} {
  const heapLimitMB = getOldSpaceLimitMB();
  if (heapLimitMB <= 0) {
    return {
      maxNodes: DEFAULT_MAX_NODES,
      maxEdges: DEFAULT_MAX_EDGES,
      heapLimitMB: 0,
    };
  }
  return {
    maxNodes: Math.max(
      DEFAULT_MAX_NODES,
      Math.round(heapLimitMB * NODES_PER_HEAP_MB),
    ),
    maxEdges: Math.max(
      DEFAULT_MAX_EDGES,
      Math.round(heapLimitMB * EDGES_PER_HEAP_MB),
    ),
    heapLimitMB,
  };
}

/**
 * Cheaply read `node_count` / `edge_count` from a .heapsnapshot header without
 * parsing the whole file. The V8 format begins with
 * `{"snapshot":{"meta":{…},"node_count":N,"edge_count":M,…},…}`, so both counts
 * sit within the first few KB. Reads a bounded prefix and regex-extracts them;
 * returns null when they aren't found in the prefix (caller then skips the count
 * guard rather than failing the load).
 */
export function peekSnapshotCounts(
  localPath: string,
): {nodeCount: number; edgeCount: number; extraNativeBytes: number} | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(localPath, 'r');
    const buf = Buffer.allocUnsafe(256 * 1024);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = buf.toString('utf8', 0, bytes);
    const n = head.match(/"node_count"\s*:\s*(\d+)/);
    const e = head.match(/"edge_count"\s*:\s*(\d+)/);
    if (!n || !e) return null;
    const x = head.match(/"extra_native_bytes"\s*:\s*(\d+)/);
    return {
      nodeCount: Number(n[1]),
      edgeCount: Number(e[1]),
      extraNativeBytes: x ? Number(x[1]) : 0,
    };
  } catch {
    return null;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

/**
 * Estimate the largest same-app capture (in MB) that would fit under the load
 * ceiling, from THIS snapshot's own node/edge density. Server captures of one app
 * have a roughly stable nodes-per-MB and edges-per-MB, so once a capture is
 * refused for exceeding the ceiling, `ceiling ÷ density` tells the reader what
 * file size to look for instead — turning the manual "hit ceiling → compute
 * density by hand → re-query Scuba for a smaller file" loop into one number
 * (sweep feedback round 7 §2: the guess-and-retry loop was the dominant friction).
 * Edge-density usually binds first on edge-dense Nest heaps, so we take the min of
 * the node-bound and edge-bound estimates. Returns null when it can't be computed.
 */
export function estimateMaxLoadableMB(
  counts: {nodeCount: number; edgeCount: number},
  fileSizeMB: number,
  ceilings: {maxNodes: number; maxEdges: number},
): number | null {
  if (fileSizeMB <= 0) return null;
  const nodesPerMB = counts.nodeCount / fileSizeMB;
  const edgesPerMB = counts.edgeCount / fileSizeMB;
  const byNodes = nodesPerMB > 0 ? ceilings.maxNodes / nodesPerMB : Infinity;
  const byEdges = edgesPerMB > 0 ? ceilings.maxEdges / edgesPerMB : Infinity;
  const mb = Math.min(byNodes, byEdges);
  if (!Number.isFinite(mb) || mb <= 0) return null;
  return Math.floor(mb);
}

/**
 * Resolve the effective max-file-size limit (MB). An explicit caller value always
 * wins; otherwise default by source — Manifold-fetched server snapshots get the
 * higher ceiling, local files keep the tighter guard.
 *
 * Both defaults are floors, not constants. They were sized for a 2 GB default
 * old-space; on a server started with more heap they refuse files it could
 * comfortably parse, and the refusal reads like a property of the snapshot
 * rather than of the server's configuration. A 1.13 GB local browser capture
 * on an 8 GB server is the case that matters: the guard fired, and the
 * remedy — repeat the call with an explicit max_file_size_mb — has to be
 * rediscovered every time, on every subsequent load call in the session.
 * The cap therefore scales with the configured old-space limit and never
 * drops below the historical fixed value.
 */
export const FILE_MB_PER_HEAP_MB = 0.25;

export function resolveMaxFileSizeMB(
  explicit: number | undefined,
  fetchedFromManifold: boolean,
): number {
  const chosen = explicit ?? callFileSizeLimit() ?? envFileSizeLimit();
  if (chosen != null) return chosen;
  const floor = fetchedFromManifold
    ? MANIFOLD_FETCH_SIZE_LIMIT_MB
    : LOCAL_FILE_SIZE_LIMIT_MB;
  const heapLimitMB = getOldSpaceLimitMB();
  if (heapLimitMB <= 0) return floor;
  return Math.max(floor, Math.round(heapLimitMB * FILE_MB_PER_HEAP_MB));
}

/**
 * The per-file size refusal for `p`, or null when it may be read.
 *
 * A file that is already resident is never refused: it was loaded under the
 * limit that applied then (an explicit `max_file_size_mb`, say), and reading it
 * again by path parses nothing.
 */
export function fileSizeRefusal(
  p: string,
  localPath: string,
  sizeMB: number,
  explicit: number | undefined,
  fetched: boolean,
  toolName?: string,
): string | null {
  if (findResidentByPath(localPath) != null) return null;
  const limit = resolveMaxFileSizeMB(explicit, fetched);
  if (sizeMB <= limit) return null;
  const raise = Math.ceil(sizeMB + 100);
  const how =
    toolName != null
      ? `${toolName}({max_file_size_mb: ${raise}})`
      : `max_file_size_mb: ${raise}`;
  // An explicit limit is the caller's own choice; the heap is only the remedy
  // for the default, which scales with it.
  if (
    explicit == null &&
    callFileSizeLimit() == null &&
    envFileSizeLimit() != null
  ) {
    return `${p} is ${sizeMB.toFixed(0)} MB — over MEMLAB_MAX_FILE_SIZE_MB (${limit} MB). Raise it with ${how}, or raise the env var.`;
  }
  return explicit != null || callFileSizeLimit() != null
    ? `${p} is ${sizeMB.toFixed(0)} MB — over the max_file_size_mb of ${limit} MB passed to this call. Raise it with ${how}.`
    : `${p} is ${sizeMB.toFixed(0)} MB — exceeds the ${limit} MB per-file safety limit. Raise it with ${how}, or ${raiseHeapHint(getOldSpaceLimitMB())}`;
}

/**
 * Throw the first size refusal among `paths`, before any of them is loaded.
 *
 * A loader that checks each rung as it reaches it pays for every earlier load
 * first: a six-rung ladder with an oversized last rung failed after minutes of
 * parsing. Paths that do not resolve are left for the loader to report.
 */
export function precheckFileSizes(
  paths: readonly string[],
  explicit: number | undefined,
  toolName?: string,
): void {
  for (const p of paths) {
    let r: ReturnType<typeof resolveSnapshotPath>;
    try {
      r = resolveSnapshotPath(p);
    } catch {
      continue;
    }
    if (!fs.existsSync(r.localPath)) continue;
    const sizeMB = fs.statSync(r.localPath).size / (1024 * 1024);
    const refusal = fileSizeRefusal(
      p,
      r.localPath,
      sizeMB,
      explicit,
      r.fetchedFrom != null,
      toolName,
    );
    if (refusal != null) throw new Error(refusal);
  }
}

/**
 * Resolve a `file_path` that may be a local path, a `manifold://bucket/key`
 * URL, or a bare snapshot filename to a local path, fetching from Manifold
 * into a temp dir when needed. Returns {localPath, fetchedFrom}.
 */
/**
 * Decompress `src` to `dest`, through a temp file.
 *
 * Streamed rather than `gunzipSync(readFileSync(...))`: a rung decompresses to
 * hundreds of megabytes and can pass Node's single-Buffer ceiling, at which
 * point the read that was supposed to make compression transparent throws —
 * on exactly the largest captures, the ones worth compressing. `gzip -dc`
 * writing straight to a file descriptor never materialises the whole thing in
 * this process. `zlib` stays as the fallback for a host without it.
 *
 * Temp-then-rename because the reuse test is "exists and non-empty": an
 * interrupted write would otherwise leave a truncated snapshot that every
 * later load accepts as complete.
 */
/**
 * Keep the decompressed-rung cache under a total size, oldest out first.
 *
 * These temps persist deliberately — the whole point of resolving `.gz`
 * transparently is that the second tool to open a rung does not pay the
 * decompression again. But nothing was ever removing them, so an analysis
 * over a compressed sweep left one full-size copy of every rung in tmpdir:
 * on a 40 GB sweep that is the entire saving of compressing it, given back
 * to the same disk whose pressure prompted the prune.
 *
 * LRU by mtime against a byte ceiling, not a count: rungs differ by an order
 * of magnitude in size, and a count-based cap bounds the wrong quantity.
 */
const GUNZIP_CACHE_BYTES = 8 * 1024 * 1024 * 1024;
/** How long a temp is left alone after its last use. */
const EVICT_GRACE_MS = 60 * 60 * 1000;
/**
 * Hard TTL for a decompressed rung, whatever the cache is sized at.
 *
 * These hold the captured page's contents, so "bounded in bytes" is not the
 * same guarantee as "bounded in time" — and a sweep well under the ceiling
 * used to keep them for the life of the host.
 */
const GUNZIP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * The same hard TTL for the FETCH cache, but a week rather than a day.
 *
 * The data-handling reason for a TTL applies equally; the cost of getting
 * it wrong does not. A decompressed rung is regenerated locally in seconds,
 * a Manifold download is gigabytes over the network, so an expiry short
 * enough to be tidy for one is an outage for the other.
 */
const FETCH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Its own ceiling, so the two caches are bounded separately. */
const FETCH_CACHE_BYTES = 8 * 1024 * 1024 * 1024;

/**
 * A per-user, owner-only directory for decompressed rungs.
 *
 * NOT bare `os.tmpdir()`. A heap snapshot holds the full string contents of
 * the captured page — user ids, emails, session tokens, request payloads —
 * and writing it into a world-readable directory at a name derived from the
 * source path publishes all of that to every other account on a shared
 * devserver. The directory is created 0700 and the files inside it 0600, so
 * the cache is readable only by the user who captured it.
 *
 * `chmodSync` after `mkdirSync` because the mode passed to `mkdirSync` is
 * masked by the umask, which on many hosts would leave the group bit on.
 */
let cacheRootOverride: string | null = null;

function privateCacheDir(kind: 'gunzip' | 'fetch'): string {
  const dir = path.join(privateCacheRoot(), kind);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.chmodSync(dir, 0o700);
  return dir;
}

/**
 * The owner-only root, VERIFIED rather than assumed.
 *
 * The name is predictable and `os.tmpdir()` is world-writable, so another
 * local account can create it first. `mkdirSync` is then a no-op, the
 * `chmodSync` throws EPERM out through every compressed-rung resolution —
 * and until it would have landed, snapshots are written into a directory
 * somebody else can read. Checked with `lstat` (so a symlink pointing
 * somewhere else is caught rather than followed) and, if it is not a real
 * directory we own, abandoned for a random name instead of failing the
 * load.
 */
function privateCacheRoot(): string {
  if (cacheRootOverride != null) return cacheRootOverride;
  const uid = typeof os.userInfo === 'function' ? os.userInfo().uid : -1;
  const root = path.join(os.tmpdir(), `memlab-cache-${uid}`);
  try {
    fs.mkdirSync(root, {recursive: true, mode: 0o700});
    const st = fs.lstatSync(root);
    const ours = st.isDirectory() && !st.isSymbolicLink() && st.uid === uid;
    if (ours) {
      fs.chmodSync(root, 0o700);
      return root;
    }
  } catch {
    // Fall through to the private name below.
  }
  const fallback = path.join(
    os.tmpdir(),
    `memlab-cache-${uid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  fs.mkdirSync(fallback, {recursive: true, mode: 0o700});
  fs.chmodSync(fallback, 0o700);
  process.stderr.write(
    `${root} is not a directory this user owns; using ${fallback} for the snapshot cache.\n`,
  );
  cacheRootOverride = fallback;
  return fallback;
}

/**
 * The rung file name a local path stands for: a decompressed `.gz` rung's
 * temp file (`<hash>-rung_01_c35.heapsnapshot`) stands for
 * `rung_01_c35.heapsnapshot`, so its handle and `r<N>` alias are the rung's.
 */
export function rungFileNameOf(localPath: string): string {
  const base = path.basename(localPath);
  return path.basename(path.dirname(localPath)) === 'gunzip' &&
    path
      .dirname(path.dirname(localPath))
      .startsWith(path.join(os.tmpdir(), 'memlab-cache-'))
    ? base.replace(/^[0-9a-f]{16}-/, '')
    : base;
}

/** Decompressed rungs — regenerable from the local `.gz` they came from. */
function gunzipCacheDir(): string {
  return privateCacheDir('gunzip');
}

/**
 * Manifold downloads — a SEPARATE directory, with its own longer TTL.
 *
 * Both hold the same kind of data and both need the owner-only root, but
 * they cost very different amounts to refill: a decompressed rung is one
 * local `gzip -d` away, while a fetched one is a multi-gigabyte download.
 * Sharing one directory put them under one 24-hour TTL and turned a cache
 * sweep into a re-download of the whole sweep.
 */
function fetchCacheDir(): string {
  return privateCacheDir('fetch');
}

function evictOldGunzipTemps(keep: string): void {
  evictCache(gunzipCacheDir(), keep, GUNZIP_MAX_AGE_MS, GUNZIP_CACHE_BYTES);
  // Swept on the same pass so the fetch cache is not the one place a
  // plaintext snapshot lives forever — just on its own clock, and against
  // its own ceiling. Sharing the decompress ceiling meant the two caches
  // were each measured as if they were the only one, so the pair could sit
  // at twice the bound while each looked compliant.
  evictCache(fetchCacheDir(), keep, FETCH_MAX_AGE_MS, FETCH_CACHE_BYTES);
}

function evictCache(
  dir: string,
  keep: string,
  maxAgeMs: number,
  ceilingBytes: number,
): void {
  try {
    // Only temps nothing has touched for a while. These are shared across
    // every memlab process on the host, and a size-only rule will happily
    // unlink the rung ANOTHER server is mid-analysis on — turning a disk
    // tidy-up into a corrupted read somewhere else. A file older than the
    // grace period is one no live analysis is still opening.
    const cutoff = Date.now() - EVICT_GRACE_MS;
    // NO name filter. `memlab-gunzip-<uid>` names the DIRECTORY; the files
    // inside are `<hash>-<basename>`, `memlab-<basename>` for a Manifold
    // fetch, and `<dest>.tmp.<random>` mid-write — none of which start with
    // that prefix, so the filter matched nothing and not one byte was ever
    // evicted. Full-size plaintext heap snapshots then accumulated with no
    // effective TTL. This directory is created by and used only by this
    // cache, so everything in it is a cache entry by construction.
    const entries = fs
      .readdirSync(dir)
      .map(e => path.join(dir, e))
      .filter(p => p !== keep)
      .map(p => {
        // Per ENTRY. Another memlab process evicting the same shared cache
        // between this `readdir` and this `stat` is the ordinary case, not
        // a rare one, and one ENOENT used to abort the whole pass — so the
        // cache stopped being swept exactly when two runs were active and
        // it was growing fastest.
        try {
          const st = fs.statSync(p);
          return {path: p, size: st.size, mtimeMs: st.mtimeMs};
        } catch {
          return null;
        }
      })
      .filter(
        (e): e is {path: string; size: number; mtimeMs: number} => e != null,
      )
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const drop = (p: string): void => {
      try {
        fs.unlinkSync(p);
      } catch {
        // In use by another process, or already gone.
      }
    };
    // An absolute TTL, independent of the size ceiling. Under 8 GB nothing
    // aged out at all, so a single decompressed rung sat in the cache
    // indefinitely — and these files are full-size plaintext heap
    // snapshots, which carry whatever the captured page held. A ceiling
    // bounds disk; only a TTL bounds how long the contents live.
    const expired = Date.now() - maxAgeMs;
    const live = entries.filter(e => {
      if (e.mtimeMs <= expired) {
        drop(e.path);
        return false;
      }
      return true;
    });
    // The ceiling is a TARGET, not a guarantee: an entry inside the grace
    // window is skipped even when the cache is over, because unlinking a
    // rung another process is mid-analysis on trades a disk problem for a
    // corrupted read. A cache entirely of fresh entries therefore stays
    // over the ceiling until they age past the grace period — which is the
    // intended trade, and the TTL above still bounds it in the end.
    let used = 0;
    for (const e of live) {
      used += e.size;
      if (used <= ceilingBytes) continue;
      if (e.mtimeMs > cutoff) continue;
      drop(e.path);
    }
  } catch {
    // tmpdir unreadable; a missed eviction is not worth failing a load over.
  }
}

function gunzipToFile(src: string, dest: string): void {
  // RANDOM, not the pid. A predictable staging path in a shared directory
  // can be pre-created by another local user as a symlink, which redirects
  // where the decompressed snapshot lands. `wx` then refuses to open an
  // existing path at all, so a pre-created name fails the write instead of
  // being followed, and 0600 keeps the contents owner-only.
  const tmp = `${dest}.tmp.${crypto.randomBytes(9).toString('hex')}`;
  try {
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        execFileSync('gzip', ['-dc', src], {stdio: ['ignore', fd, 'inherit']});
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Same as the compress side: the first `openSync` created `tmp`, so
      // the `wx` below would fail EEXIST and this fallback — the only
      // path on a host without `gzip` — could never run.
      try {
        fs.unlinkSync(tmp);
      } catch {
        // Never created.
      }
      // `wx` here too, matching the primary path. `writeFileSync` with a
      // mode truncates an existing path and follows a symlink to it, so
      // the exclusive-create guarantee was lost on exactly the host where
      // `gzip` is missing and nobody is watching.
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(
          fd,
          zlib.gunzipSync(fs.readFileSync(src), {
            // The default 256 MB output cap would reject exactly the files
            // worth compressing.
            maxOutputLength: 8 * 1024 * 1024 * 1024,
          }),
        );
      } finally {
        fs.closeSync(fd);
      }
    }
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, dest);
  } catch (e) {
    // Both paths failed — a truncated or corrupt archive. Without this the
    // partial temp file is orphaned in tmpdir at close to the full size of
    // the rung, on the disk whose pressure is why the rung was compressed.
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Never created, or already gone.
    }
    throw e;
  }
}

/** The rung a `<rung>.heapsnapshot.gz` path names, or null for any other path. */
function gzSpellingOf(asLocal: string): string | null {
  if (!/\.gz$/i.test(asLocal)) return null;
  const plain = asLocal.slice(0, -3);
  return SNAPSHOT_SUFFIX.test(plain) && fs.existsSync(asLocal) ? plain : null;
}

/**
 * The remote snapshot store key a remote URL or a bare snapshot filename
 * names (`bucket/key`), or null for anything else.
 */
export function remoteKeyOf(filePath: string): string | null {
  let key: string | null = null;
  if (filePath.startsWith(REMOTE_SNAPSHOT_SCHEME)) {
    key = filePath.slice(REMOTE_SNAPSHOT_SCHEME.length);
  } else if (!filePath.includes('/') && SNAPSHOT_SUFFIX.test(filePath)) {
    // Bare snapshot filename → resolve against the default bucket's flat/ tree.
    key = `${DEFAULT_MANIFOLD_BUCKET}/flat/${filePath}`;
  }
  if (!key) return null;
  // A key must be bucket/key; if only a key was given, prefix the bucket.
  return key.includes('/') ? key : `${DEFAULT_MANIFOLD_BUCKET}/${key}`;
}

/** Where a fetch of `key` from the remote snapshot store is kept. */
function fetchedCopyPath(key: string): string {
  return path.join(
    fetchCacheDir(),
    `memlab-${path.basename(key).replace(/[^A-Za-z0-9._-]/g, '_')}`,
  );
}

/** A fetched copy of `key` already on this host, or null. */
export function cachedRemoteCopy(key: string): string | null {
  const dest = fetchedCopyPath(key);
  try {
    return fs.statSync(dest).size > 0 ? dest : null;
  } catch {
    return null;
  }
}

export type RemoteExists =
  {state: 'exists'} | {state: 'missing'} | {state: 'unknown'; error: string};

type RemoteExistsChecker = (key: string) => Promise<RemoteExists>;

/** Ask the remote snapshot store whether `key` exists, without fetching it. */
const storeExists: RemoteExistsChecker = key =>
  new Promise(resolve => {
    execFile(
      'manifold', // genericity-ok: existing manifold:// snapshot source, moved
      ['exists', key],
      {encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024},
      (err, stdout, stderr) => {
        const out = `${String(stdout ?? '')}\n${String(stderr ?? '')}`;
        if (/DOES NOT EXIST/.test(out)) return resolve({state: 'missing'});
        if (err == null) return resolve({state: 'exists'});
        const line =
          String(stderr ?? err.message)
            .split('\n')
            .filter(l => l.trim() !== '')
            .pop() ?? err.message;
        resolve({state: 'unknown', error: line.slice(0, 160)});
      },
    );
  });

let remoteExists: RemoteExistsChecker = storeExists;

/** Replace the remote existence check (tests); null restores it. */
export function setRemoteExistsChecker(fn: RemoteExistsChecker | null): void {
  remoteExists = fn ?? storeExists;
}

export function checkRemoteSnapshot(key: string): Promise<RemoteExists> {
  return remoteExists(key);
}

/** Where an async load finds the reporter of the job it runs in. */
const LOAD_JOB = Symbol('memlab_load_snapshot job');

/** The `extra` of a load run as a job, carrying the job's reporter. */
export function loadJobExtra(
  jobExtra: object,
  reporter: ProgressReporter,
): object {
  return {...jobExtra, [LOAD_JOB]: reporter};
}

function jobReporterOf(extra: unknown): ProgressReporter | null {
  return extra != null && typeof extra === 'object'
    ? ((extra as {[LOAD_JOB]?: ProgressReporter})[LOAD_JOB] ?? null)
    : null;
}

/** The stage a job status poll names for each load phase. */
function loadStage(step: number, light: boolean): string | null {
  switch (step) {
    case 1:
      return 'resolve / fetch';
    case 2:
      return 'guards';
    case 3:
      return light ? 'parse' : 'parse + dominator pass';
    case 5:
      return 'index';
    case 6:
      return 'diagnose';
    default:
      return null;
  }
}

/** `base`, also naming each phase's stage to the job the load runs in. */
function withJobStages(
  base: ProgressReporter,
  extra: unknown,
  light: boolean,
): ProgressReporter {
  const job = jobReporterOf(extra);
  if (job?.stage == null) return base;
  return {
    ...base,
    phase(step: number, total: number, message: string): void {
      base.phase(step, total, message);
      const label = loadStage(step, light);
      if (label != null) job.stage?.(label);
    },
  };
}

export function resolveSnapshotPath(filePath: string): {
  localPath: string;
  fetchedFrom: string | null;
  /**
   * Where a sidecar index for this rung lives.
   *
   * Usually `localPath`, but NOT when the rung was served by decompressing a
   * `.gz`: there `localPath` is a temp file whose name and mtime say nothing,
   * and the sidecar belongs beside the archive it came from. Without this a
   * compressed round silently loses its cache and re-parses every rung.
   */
  sidecarBase: string;
} {
  if (isCheckpointRef(filePath)) {
    filePath = resolveCheckpointRef(filePath).path;
  }
  // `<rung>.heapsnapshot.gz` names the rung `<rung>.heapsnapshot`: served
  // below from the plain file, else decompressed, so both spellings resolve
  // to one local file (and one resident graph). The archive itself is not a
  // heap snapshot the parser can read.
  const asLocal =
    gzSpellingOf(path.resolve(filePath)) ?? path.resolve(filePath);
  // Already a local file? Use it directly.
  if (!filePath.startsWith('manifold://') && fs.existsSync(asLocal)) {
    return {localPath: asLocal, fetchedFrom: null, sidecarBase: asLocal};
  }

  // A rung that was COMPRESSED to reclaim disk (see `memlab_prune_run`) is
  // still a rung. Resolving `<path>.gz` transparently is what makes
  // compression a safe default instead of a one-way door: a 40 GB sweep
  // shrinks ~5-10x and every tool keeps working, paying one decompression the
  // first time a compressed rung is opened.
  if (!filePath.startsWith('manifold://') && fs.existsSync(`${asLocal}.gz`)) {
    // Keyed on the FULL path, not the basename. Every round names its rungs
    // the same way (`rung_00_c000.heapsnapshot`), so a basename-only temp
    // file makes two rounds share one decompressed snapshot and silently
    // serves one round's heap as the other's.
    // The ARCHIVE's identity, not just the rung path. Keying on the path
    // alone and testing freshness with `dest.mtime >= gz.mtime` loses on a
    // coarse-mtime filesystem: an in-place recompress (a re-drive, a prune
    // re-run) whose new `.gz` lands in the same 1-second tick passes the
    // test, and one capture's heap is then served under the other's name.
    // Folding the archive's size and mtime into the key makes that a cache
    // MISS instead of a wrong hit.
    let gzStat: fs.Stats | null = null;
    try {
      gzStat = fs.statSync(`${asLocal}.gz`);
    } catch {
      gzStat = null;
    }
    const dest = path.join(
      gunzipCacheDir(),
      `${crypto
        .createHash('sha256')
        .update(
          `${asLocal}\u0000${gzStat?.size ?? 0}\u0000${Math.round(gzStat?.mtimeMs ?? 0)}`,
        )
        .digest('hex')
        .slice(
          0,
          16,
        )}-${path.basename(asLocal).replace(/[^A-Za-z0-9._-]/g, '_')}`,
    );
    // Reused only when it is non-empty AND no older than the archive. The
    // temp name is keyed on the PATH, and a rung recompressed in place — a
    // re-drive of the same round, a prune re-run — keeps that path while
    // changing its content, so an mtime-blind reuse serves the previous
    // capture's heap under the current capture's name.
    const gzPath = `${asLocal}.gz`;
    // Existence and non-emptiness only. The archive's size and mtime are
    // already folded into `dest`, so a recompressed `.gz` resolves to a
    // DIFFERENT temp name and cannot collide with this one — which is a
    // stronger guarantee than the mtime comparison this replaces, and does
    // not depend on the filesystem's timestamp resolution.
    let fresh = false;
    try {
      fresh = fs.statSync(dest).size > 0;
    } catch {
      fresh = false;
    }
    // Eviction runs on EVERY resolution, not only when a decompression
    // happens. Reusing a fresh temp is the common case on a compressed
    // sweep, and gating the sweep on the miss path meant the cache was
    // trimmed exactly when it was already growing and never once it had
    // stopped — so a long analysis over already-warm temps kept the whole
    // decompressed ladder on disk indefinitely.
    evictOldGunzipTemps(dest);
    if (!fresh) {
      process.stderr.write(`Decompressing ${gzPath} → ${dest}…\n`);
      gunzipToFile(gzPath, dest);
    }
    noteDecompressedCopy(dest, asLocal);
    return {localPath: dest, fetchedFrom: null, sidecarBase: asLocal};
  }

  const manifoldKey = remoteKeyOf(filePath); // genericity-ok: existing manifold:// snapshot source, moved
  if (!manifoldKey) {
    // Nothing we can fetch; let the caller report "file not found".
    return {localPath: asLocal, fetchedFrom: null, sidecarBase: asLocal};
  }

  // The FETCH directory: same owner-only root, different retention, because
  // re-downloading is expensive where re-decompressing is not.
  const dest = fetchedCopyPath(manifoldKey); // genericity-ok: existing manifold:// snapshot source, moved

  // Reuse an already-downloaded copy. The temp name is derived from the unique
  // Manifold key, so a non-empty file here IS this object. This makes a RETRY
  // after a size-limit rejection succeed (the prior attempt fully downloaded
  // before the size check ran) instead of failing with "Local object exists",
  // and avoids re-downloading multi-GB snapshots (feedback §A.1).
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    process.stderr.write(`Reusing already-downloaded ${dest}\n`);
    return {localPath: dest, fetchedFrom: manifoldKey, sidecarBase: dest};
  }

  process.stderr.write(`Fetching ${manifoldKey} from Manifold → ${dest}…\n`);
  try {
    // --overwrite_local_path so a stale/empty/partial leftover never blocks the
    // fetch (the cause of the "Local object exists" retry failure).
    execFileSync(
      'manifold',
      ['get', '--overwrite_local_path', manifoldKey, dest],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: 5 * 60 * 1000,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Friendlier message for a missing object (feedback §E.18) — the raw
    // StorageException is opaque about WHY a path isn't found.
    if (/not found|does not map|StorageException/i.test(msg)) {
      throw new Error(
        `Snapshot not found in Manifold at "${manifoldKey}". ` +
          `It may never have been uploaded (OnDemand-host captures often aren't), ` +
          `or the name/path is wrong. Available mounts: flat/, nodes/, tree/. ` +
          `List an app's snapshots with: ` +
          `manifold ls ${DEFAULT_MANIFOLD_BUCKET}/flat | grep <app-name>\n\n` +
          `Underlying error: ${msg}`,
      );
    }
    throw err;
  }
  return {localPath: dest, fetchedFrom: manifoldKey, sidecarBase: dest};
}

interface LargestObjInfo {
  id: number;
  name: string;
  size: number;
  type: string;
}

function findLargestObject(snapshot: IHeapSnapshot): LargestObjInfo | null {
  let best: LargestObjInfo | null = null;
  snapshot.nodes.forEach(node => {
    if (node.id <= 3) return;
    if (
      node.type === 'object' ||
      node.type === 'closure' ||
      node.type === 'regexp'
    ) {
      if (!best || node.retainedSize > best.size) {
        best = {
          id: node.id,
          name: node.name,
          size: node.retainedSize,
          type: node.type,
        };
      }
    }
  });
  return best;
}

// Nest auto-capture filenames embed the capture time as an epoch (ms or s).
// Surfacing it lets the agent check whether a candidate leak was likely already
// fixed since the snapshot was taken — the dominant outcome when sweeping a
// backlog of old snapshots (Feedback round 5 §12).
export function extractCaptureTime(fileName: string): Date | null {
  const msMatch = fileName.match(/(?<!\d)(1\d{12})(?!\d)/);
  const sMatch = fileName.match(/(?<!\d)(1\d{9})(?!\d)/);
  let ms: number | null = null;
  if (msMatch) ms = Number(msMatch[1]);
  else if (sMatch) ms = Number(sMatch[1]) * 1000;
  if (ms == null) return null;
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  if (year < 2020 || year > 2035) return null;
  return d;
}

export function detectEnv(snapshot: IHeapSnapshot): {
  env: SnapshotEnv;
  workerKind: string | null;
} {
  let hasWindow = false;
  let hasModule = false;
  let workerKind: string | null = null;
  snapshot.nodes.forEach(node => {
    if (node.type === 'object' && node.name.startsWith('Window ')) {
      hasWindow = true;
      return false;
    }
    // A worker has no Window; its global proxy is named after its scope
    // class. Without this a worker read as Node.js (it can hold a `Module`)
    // or Unknown, and browser heuristics were switched off for it.
    if (workerKind == null) {
      const m = /^(Dedicated|Service|Shared)WorkerGlobalScope \/ /.exec(
        node.name,
      );
      if (m != null) workerKind = `${m[1].toLowerCase()} worker`;
    }
    if (node.name === 'Module' && node.type === 'object') hasModule = true;
  });
  if (hasWindow) return {env: 'browser', workerKind: null};
  if (workerKind != null) return {env: 'browser', workerKind};
  return {env: hasModule ? 'node' : 'unknown', workerKind: null};
}

/**
 * Standing observations about the APP, as distinct from this capture.
 *
 * The duplicated-string list and the high-instance-count list are properties
 * of the application: they print identically on the first load and on the
 * fortieth. Measured on a sweep that loaded the same app ~40 times, that is
 * six lines of `"1048397182_longtail" duplicated 3,204 times` per load,
 * useful exactly once. Per-CAPTURE observations — an anonymised snapshot, a
 * >1 MB string, one object retaining a third of the heap — still print every
 * time, because those can differ between rungs and change how a number is
 * read.
 *
 * Scoped to the APP, not to the session.
 *
 * A single session-wide key suppressed a DIFFERENT application's notes: load
 * app A, then load app B (which `keep_previous` exists to support) and B's
 * own duplicated-string and high-instance-count values are replaced by
 * "shown on the first load only" — values that were never shown at all.
 *
 * The app name when the snapshot reveals one; otherwise the directory of
 * the path the CALLER named, which distinguishes two rounds of two apps and
 * groups the rungs of one round.
 *
 * `sourcePath`, never the resolved local path. A Manifold fetch and a `.gz`
 * rung both resolve into one shared temp directory, so keying on the
 * resolved path collapsed every such load to a single key — and then app B's
 * never-shown notes were suppressed as "shown on the first load only"
 * because app A had loaded a compressed rung earlier. That is exactly the
 * cross-app suppression this scoping exists to prevent, reintroduced by the
 * one input that does not survive resolution. Browser heaps have no
 * `/apps/<name>/` segment for `detectAppName`, so they take this path.
 */
function standingNoteKey(snapshot: IHeapSnapshot, sourcePath: string): string {
  const app = detectAppName(snapshot);
  // NAMESPACED. Both halves shared one `app-shape:` prefix, so a Node app
  // called `foo` and a browser heap whose fallback directory is also `foo`
  // produced the same key — one suppressing the other's never-shown notes,
  // which is the cross-app suppression this scoping exists to prevent.
  if (app != null) return `load-snapshot:app-shape:app:${app}`;
  // No app name. The directory groups a round's rungs, which is what is
  // wanted — but only when it is a real, specific one. A bare filename has
  // a dirname of `.` and every `manifold://bucket/flat/x` shares one
  // pseudo-directory, so those collapse every capture on the host into a
  // single key and suppress one app's notes because another was loaded
  // first. Fall back to the whole path there: showing a ladder's notes per
  // rung is noise, showing the wrong app's nothing is a wrong answer.
  const dir = path.dirname(sourcePath);
  // ANY `manifold://` directory is non-specific, not just `flat/`. The
  // bucket exposes `flat/`, `nodes/` and `tree/` mounts, so two apps
  // fetched through the same mount shared one key and one app's
  // never-shown notes were suppressed as already seen.
  const specific =
    dir !== '.' && dir !== '/' && !sourcePath.startsWith('manifold://');
  return `load-snapshot:app-shape:path:${specific ? dir : sourcePath}`;
}

export function quickDiagnosis(
  snapshot: IHeapSnapshot,
  totalSelfSize: number,
  light = false,
): {warnings: string[]; standing: string[]; standingKinds: Set<string>} {
  const warnings: string[] = [];
  // Recorded as the notes are BUILT. The alternative — re-reading the
  // rendered strings to guess what they were — needs a regex per category
  // that tracks the exact wording, and the one written for instance counts
  // looked for `x<digits>` when the notes render `<digits>×`, so it both
  // missed its own category and matched an unrelated string value.
  const standingKinds = new Set<string>();
  // Always COMPUTED, never conditionally skipped. Whether they are printed
  // is the caller's decision, and it has to be made from the notes
  // themselves: marking the key emitted before knowing there were any meant
  // a load with nothing to say consumed the one chance to say it, and the
  // next load — which did have notes — printed the placeholder instead.
  const standing: string[] = [];

  const largeStrings: {id: number; name: string; size: number}[] = [];
  const stringCounts = new Map<string, number>();
  const classCounts = new Map<string, number>();

  snapshot.nodes.forEach(node => {
    if (node.id <= 3) return;

    if (node.type === 'string' && node.self_size >= 1024 * 1024) {
      largeStrings.push({id: node.id, name: node.name, size: node.self_size});
    }

    // Count flat-string duplication only. Sliced strings (type 'sliced
    // string') share a parent's storage, so they aren't independent dupes.
    // Keyed on the whole value (plus the size of a name cut at 1,024 chars),
    // never a prefix: a shared prefix is not a copy.
    if (node.type === 'string') {
      const key = stringIdentityKey(node);
      stringCounts.set(key, (stringCounts.get(key) ?? 0) + 1);
    }

    if (node.type !== 'hidden' && node.type !== 'array') {
      classCounts.set(node.name, (classCounts.get(node.name) ?? 0) + 1);
    }
  });

  if (largeStrings.length > 0) {
    const totalSize = largeStrings.reduce((s, n) => s + n.size, 0);
    warnings.push(
      `⚠ ${largeStrings.length} string(s) > 1 MB (${formatBytes(totalSize)} total) — possible unbounded data retention`,
    );
  }

  // Suppress noise: tiny or purely-numeric/SMI-like strings duplicate heavily
  // but carry no signal (e.g. "5" ×3,372, "0" ×2,733). Require some length and
  // non-numeric content to be worth flagging.
  const isNoisyDupKey = (s: string): boolean =>
    s.length < 8 || /^[\s\d.,:+-]*$/.test(s);
  // On an anonymised capture every string of a given length collapses to the
  // same value, so this list reports the anonymiser rather than the app — and
  // it is the first thing printed, before any tool has had a chance to warn.
  const anonymized = detectAnonymizedStrings(snapshot).anonymized;
  if (anonymized) {
    warnings.push(
      '⚠ Strings look ANONYMISED (content replaced, length preserved) — duplicate-string counts are collapsed by the anonymiser and are not app figures. Duplication/interning output is suppressed here and banner-flagged in the string tools.',
    );
  } else {
    const highDups = [...stringCounts.entries()]
      .filter(
        ([key, count]) => count >= 1000 && !isNoisyDupKey(identityKeyText(key)),
      )
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3);
    for (const [key, count] of highDups) {
      const val = identityKeyText(key);
      const display = val.length > 40 ? val.slice(0, 40) + '…' : val;
      const cut = identityKeyCut(key);
      standing.push(
        `⚠ "${display}" duplicated ${formatNumber(count)} times${cut != null ? ` (same ~${formatNumber(cut.fullLength)}-char length and first ${formatNumber(SNAPSHOT_STRING_LIMIT)} chars; the rest is not in the snapshot)` : ''}`,
      );
      standingKinds.add('duplicated strings');
    }
  }

  // Skipped on a light load: `findLargestObject` ranks by retainedSize, which
  // is uncomputed there — every candidate would read 0 and the "retains N% of
  // heap" line would be fiction.
  const largest = light ? null : findLargestObject(snapshot);
  if (largest && totalSelfSize > 0) {
    const pct = ((largest.size / totalSelfSize) * 100).toFixed(0);
    if (largest.size >= totalSelfSize * 0.3) {
      // A minified class name (`c`) says nothing; the Map key or property
      // it hangs off on its shortest path usually names the cache.
      const node = snapshot.getNodeById(largest.id);
      const held = node != null ? namedHolderPath(node) : null;
      warnings.push(
        `⚠ @${largest.id} ${truncateNodeName(largest.name, largest.type, largest.size, 40)} (${largest.type}) retains ${formatBytes(largest.size)} (${pct}% of heap)` +
          (held != null ? `, held via ${held}` : ''),
      );
    }
  }

  const anomalous = [...classCounts.entries()]
    .filter(([, count]) => count >= 10000)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  for (const [name, count] of anomalous) {
    standing.push(`⚠ ${formatNumber(count)}× \`${name}\` instances`);
    standingKinds.add('high instance counts');
  }

  return {warnings, standing, standingKinds};
}

/**
 * True once the menu has been emitted in this PROCESS.
 *
 * The menu is ~20 lines of orientation aimed at "I don't know what I'm looking
 * at", which is true of the first load of a session and of no load after it. It
 * was emitted unconditionally, so a four-rung batch paid for it four times —
 * and in CLI mode (`memlab-cli.js script`), where snapshots are not resident
 * across invocations, an investigation reloads constantly and pays it every
 * time. Measured on a real batch: ~120 lines of menu before any content.
 *
 * Process-scoped rather than session-scoped on purpose: it is the cheapest
 * scope that is definitely right. A fresh server process is a fresh operator
 * for this purpose.
 */
let menuEmitted = false;
let orientationEmitted = false;

// Loads run one at a time, in the order they arrive. Two loads issued in one
// message used to interleave: a replace-mode load that finished second evicted
// the snapshot the other had just made resident, and both replies still said
// "Loaded", so the next diff failed with "must be resident".
let loadQueue: Promise<void> = Promise.resolve();
function acquireLoadLock(): Promise<() => void> {
  let release!: () => void;
  const next = new Promise<void>(resolve => {
    release = resolve;
  });
  const prior = loadQueue;
  loadQueue = prior.then(() => next);
  return prior.then(() => release);
}

// When each resident handle was loaded, so a replace-mode load can say that it
// evicted a snapshot another call loaded moments ago.
const loadedAtMs = new Map<string, number>();
const RECENT_LOAD_MS = 120_000;

function recentEvictionNote(keepHandle: string | null): string | null {
  const now = Date.now();
  const recent = listSnapshots().filter(m => {
    const at = loadedAtMs.get(m.handle);
    return m.handle !== keepHandle && at != null && now - at < RECENT_LOAD_MS;
  });
  if (recent.length === 0) return null;
  return `⚠ This replace-mode load unloaded ${recent
    .map(
      m =>
        `\`${m.handle}\` (loaded ${Math.round((now - (loadedAtMs.get(m.handle) ?? now)) / 1000)} s ago)`,
    )
    .join(
      ', ',
    )}. If a parallel call loaded it to compare against, reload it with \`keep_previous: true\`.`;
}

function residentLine(currentHandle: string): string {
  const all = listSnapshots();
  return `Resident now (${all.length}): ${all
    .map(
      m =>
        `${m.handle === currentHandle ? '→ ' : ''}${m.handle} (${formatBytes(m.totalSize)})`,
    )
    .join(', ')}.`;
}

/**
 * With two or more captures resident, the first growth question is "which
 * collections grew", and `memlab_collection_diff` answers it without being told
 * any names. In an A/B study on 9 real snapshots it was called in 0 of 20
 * with-memlab runs; the agents diffed by class instead, and missed growing
 * module Maps and trace buffers that it lists in one 30-second call on the
 * same ladder.
 */
function collectionDiffHint(): string | null {
  const all = listSnapshots();
  if (all.length < 2) return null;
  const paths = JSON.stringify(all.map(m => m.filePath));
  return `With ${all.length} snapshots resident, start growth discovery with \`memlab_collection_diff({paths: ${paths}})\` (order them oldest first): every Map/Set/Array that grew, named by owner.`;
}

/** See `menuEmitted`; same reasoning, for the load-cost calibration note. */
let loadCostNoteEmitted = false;

/**
 * What to call next, indexed by the QUESTION rather than by tool.
 *
 * The old trailer always pointed at `quick_diagnosis` / `auto_investigate`
 * regardless of why the snapshot was loaded, which is right for "I don't know
 * what I'm looking at" and wrong for every other case. Measured effect of the
 * generic version: over one long investigation 28 of the server's tools were
 * used and the rest never were, including several that answer a stated question
 * in a single call. Naming the question is what makes the right tool findable
 * at the only moment the caller is guaranteed to be reading.
 */
function nextStepMenu(): string[] {
  return [
    '**What do you want to know?**',
    '- _Every first-pass lead in one call?_ → `memlab_sweep` (top retained with holder, dead collections, string families, framework buffers, async; ladder growth with `paths`)',
    '- _What is this heap made of?_ → `memlab_app_heap` (application data vs bundle source vs V8 machinery — run it before trusting any percentage)',
    '- _Anything obviously wrong?_ → `memlab_quick_diagnosis`, then `memlab_auto_investigate` for the deep dive',
    '- _Is X a leak?_ → `memlab_hypothesis`',
    '- _Who owns the growth?_ → `memlab_explain_delta` (needs a baseline loaded with `keep_previous:true`)',
    '- _What grew across the ladder?_ → `memlab_collection_diff` first (every Map/Set/Array that grew, named by owner, no names needed), then `memlab_leak_report` / `memlab_sequence_analysis`',
    // The five questions below are the ones people hand-write evals for. Each
    // has had a dedicated tool for some time and each was still being answered
    // by hand in a measured session, because nothing in the analysis path ever
    // points at the catalogue: the flow starts at `leak_report` and the recipe
    // names ~8 tools out of ~85. A pointer that only exists in a reference file
    // is too weak to compete with just writing the eval.
    '- _What is the rate of X, where X is MY population?_ → `memlab_ladder_probe` (any eval-expressible count across a ladder, with slope + r²) — not `memlab_eval` per rung',
    '- _Did the detached/listener census change end to end?_ → `memlab_census_diff` (per-class, both rungs, one call)',
    '- _How much of this is not the app?_ → `memlab_artifact_budget` (app vs bundle vs code vs dev vs JIT, and `app_delta` against a baseline)',
    '- _How many listener records, by event or callback?_ → `memlab_event_registry`',
    '- _Did this population change between two snapshots?_ → `memlab_population_diff`; _across a whole ladder?_ → `memlab_eval_across`',
    '- _Is this collection growing?_ → `memlab_collection_trend`; _did my fix work?_ → `memlab_verify_fix`',
    '- _Have we found this before?_ → `memlab_finding_index` (seed it with `action:"import"` first — an empty index answers NEW to everything)',
    '- _What does this object pin?_ → `memlab_dominator_chain`, then `memlab_dominator_attribution`',
    '- _Is it real or an artifact?_ → `memlab_dev_artifacts` (and `memlab_explain_delta` for JIT warmup, which it does not count)',
    '- _Something else_ → `memlab_tools` lists every tool grouped by the question it answers',
  ];
}

/**
 * The largest sibling rung that should fit under the load ceiling.
 *
 * A refused load already tells the caller to "use a smaller snapshot from the
 * same ladder"; without naming one, that costs a directory listing and a
 * size-by-size comparison done by hand, in the middle of an investigation —
 * and the rung that matters most (the last) is exactly the one that is too big,
 * so this happens on every large hunt. Best-effort and silent on failure: this
 * runs inside an error path and must never throw over the real error.
 */
function largestLoadableSibling(
  filePath: string,
  estMB: number | null,
): string | null {
  if (estMB == null || estMB <= 0) return null;
  try {
    const dir = path.dirname(filePath);
    const self = path.basename(filePath);
    const candidates = fs
      .readdirSync(dir)
      .filter(f => SNAPSHOT_SUFFIX.test(f) && f !== self)
      .map(f => {
        try {
          return {
            name: f,
            mb: fs.statSync(path.join(dir, f)).size / (1024 * 1024),
          };
        } catch {
          return null;
        }
      })
      .filter(
        (c): c is {name: string; mb: number} => c != null && c.mb <= estMB,
      )
      .sort((a, b) => b.mb - a.mb);
    if (candidates.length === 0) {
      return `No sibling snapshot in \`${dir}\` is under that size either — every rung of this ladder is too large to load, so use the transient-load tools or \`force: true\`.`;
    }
    const best = candidates[0];
    return `The largest rung in \`${dir}\` that should fit is **${best.name}** (${Math.round(best.mb)} MB)${candidates.length > 1 ? `, of ${candidates.length} that would` : ''}.`;
  } catch {
    return null;
  }
}

export function registerLoadSnapshot(server: McpServer): void {
  server.tool(
    'memlab_load_snapshot',
    'Load and parse a .heapsnapshot file. This builds indexes, computes the dominator tree, and calculates retained sizes. Returns a quick diagnosis highlighting potential issues. Accepts a local absolute path, a manifold:// URL, or a bare snapshot filename (resolved against the nest_server_nodejs_heap_snapshots bucket and fetched automatically). Multiple snapshots can be kept resident — pass keep_previous:true to load several for diffing/comparison; switch between them with memlab_snapshots. Cost note: the load working set is several× the file size and the dominator pass runs uninterruptibly, so large/deep snapshots are memory- and time-heavy — run the server with a large heap (MEMLAB_MAX_OLD_SPACE_MB when started by the memlab plugin or bin/memlab-cli.js, which pass --max-old-space-size explicitly and so override NODE_OPTIONS; otherwise NODE_OPTIONS="--max-old-space-size=8192"), load one snapshot at a time (omit keep_previous) on large heaps, and prefer memlab_sequence_analysis (transient per-snapshot loads) when you only need trend/growth across a ladder. A node/edge-count ceiling (max_nodes/max_edges) refuses pathologically large loads before they wedge the server; the ceiling auto-scales from the server\'s configured --max-old-space-size (an 8 GB server admits the ~1.1 GB / ~14M-node / ~55M-edge Nest tier by default), and force:true self-sizes from the header counts so a one-off oversized load needs no manual max_nodes/max_edges. A light load (light:true) skips the dominator pass the ceiling exists to bound, so the auto-scaled ceiling does not apply to it — an explicitly passed max_nodes/max_edges still does.',
    {
      file_path: z
        .string()
        .describe(
          'A local absolute path to a .heapsnapshot file, a manifold:// URL (manifold://bucket/key), or a bare snapshot filename to fetch from the nest_server_nodejs_heap_snapshots bucket.',
        ),
      alias: z
        .string()
        .optional()
        .describe(
          'Optional short handle to identify this snapshot in a multi-snapshot session (defaults to the file name). Node ids are only valid within the snapshot they came from.',
        ),
      keep_previous: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Keep previously-loaded snapshots resident instead of replacing them (default false). Enables before/after diffing and app-to-app comparison without reloading. Each resident snapshot holds its full graph in memory — watch server RSS for very large heaps.',
        ),
      repeat_notes: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Print the standing notes about the app — duplicated strings, high instance counts — again. They are shown ONCE PER APP per session, because they describe the application rather than the capture and are identical on every rung of a ladder; loading a second app shows that app's own notes.",
        ),
      verbose: z
        .boolean()
        .optional()
        .describe(
          'Print every note on this load: the standing notes about the app (duplicated strings, high instance counts) and the full replace-mode advice, which are otherwise printed once per app (notes) or once per session (advice). Unlike `repeat_notes`, it does not change what later loads print.',
        ),
      quiet: z
        .boolean()
        .optional()
        .describe(
          'Session output control: when true, the per-call "> Snapshot: …" header is printed once instead of on every subsequent tool result, and this tool omits the orientation menu and the load-cost calibration note (saves tokens over a long investigation). Persists for the session, so later loads that omit it stay quiet.',
        ),
      suppress_suggestions: z
        .boolean()
        .optional()
        .describe(
          'Session output control: when true, tools omit their "Suggested next steps" trailers to save tokens.',
        ),
      max_file_size_mb: z
        .number()
        .optional()
        .describe(
          `Maximum file size in MB to attempt loading. The default scales with the server's configured --max-old-space-size (≈${FILE_MB_PER_HEAP_MB}× the old-space MB), floored at ${LOCAL_FILE_SIZE_LIMIT_MB} for local files and ${MANIFOLD_FETCH_SIZE_LIMIT_MB} for Manifold-fetched server captures (a bare Nest snapshot filename or a manifold:// URL), which routinely exceed the local floor. So an 8 GB server accepts a ~${Math.round(8192 * FILE_MB_PER_HEAP_MB)} MB local file without an override. Pass an explicit value to raise or lower it. Snapshots larger than the effective limit return an error instead of risking an OOM crash.`,
        ),
      max_nodes: z
        .number()
        .optional()
        .describe(
          `Maximum node count to attempt loading. Defaults to an auto-scaled ceiling derived from the server's configured --max-old-space-size (≈${formatNumber(NODES_PER_HEAP_MB)}× the old-space MB, floored at ${formatNumber(DEFAULT_MAX_NODES)}); an 8 GB server defaults to ~${formatNumber(8192 * NODES_PER_HEAP_MB)}. The dominator-tree computation done at load is super-linear in graph size AND depth and runs uninterruptibly, so a very large/deep snapshot can wedge the server with no timeout; the count is peeked cheaply from the header and the load is refused before it starts if it exceeds this. File size is a poor proxy for this cost, so this is separate from max_file_size_mb. A light load (light:true) never runs that pass, so the AUTO-scaled default does not apply to it — but a value you pass explicitly still does.`,
        ),
      max_edges: z
        .number()
        .optional()
        .describe(
          `Maximum edge count to attempt loading; see max_nodes. Defaults to an auto-scaled ceiling (≈${formatNumber(EDGES_PER_HEAP_MB)}× the old-space MB, floored at ${formatNumber(DEFAULT_MAX_EDGES)}); an 8 GB server defaults to ~${formatNumber(8192 * EDGES_PER_HEAP_MB)}. Nest server snapshots are edge-dense (~4 edges/node), so this — not max_nodes — is usually the binding limit. Peeked from the header; the load is refused before it starts if it exceeds this. As with max_nodes, the auto default is exempt on a light load but an explicitly passed value is still honored.`,
        ),
      force: z
        .boolean()
        .optional()
        .describe(
          'Bypass the node/edge-count ceiling AND the memory-headroom guard, and attempt the load anyway (default false). force:true is self-sizing — it uses the header-peeked counts, so you do NOT also need to pass max_nodes/max_edges. The load cannot be interrupted once started, so only use this when you accept a potentially very long load or possible OOM.',
        ),
      force_reload: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Re-parse even if this exact file is already resident in this server process (default false: an already-loaded file is switched to instead, reported as `cache: hit`). Only needed if the file changed on disk since it was loaded.',
        ),
      light: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Count-only load: parse the graph but SKIP the dominator / retained-size / shortest-path pass (default false). Roughly halves load time (measured on a 380 MB / 4.19M-node capture: 18s → 8s) for questions that only need counts, names, types, self sizes or string values. The saving is time, not memory — the parsed graph is the bulk of the working set. A light snapshot REFUSES any tool that needs retained sizes, dominators or retainer paths (memlab_retainer_trace, memlab_detached_dom, memlab_largest_objects, memlab_dominator_*, …) instead of silently reporting zeros; reload without light to run those. Light-safe: memlab_class_histogram (include_retained_size:false), memlab_search_nodes, memlab_search_strings, memlab_string_patterns, memlab_snapshot_summary, memlab_snapshot_header, memlab_snapshots.',
        ),
      orient: z
        .boolean()
        .optional()
        .describe(
          `Append an Orientation block (default: on the first load of the session only, so a ladder's later rungs do not pay for it again, and not in a \`quiet\` or terse session): the app-attributable split (app vs bundle, code, dev-only, other realms), the realms present, and the three largest shape populations by what cutting them frees. Costs a few seconds and replaces the first-look calls to app_heap, native_contexts and shape tools. Skipped on a light load and above ${formatNumber(ORIENT_MAX_NODES)} nodes.`,
        ),
      async: z
        .boolean()
        .optional()
        .describe(
          'Load as a background job and return a job id at once; collect the load report with memlab_job_status. For a 400 MB+ capture whose parse and dominator pass outlast the client tool timeout (~120 s). The parse blocks the server, so a poll sent during it is answered when that pass ends. The snapshot becomes active when the job finishes. A load predicted to take under 60 s (from the node and edge counts in the file header) runs inline instead, and says so.',
        ),
    },
    async (
      {
        file_path,
        alias,
        keep_previous,
        quiet,
        repeat_notes,
        verbose,
        suppress_suggestions,
        max_file_size_mb,
        max_nodes,
        max_edges,
        force,
        force_reload,
        light,
        orient,
        async: background,
      },
      extra: unknown,
    ) => {
      if (background === true) {
        const self = getRegisteredTool('memlab_load_snapshot');
        if (self == null) {
          return errorResult('memlab_load_snapshot is not registered');
        }
        const args = {
          file_path,
          alias,
          keep_previous,
          quiet,
          repeat_notes,
          verbose,
          suppress_suggestions,
          max_file_size_mb,
          max_nodes,
          max_edges,
          force,
          force_reload,
          light,
        };
        const counts = fs.existsSync(file_path)
          ? peekSnapshotCounts(file_path)
          : null;
        const predicted = counts != null ? predictLoadMs(counts) : null;
        if (predicted != null && predicted < INLINE_JOB_BUDGET_MS) {
          return prependNote(
            (await self.handler(args, extra)) as ReturnType<typeof textResult>,
            ranInlineNote(predicted),
          );
        }
        // The job's own reporter rides along, so the load names its stage
        // and, once the file is local, its predicted time in job_status.
        const job = startJob(
          'memlab_load_snapshot',
          jobExtra =>
            self.handler(args, loadJobExtra(jobExtra, currentProgress())),
          null,
          {predictedMs: predicted},
        );
        if (typeof job === 'string') return errorResult(new Error(job));
        return textResult(
          `Started loading \`${path.basename(file_path)}\` as job \`${job.id}\`. ` +
            `Poll with \`memlab_job_status({job_id: "${job.id}"})\`; the snapshot becomes active when it finishes.`,
        );
      }
      // BEFORE any early return. Reset at the diagnosis phase, this sat
      // behind the resident-cache hit and behind every guard that returns an
      // error, so `repeat_notes: true` on a cache hit did nothing at all and
      // the NEXT load stayed suppressed — the flag reads as ignored. Every
      // sibling tool resets at the top of its handler for the same reason.
      if (repeat_notes) resetEmittedNotes();
      // 6 phases: resolve → guards → parse → (dominators | skipped) → index →
      // diagnose. Reported at boundaries only; see progress.ts for why there is
      // nothing finer-grained available.
      const progress = withJobStages(
        makeProgressReporter(extra, 'load_snapshot'),
        extra,
        light === true,
      );
      const PHASES = 6;
      const startedAt = Date.now();
      const releaseLoad = await acquireLoadLock();
      let waitedFor: string | null = null;
      let endParse: (() => void) | null = null;
      // The file name a load-history mark is open for (load-history.ts).
      let historyName: string | null = null;
      try {
        // Read before anything unloads: replace mode frees the others ahead
        // of the parse, not at setSnapshot.
        const evictionNote = keep_previous ? null : recentEvictionNote(null);
        if (quiet != null || suppress_suggestions != null) {
          setSessionConfig({
            ...(quiet != null
              ? {quietHeader: quiet, suppressOrientation: quiet}
              : {}),
            ...(suppress_suggestions != null
              ? {suppressSuggestions: suppress_suggestions}
              : {}),
          });
        }
        // Read from the session, not from the local argument: `quiet` is
        // optional with no default, so a load that omits it would otherwise
        // re-emit the orientation menu and the calibration note in a session
        // that already asked for quiet output.
        const orientationSuppressed =
          getSessionConfig().suppressOrientation || getSessionConfig().terse;
        const previousMeta = getSnapshotMetadata();
        progress.phase(
          1,
          PHASES,
          `resolving ${file_path} (a manifold:// or bare filename is fetched here)`,
        );
        let resolved: string;
        let fetchedFrom: string | null = null;
        try {
          const r = resolveSnapshotPath(file_path);
          resolved = r.localPath;
          fetchedFrom = r.fetchedFrom;
        } catch (fetchErr) {
          const msg =
            fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
          if (isCheckpointRef(file_path)) {
            return errorResult(new Error(msg));
          }
          return errorResult(
            new Error(
              `Failed to fetch "${file_path}" from Manifold: ${msg}\n` +
                `Ensure the 'manifold' CLI is installed and you have access to the bucket, ` +
                `or pass a local absolute path instead.`,
            ),
          );
        }
        // In-process snapshot cache. Re-parsing a file this process already
        // holds is the single most expensive avoidable thing the server does —
        // a measured 18.8s for a 380 MB capture — and a long investigation
        // re-loads the same file repeatedly. A hit switches to the resident
        // graph instead. It must be indistinguishable from a real load apart
        // from speed, so replace-mode (`keep_previous:false`) still unloads the
        // others, exactly as a re-parse would have.
        //
        // A resident LIGHT snapshot does NOT satisfy a full request: it has no
        // dominator tree, so serving it would silently answer a retention
        // question with zeros. The reverse is fine — a full graph satisfies a
        // light request.
        if (!force_reload && isParseInFlight(resolved)) {
          // A background job is parsing this file: reuse its graph, pinned
          // so the job does not drop its copy before the switch below.
          waitedFor =
            (await residentAfterParse(resolved, {pin: true, full: !light}))
              ?.handle ?? null;
        }
        if (!force_reload) {
          const resident = findResidentByPath(resolved, {full: !light});
          if (resident != null && (!resident.light || light)) {
            const hitEvictionNote = keep_previous
              ? null
              : recentEvictionNote(resident.handle);
            if (keep_previous) {
              setCurrentSnapshot(resident.handle);
            } else {
              retainOnlySnapshot(resident.handle);
            }
            const headroomHitMB = getHeapHeadroomMB();
            // The alias names the resident copy too; it was dropped on a
            // hit, so a later call by that alias found no snapshot.
            const aliased =
              alias != null && alias !== '' && alias !== resident.handle
                ? addSnapshotAlias(resident.handle, alias)
                  ? `, alias: ${alias}`
                  : `; alias \`${alias}\` NOT set: another resident snapshot has it`
                : '';
            return textResult(
              [
                `cache: **hit** — ${resident.fileName} was already parsed in this server process; switched to it in ${Date.now() - startedAt} ms instead of re-parsing [handle: ${resident.handle}${aliased}]`,
                `${formatNumber(resident.nodeCount)} nodes, ${formatNumber(resident.edgeCount)} edges, ${formatBytes(resident.totalSize)} heap size` +
                  (resident.light
                    ? ' (LIGHT — no dominator tree / retained sizes)'
                    : ''),
                headroomHitMB != null
                  ? `Memory: ~${formatNumber(headroomHitMB)} MB of the ~${formatNumber(getOldSpaceLimitMB())} MB old-space limit free (unchanged — nothing was parsed).`
                  : '',
                hitEvictionNote ?? '',
                residentLine(resident.handle),
                '_Pass `force_reload: true` if the file changed on disk since it was loaded._',
                // Said out loud, because the flag otherwise reads as
                // ignored: a cache hit runs no diagnosis, so there are no
                // standing notes to reprint on THIS call. The reset did
                // happen and the next real parse will show them.
                repeat_notes
                  ? '_`repeat_notes` was applied, but a cache hit runs no diagnosis — nothing is re-printed here. Suppression is now cleared, so the next parse of this app shows its standing notes; `force_reload: true` makes this call that parse._'
                  : '',
              ]
                .filter(Boolean)
                .join('\n'),
            );
          }
        }

        unpinHandle(waitedFor);
        waitedFor = null;

        if (!fs.existsSync(resolved)) {
          return errorResult(
            new Error(
              file_path.includes('/')
                ? missingSnapshotMessage(resolved)
                : `File not found: ${resolved}` +
                    ` (also tried fetching "${file_path}" from the ${DEFAULT_MANIFOLD_BUCKET} bucket)`,
            ),
          );
        }
        const fileStat = fs.statSync(resolved);
        const fileSizeMB = fileStat.size / (1024 * 1024);

        // Manifold-fetched server snapshots get the higher ceiling by default so
        // the common 550–2100 MB Nest captures load without an explicit override
        // (sweep feedback round 6 §2); an explicit caller value still wins.
        const effectiveMaxFileSizeMB = resolveMaxFileSizeMB(
          max_file_size_mb,
          fetchedFrom != null,
        );

        if (fileSizeMB > effectiveMaxFileSizeMB) {
          const heapMB = getOldSpaceLimitMB();
          const options = [
            `1. Use a smaller snapshot from the same app if available`,
            `2. Increase the limit: memlab_load_snapshot({max_file_size_mb: ${Math.ceil(fileSizeMB + 100)}})`,
          ];
          // Offered at every heap size. This used to be gated on heapMB < 8192,
          // because at the shipped 8192 default "restart with more memory" was
          // a red herring — there was no supported way to get more. There is
          // now (MEMLAB_MAX_OLD_SPACE_MB), so withholding the lever from the
          // servers that most need it is the worse error.
          options.push(
            `3. To raise the safety limit itself, ${raiseHeapHint(heapMB)}`,
          );
          return errorResult(
            new Error(
              `Snapshot file is ${formatBytes(fileStat.size)} — exceeds the ${effectiveMaxFileSizeMB} MB safety limit. ` +
                `Loading snapshots this large often causes the MCP server to crash with an out-of-memory error, ` +
                `losing all analysis state.` +
                (heapMB > 0
                  ? ` (This server's Node.js heap is ~${formatNumber(heapMB)} MB.)`
                  : '') +
                `\n\nOptions:\n` +
                options.join('\n'),
            ),
          );
        }

        // Node/edge-count ceiling (P2403258184). The load's dominator pass is
        // super-linear in graph size AND depth and runs as one uninterruptible
        // synchronous block the wall-clock guardrail cannot preempt, so a very
        // large/deep snapshot can wedge the server with no timeout. Peek the
        // counts cheaply from the header and refuse BEFORE starting the pass.
        const counts = peekSnapshotCounts(resolved);
        if (counts != null) {
          jobReporterOf(extra)?.predict?.(predictLoadMs(counts));
        }
        const autoCeilings = computeDefaultCeilings();
        const effectiveMaxNodes = max_nodes ?? autoCeilings.maxNodes;
        const effectiveMaxEdges = max_edges ?? autoCeilings.maxEdges;
        // A LIGHT load does not run the dominator pass, which is the entire
        // reason this ceiling exists — so applying it to a light load refuses a
        // load whose danger is not present. It refused it on exactly the rungs
        // where the light-safe tools matter most: measured, a 1.47 GB /
        // 5.4M-node / 94.9M-edge final rung — the one with the most signal in
        // the whole ladder — could not be opened even for `search_strings` or
        // `class_histogram`.
        //
        // Light loads are still bounded, by the two guards that measure the
        // right thing: the file-size safety limit above, and the memory-headroom
        // projection below, which already discounts for light
        // (`estimateLoadHeapMB(counts, light)`) and evicts or refuses when the
        // parse would not fit. Those bound MEMORY; this ceiling bounds an
        // uninterruptible CPU pass that a light load never starts.
        //
        // An EXPLICIT `max_nodes` / `max_edges` is a different thing from the
        // auto-scaled default: the caller asked for this load to be bounded, and
        // dropping that on a light load gives them neither the refusal nor a
        // note. So only the AUTO ceiling is exempt on a light load, and only for
        // the dimension the caller left unset.
        const explicitCeiling = max_nodes != null || max_edges != null;
        const ceilingNodes =
          light && max_nodes == null
            ? Number.POSITIVE_INFINITY
            : effectiveMaxNodes;
        const ceilingEdges =
          light && max_edges == null
            ? Number.POSITIVE_INFINITY
            : effectiveMaxEdges;
        const countCeilingApplies = !light || explicitCeiling;
        const renderCeiling = (v: number): string =>
          Number.isFinite(v) ? formatNumber(v) : 'unbounded';
        if (
          counts &&
          !force &&
          countCeilingApplies &&
          (counts.nodeCount > ceilingNodes || counts.edgeCount > ceilingEdges)
        ) {
          const heapMB = autoCeilings.heapLimitMB;
          // Tailor the advice to the server's ACTUAL old-space size. The generic
          // "restart with more memory" line is a red herring when the server is
          // already at 8 GB (the shipped default) — in that case force:true is all
          // that's needed, and it self-sizes from these header counts.
          const heapNote =
            heapMB > 0
              ? `This server's Node.js heap is ~${formatNumber(heapMB)} MB (--max-old-space-size), so the auto-scaled ceiling is ${formatNumber(effectiveMaxNodes)} nodes / ${formatNumber(effectiveMaxEdges)} edges. `
              : '';
          // Density-derived hint: from this capture's own nodes/edges per MB,
          // estimate the largest same-app capture that WOULD fit, so the reader
          // can pick a smaller snapshot in one query instead of hand-computing
          // density and guessing (sweep feedback round 7 §2).
          const estMB = estimateMaxLoadableMB(counts, fileSizeMB, {
            maxNodes: effectiveMaxNodes,
            maxEdges: effectiveMaxEdges,
          });
          const sizeHint =
            estMB != null
              ? `This capture is ${formatBytes(fileStat.size)} at ${formatNumber(Math.round(counts.nodeCount / fileSizeMB))} nodes/MB and ${formatNumber(Math.round(counts.edgeCount / fileSizeMB))} edges/MB, so for this app the ceiling corresponds to roughly a ≤${formatNumber(estMB)} MB capture — pick a smaller snapshot below that size.`
              : '';
          // "Use a smaller snapshot from the same ladder" is the right advice
          // and still leaves the caller to work out WHICH — measured as an
          // `ls -la` of the snapshots dir, by hand, mid-investigation. The
          // sibling rungs are right there, so name the largest one that fits.
          const siblingHint = largestLoadableSibling(file_path, estMB);
          const options = [
            `1. Get trend/growth WITHOUT a full load: memlab_sequence_analysis loads snapshots transiently (one at a time) and is the right tool for a ladder.`,
            `2. Use a smaller/earlier snapshot from the same ladder.${siblingHint != null ? ` ${siblingHint}` : ''}${estMB != null ? ` ${sizeHint}` : ''} Check a candidate's counts first WITHOUT a load via memlab_snapshot_header.`,
            `3. Load LIGHT — parses the graph but skips the dominator/retained-size pass, which is the pass this ceiling exists to bound, so the auto ceiling does not apply: memlab_load_snapshot({file_path: "${file_path}", light: true}).${explicitCeiling ? ' You passed an explicit max_nodes/max_edges, which is still honored on a light load — drop it to use the light exemption.' : ''} Enables counts, names, types, self sizes and string values (memlab_search_strings, memlab_class_histogram, memlab_search_nodes, memlab_snapshot_summary); tools needing retained sizes or retainer paths still refuse rather than reporting zeros.`,
            `4. Load it anyway with force:true — it self-sizes from these header counts, so you do NOT also need max_nodes/max_edges: memlab_load_snapshot({file_path: "${file_path}", force: true}). Expect a long, uninterruptible dominator pass.`,
          ];
          // The ceiling above is computed FROM heapMB, so this is the option
          // that removes the refusal rather than working around it — offered at
          // every heap size, including the 8192 default, which is a configured
          // number and not a property of the tool.
          options.push(
            `5. Raise the ceiling instead of forcing past it: ${raiseHeapHint(heapMB)}`,
          );
          return errorResult(
            new Error(
              `Snapshot has ${formatNumber(counts.nodeCount)} nodes / ${formatNumber(counts.edgeCount)} edges — exceeds the load ceiling ` +
                `(${renderCeiling(ceilingNodes)} nodes / ${renderCeiling(ceilingEdges)} edges). ${heapNote}\n\n` +
                `The load computes a dominator tree whose cost grows super-linearly with graph size and depth, and it runs as one synchronous block that the wall-clock guardrail cannot interrupt — so a snapshot this large/deep can wedge the server with no timeout. Refusing before the pass starts.\n\n` +
                `Options:\n` +
                options.join('\n'),
            ),
          );
        }

        const bigBySize = fileSizeMB > 200;
        const bigByCount = counts != null && counts.nodeCount > WARN_NODE_COUNT;
        if (bigBySize || bigByCount) {
          const countStr = counts
            ? `${formatNumber(counts.nodeCount)} nodes / ${formatNumber(counts.edgeCount)} edges, `
            : '';
          process.stderr.write(
            `Loading ${formatBytes(fileStat.size)} snapshot (${countStr}parsing${light ? '' : ' → dominators → retained sizes'}). ` +
              `This runs uninterruptibly and can take minutes on a large/deep heap; if it appears to hang it is the ${light ? 'parse' : 'dominator pass'}, not a crash.\n`,
          );
        }

        // Free any resident snapshot BEFORE parsing the next so peak memory is
        // one heap, not two — the double-residency that tips a large load into
        // GC thrash (P2403258184 §3). Only in replace mode; keep_previous
        // callers explicitly opt into holding several resident.
        if (!keep_previous) {
          clearAllSnapshots();
        }

        // Memory-headroom guard. The count ceiling above bounds the graph in the
        // ABSTRACT; this bounds it against what this process actually has left,
        // which is a different question once other snapshots are resident. When
        // the projection does not fit, evict cold snapshots (never the current
        // one) before refusing — an OOM here kills every resident snapshot and
        // the whole session's state, so shedding the coldest is strictly better.
        const evicted: string[] = [];
        let headroomMB = getHeapHeadroomMB();
        let estimateMB: number | null = null;
        if (counts != null && headroomMB != null) {
          estimateMB = estimateLoadHeapMB(counts, light);
          while (
            estimateMB > (headroomMB ?? 0) * HEADROOM_SAFETY_FRACTION &&
            !force
          ) {
            const victim = evictLeastRecentlyUsed();
            if (victim == null) break;
            evicted.push(victim.handle);
            recordEviction(
              victim.handle,
              victim.fileName,
              'load-headroom',
              victim.filePath,
            );
            headroomMB = getHeapHeadroomMB();
          }
          if (
            !force &&
            estimateMB > (headroomMB ?? 0) * HEADROOM_SAFETY_FRACTION
          ) {
            const heapMB = getOldSpaceLimitMB();
            return errorResult(
              new Error(
                `Not enough memory headroom to load this snapshot: it projects to ~${formatNumber(estimateMB)} MB ` +
                  `(${formatNumber(counts.nodeCount)} nodes × ${LOAD_BYTES_PER_NODE} B + ${formatNumber(counts.edgeCount)} edges × ${LOAD_BYTES_PER_EDGE} B${light ? `, × ${LIGHT_LOAD_FRACTION} for a light load` : ''}), ` +
                  `over the ~${formatNumber(Math.round((headroomMB ?? 0) * HEADROOM_SAFETY_FRACTION))} MB budget for one load ` +
                  `(${Math.round(HEADROOM_SAFETY_FRACTION * 100)}% of the ~${formatNumber(headroomMB ?? 0)} MB free of this server's ~${formatNumber(heapMB)} MB old-space limit; the rest is reserved because the estimate is approximate and the parse allocates in bursts)` +
                  (evicted.length > 0
                    ? ` (after unloading ${evicted.length} cold snapshot(s): ${evicted.join(', ')})`
                    : '') +
                  `.\n\nAn out-of-memory crash here would take every resident snapshot and all session state with it, so the load is refused instead.\n\nOptions:\n` +
                  `1. Unload snapshots you no longer need: memlab_snapshots({action: "unload", handle: "…"}).\n` +
                  `2. Load light — skips the dominator/retained-size pass: memlab_load_snapshot({file_path: "${file_path}", light: true}).\n` +
                  `3. Use a smaller/earlier snapshot, or memlab_sequence_analysis for trend questions (it holds one graph at a time).\n` +
                  `4. Give it more room: ${raiseHeapHint(heapMB)}\n` +
                  `5. Override this projection with force:true (accepts the OOM risk).`,
              ),
            );
          }
        }

        progress.phase(
          2,
          PHASES,
          `guards passed${estimateMB != null ? ` (projected ~${formatNumber(estimateMB)} MB, ~${formatNumber(headroomMB ?? 0)} MB free)` : ''}${evicted.length > 0 ? `, evicted ${evicted.join(', ')}` : ''}`,
        );
        progress.phase(
          3,
          PHASES,
          `parsing ${formatBytes(fileStat.size)} — the file read notes progress every ~10s; the graph build after it is synchronous and silent until it completes`,
        );

        // Baseline for the predicted-vs-actual calibration below, taken HERE
        // rather than before the eviction loop. Evictions FREE memory while the
        // load consumes it, so a baseline captured ahead of them measures the
        // net of the two: the reported "actually consumed" understates the load
        // by whatever was shed, and a correct estimate lands in the `< 0.5`
        // branch that calls the guard over-conservative — the opposite of what
        // this calibration point is for.
        const headroomBeforeMB = getHeapHeadroomMB();

        // Until the graph is registered: a ladder tool reading this file
        // meanwhile waits for it instead of parsing a second copy.
        endParse = beginParse(resolved);
        historyName = path.basename(
          fetchedFrom ?? file_path.replace(REMOTE_SNAPSHOT_SCHEME_RE, ''),
        );
        beginLoad(historyName, getOldSpaceLimitMB());
        let snapshot;
        try {
          if (light) {
            // Parse only. `preparePathFinder` (shortest paths + dominators +
            // retained sizes + Fiber marking) is the half being skipped, and it
            // is the expensive half.
            snapshot = await timedLoad(resolved, 'light load', () =>
              memlabUtils.getSnapshotFromFile(resolved, {
                buildNodeIdIndex: true,
                verbose: false,
              }),
            );
            progress.phase(
              4,
              PHASES,
              'parsed; dominator/retained-size pass SKIPPED (light mode)',
            );
          } else {
            snapshot = await timedLoad(resolved, 'load', () =>
              getFullHeapFromFile(resolved),
            );
            progress.phase(
              4,
              PHASES,
              'parsed; dominator tree and retained sizes computed',
            );
          }
        } catch (loadErr: unknown) {
          const msg =
            loadErr instanceof Error ? loadErr.message : String(loadErr);
          if (
            msg.includes('heap out of memory') ||
            msg.includes('allocation failed') ||
            msg.includes('JavaScript heap') ||
            msg.includes('ENOMEM')
          ) {
            if (historyName != null) endLoad(historyName, 'oom');
            historyName = null;
            const heapMB = getOldSpaceLimitMB();
            return errorResult(
              new Error(
                `Out of memory while loading ${formatBytes(fileStat.size)} snapshot. ` +
                  `The snapshot requires more memory than is available to the MCP server process` +
                  (heapMB > 0 ? ` (~${formatNumber(heapMB)} MB heap)` : '') +
                  `.\n\n` +
                  `Try:\n` +
                  `1. A smaller/earlier snapshot from the same app or ladder\n` +
                  `2. memlab_sequence_analysis for trend/growth, which never holds more than one graph\n` +
                  // Previously this arm said "already at ~8192 MB — this
                  // snapshot is simply too large to load in full", which reads
                  // as a property of the snapshot. It is a property of a
                  // configured flag, and the flag is settable.
                  `3. ${raiseHeapHint(heapMB)}`,
              ),
            );
          }
          throw loadErr;
        }

        progress.phase(5, PHASES, 'indexing nodes and edges');

        let nodeCount = 0;
        let edgeCount = 0;
        let totalSize = 0;
        snapshot.nodes.forEach(node => {
          nodeCount++;
          totalSize += node.self_size;
        });
        snapshot.edges.forEach(() => {
          edgeCount++;
        });

        const {env, workerKind} = detectEnv(snapshot);
        const fileName = path.basename(
          fetchedFrom ?? file_path.replace(REMOTE_SNAPSHOT_SCHEME_RE, ''),
        );
        const workerTitle =
          workerKind != null ? workerTitleFromFile(fileName) : null;
        const realm =
          workerKind != null
            ? workerTitle != null
              ? `${workerKind}: ${workerTitle}`
              : workerKind
            : null;
        const meta = setSnapshot(
          snapshot,
          resolved,
          {
            fileName,
            nodeCount,
            edgeCount,
            totalSize,
            env,
            realm,
            light,
          },
          {alias, replace: !keep_previous},
        );
        endParse();
        endParse = null;
        if (historyName != null) {
          // A light load proves nothing about a full one: it clears the mark
          // without recording a good load.
          endLoad(
            historyName,
            light ? 'aborted' : 'ok',
            (Date.now() - startedAt) / 1000,
          );
          historyName = null;
        }

        loadedAtMs.set(meta.handle, Date.now());
        for (const h of [...loadedAtMs.keys()]) {
          if (!listSnapshots().some(m => m.handle === h)) loadedAtMs.delete(h);
        }
        const envLabel = envLabelOf({env, realm});
        const lines: string[] = [];
        if (evictionNote != null) lines.push(evictionNote);
        // The advice once per session; after that a replace says only what
        // it replaced, and nothing when the eviction note above already did.
        if (previousMeta && !keep_previous) {
          // Evaluated first, as the standing notes are: a verbose load still
          // marks the advice given.
          const firstAdvice = shouldEmitNote('load-snapshot:replace-advice');
          if (firstAdvice || verbose === true) {
            lines.push(
              `⚠ Replacing previously loaded snapshot "${previousMeta.fileName}" — pass \`keep_previous: true\` to hold BOTH resident and diff them (memlab_diff_snapshots, memlab_explain_delta, memlab_identity_diff, memlab_population_diff all need two). An A/B that evicts its own baseline pays for a second full load of it.`,
            );
          } else if (evictionNote == null) {
            lines.push(`Replaced "${previousMeta.fileName}".`);
          }
        }
        if (fetchedFrom) {
          lines.push(`Fetched from Manifold: ${fetchedFrom}`);
        }
        const taken = /^(.*)#\d+$/.exec(meta.handle)?.[1];
        if (taken != null) {
          const holder = listSnapshots({includeCached: true}).find(
            m => m.handle === taken,
          );
          const why =
            holder != null
              ? `Handle \`${taken}\` is taken by \`${holder.sourcePath ?? holder.filePath}\`, so this snapshot is`
              : `\`${taken}\` named another capture earlier in this session, so this one is`;
          lines.push(
            `⚠ ${why} \`${meta.handle}\`. Pass a distinct \`alias\` (e.g. the round name plus the rung) to name it.`,
          );
        }
        if (evicted.length > 0) {
          lines.push(
            `⚠ Unloaded ${evicted.length} cold snapshot(s) to make room: ${evicted.join(', ')}`,
          );
        }
        lines.push(
          `Loaded ${fileName} (${formatBytes(fileStat.size)} on disk): ${formatNumber(nodeCount)} nodes, ${formatNumber(edgeCount)} edges, ${formatBytes(totalSize)} heap size (${envLabel} snapshot) [handle: ${meta.handle}]`,
        );
        const minifiedNote = minifiedWarning(snapshot);
        if (minifiedNote != null) lines.push(minifiedNote);
        if (light) {
          lines.push(
            '⚡ **LIGHT mode** — dominator tree, retained sizes and retainer paths were NOT computed. Counts, names, types, self sizes and string values are available; tools needing retention data will refuse rather than report zeros. Reload without `light` for those.',
          );
        }
        // Report headroom on every load, not just when the guard fires: the
        // number a caller needs in order to decide whether to keep_previous the
        // NEXT one is what is left after this load, and nothing else surfaces it.
        const headroomAfterMB = getHeapHeadroomMB();
        if (headroomAfterMB != null) {
          const limitMB = getOldSpaceLimitMB();
          lines.push(
            `Memory: ~${formatNumber(headroomAfterMB)} MB of the ~${formatNumber(limitMB)} MB old-space limit still free after this load.`,
          );
          // Report PREDICTED vs ACTUAL. The ceilings and the file-size floor are
          // all sized off `estimateLoadHeapMB`, so when it is wrong a loadable
          // capture gets refused and the caller reaches for `force` — but it is
          // fitted to a single measurement and nothing since has checked it.
          // Every load is a free calibration point; recalibrating the constants
          // on guesswork would be the wrong way to fix a safety guard.
          if (
            estimateMB != null &&
            headroomBeforeMB != null &&
            estimateMB > 0
          ) {
            // A headroom delta is a LOWER BOUND on what the load cost, not a
            // peak: a major GC during the parse returns transient allocation
            // before the second reading, and the guard is sized against peak.
            // Taking the baseline after any evictions removes the one bias that
            // could be removed; this one cannot be, without sampling the parse,
            // and the parse is a single uninterruptible block. So the low side
            // is reported as "at least", and only the HIGH side — the dangerous
            // direction, which GC cannot manufacture — is stated as a fact.
            const atLeastMB = Math.max(0, headroomBeforeMB - headroomAfterMB);
            const ratio = atLeastMB / estimateMB;
            // Once per process, and never in quiet mode. This is calibration
            // telemetry for whoever tunes LOAD_BYTES_PER_NODE — actionable the
            // first time and noise on every load after it, and it is emitted on
            // most loads because the model is deliberately conservative.
            if (
              atLeastMB > 0 &&
              (ratio > 1.5 || ratio < 0.5) &&
              !orientationSuppressed &&
              !loadCostNoteEmitted
            ) {
              loadCostNoteEmitted = true;
              lines.push(
                `_Load-cost model: predicted ~${formatNumber(estimateMB)} MB, measured at least ~${formatNumber(atLeastMB)} MB (${ratio.toFixed(1)}x). ` +
                  (ratio < 0.5
                    ? 'That is a floor, not a peak — a GC during the parse hides transient allocation — so read it as "the guard MAY be over-conservative for this shape of graph", and confirm across a few loads before retuning.'
                    : 'The guard UNDER-estimated this load, which is the dangerous direction — and since this figure is a floor, the real cost was at least this much. Treat the remaining headroom as smaller than it looks.') +
                  ' `LOAD_BYTES_PER_NODE` / `LOAD_BYTES_PER_EDGE` in load-snapshot.ts are where this is fitted._',
              );
            }
          }
        }
        const priorsNote = appPriorsNote();
        if (priorsNote != null) lines.push(priorsNote);
        const captured = extractCaptureTime(fileName);
        if (captured) {
          const iso = captured.toISOString().slice(0, 10);
          // Clamp to 0: a filename whose embedded epoch is slightly ahead of
          // the host clock (clock skew, or a future-dated name within the
          // allowed window) must not surface as "(-N day(s) ago)".
          const ageDays = Math.max(
            0,
            Math.floor((Date.now() - captured.getTime()) / 86_400_000),
          );
          lines.push(
            `Captured ${iso} (${ageDays} day(s) ago) — if you find a candidate, verify the fix wasn't already deployed since then before writing one.`,
          );
        }
        // Always, and read AFTER this load: the reply is the only place a
        // caller learns which snapshots a later diff can use.
        lines.push(
          `${residentLine(meta.handle)}${listSnapshots().length > 1 ? ' Switch with memlab_snapshots.' : ''}`,
        );
        const growthHint = collectionDiffHint();
        if (growthHint != null) lines.push(growthHint);

        progress.phase(6, PHASES, 'running quick diagnosis');
        const {warnings, standing, standingKinds} = quickDiagnosis(
          snapshot,
          totalSize,
          light,
        );
        if (warnings.length > 0) {
          lines.push('', ...warnings);
        }
        // The key is consumed only when there IS something to suppress, so a
        // load with no standing notes does not spend the first-load slot.
        if (standing.length > 0) {
          const noteKey = standingNoteKey(snapshot, file_path);
          // Evaluated first: a verbose load still marks the notes shown.
          const first = shouldEmitNote(noteKey);
          if (first || verbose === true) {
            lines.push('', ...standing);
          } else if (shouldEmitNote(`${noteKey}:placeholder`)) {
            lines.push(
              '',
              // Describes what is ACTUALLY in `standing`. The fixed
              // "(duplicated strings, high instance counts)" overstated an
              // anonymised capture, where the dup-string notes are
              // suppressed and only instance counts remain. No fallback
              // for an empty set: this line only renders when
              // `standing.length > 0`, and every push into `standing`
              // records its kind alongside, so the set cannot be empty
              // here — a fallback would be dead text implying otherwise.
              `_${standing.length} standing note(s) about this app (${[...standingKinds].join(', ')}) shown once per app per session — \`verbose: true\` prints them on one load, \`repeat_notes: true\` on the next of each app. Not said again for this app._`,
            );
          }
        }
        const oriented =
          (orient ?? (!orientationEmitted && !orientationSuppressed)) &&
          !light &&
          snapshot.nodes.length <= ORIENT_MAX_NODES;
        if (oriented) {
          orientationEmitted = true;
          try {
            lines.push('', ...orientationLines(snapshot));
          } catch (err) {
            if (err instanceof ScanTimeoutError) {
              lines.push(
                '',
                '_Orientation skipped: it ran past the scan budget. `memlab_sweep` covers it._',
              );
            } else {
              throw err;
            }
          }
        }
        if (
          !suggestionsSuppressed('memlab_load_snapshot') &&
          !orientationSuppressed
        ) {
          if (!menuEmitted) {
            menuEmitted = true;
            lines.push(
              '',
              ...(oriented ? shortNextStepMenu() : nextStepMenu()),
            );
          } else {
            lines.push(
              '',
              '_(orientation menu shown on the first load of this server ' +
                'process; `memlab_tools` lists every tool by the question it ' +
                'answers.)_',
            );
          }
        }

        return textResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      } finally {
        endParse?.();
        if (historyName != null) endLoad(historyName, 'aborted');
        unpinHandle(waitedFor);
        releaseLoad();
      }
    },
  );
}
