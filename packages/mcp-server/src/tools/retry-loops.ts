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
 * Pending retry, poll and backoff loops, per rung of a ladder.
 *
 * A loop that retries forever is one pending promise or one timer at any
 * moment, so a count of promises or timers reads it as 1 at every rung while
 * the backlog behind it grows: each failed attempt parks the next step in the
 * handler's scope (a reaction chain), or the callback reschedules itself. Two
 * shapes are found, by structure first and by name only as a hint:
 *
 * - a promise loop: a pending promise no other pending promise reaches whose
 *   reaction handler is named like a loop (retry, poll, backoff, reconnect,
 *   loop) or keeps a retry counter in its own scope;
 * - a self-rescheduling timer: a pending timer whose captured callback source
 *   calls `setTimeout` or `setInterval` with itself, or is named like a loop.
 *
 * Each row prints its owner (the shortest-path label of what holds it), the
 * attempt counter when the scope keeps one and numbers were captured, the
 * reaction-chain length per rung, and whether it is still pending at settle.
 */

import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {parse} from 'acorn';
import {z} from 'zod';
import {pendingTimers} from '../bound-evidence.js';
import {cachedPathLabeler} from '../heap-families.js';
import {getSnapshot} from '../heap-state.js';
import {numberValue, numbersCaptured} from '../numeric-values.js';
import {
  promiseChains,
  reactionChain,
  reactionChainRoots,
  reactionHandlers,
} from '../promise-chains.js';
import {withSnapshotAt} from '../snapshot-borrow.js';
import {withSnapshotRef} from '../snapshot-ref.js';
import {sourceOfNode} from './module-attribution.js';
import {structuredResult} from '../structured.js';
import {clampLabel, errorResult, formatNumber} from '../utils.js';
import {ladderOf} from './verdict-table.js';

/** Names a loop's function is given. */
const LOOP_NAME =
  /retr(?:y|ies)|(?:^|[^a-z])poll(?:$|[^a-z])|Poll(?:$|[^a-z])|polling|Polling|backoff|reconnect|keep-?alive|heartbeat|(?:^|[^a-z])loop|Loop/;
/**
 * The same for the module that defines it, without a bare `poll`: a module
 * named for a product feature (a chat app's polls) is not a loop.
 */
const MODULE_LOOP_NAME =
  /retr(?:y|ies)|backoff|reconnect|keep-?alive|heartbeat|polling|Loop(?:$|[^a-z])|(?:^|[^a-z])loop(?:$|[^a-z])/i;
/** Scope variables a retry loop counts its attempts in. */
const COUNTER_NAME =
  /^(?:attempts?|attemptCount|retr(?:y|ies)(?:Count)?|tries|tryCount|numRetries|failures|failureCount|backoff(?:Ms)?|delay(?:Ms)?|retryDelay)$/i;

export type LoopKind = 'promise' | 'timer';

export interface LoopHit {
  kind: LoopKind;
  /** `<kind> · <function> · <owner>`, the same at every rung. */
  key: string;
  fn: string;
  owner: string;
  why: string;
  /** Reactions on the loop's chain (timer loops: pending timers). */
  chain: number;
  /** `name = value` of the counters its scope keeps; null value without numbers. */
  counters: Array<{name: string; value: number | null}>;
  exampleId: number;
}

type SyntaxNode = Record<string, unknown>;
const functionCache = new WeakMap<
  IHeapSnapshot,
  Map<number, Map<string, SyntaxNode | null>>
>();

/** Unambiguous named callbacks in the script linked by SharedFunctionInfo. */
function callbackSource(
  snapshot: IHeapSnapshot,
  fn: IHeapNode,
): SyntaxNode | null {
  const shared = fn.getReferenceNode('shared');
  const script =
    shared?.getReferenceNode('script') ??
    shared?.getReferenceNode('script_or_debug_info');
  if (script == null || fn.name === '') return null;
  let scripts = functionCache.get(snapshot);
  if (scripts == null) functionCache.set(snapshot, (scripts = new Map()));
  let functions = scripts.get(script.id);
  if (functions == null) {
    functions = new Map();
    scripts.set(script.id, functions);
    const source = script
      .getReferenceNode('source')
      ?.toStringNode()?.stringValue;
    if (source == null || source.length > 1_000_000) return null;
    const foundFunctions = functions;
    try {
      const ast = parse(source, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
      });
      const visit = (node: unknown): void => {
        if (node == null || typeof node !== 'object') return;
        if (Array.isArray(node)) return node.forEach(visit);
        const n = node as SyntaxNode;
        if (
          n.type === 'FunctionDeclaration' ||
          n.type === 'FunctionExpression'
        ) {
          const id = n.id as SyntaxNode | null;
          if (typeof id?.name === 'string') {
            foundFunctions.set(id.name, foundFunctions.has(id.name) ? null : n);
          }
        }
        Object.values(n).forEach(visit);
      };
      visit(ast);
    } catch {
      // Missing, truncated or unsupported source cannot prove rescheduling.
      functions.clear();
    }
  }
  return functions.get(fn.name) ?? null;
}

/** A direct scheduling call in this callback's own captured source. */
function reschedulesItself(snapshot: IHeapSnapshot, fn: IHeapNode): boolean {
  const ast = callbackSource(snapshot, fn);
  if (ast == null || Number(ast.end) - Number(ast.start) > 16_384) return false;
  let schedules = false;
  let shadowed = false;
  const relevant = (name: unknown) =>
    name === fn.name || name === 'setTimeout' || name === 'setInterval';
  const visit = (node: unknown): void => {
    if (node == null || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    const n = node as SyntaxNode;
    if (
      n.type === 'FunctionExpression' ||
      n.type === 'FunctionDeclaration' ||
      n.type === 'ArrowFunctionExpression'
    ) {
      const id = n.id as SyntaxNode | null;
      shadowed ||= relevant(id?.name);
      return;
    }
    if (n.type === 'VariableDeclarator') {
      const id = n.id as SyntaxNode;
      shadowed ||= relevant(id.name);
    }
    if (n.type === 'CallExpression') {
      const callee = n.callee as SyntaxNode;
      const args = n.arguments as SyntaxNode[];
      schedules ||=
        callee.type === 'Identifier' &&
        (callee.name === 'setTimeout' || callee.name === 'setInterval') &&
        args[0]?.type === 'Identifier' &&
        args[0].name === fn.name;
    }
    Object.values(n).forEach(visit);
  };
  for (const param of ast.params as SyntaxNode[]) {
    if (param.type !== 'Identifier' || relevant(param.name)) return false;
  }
  visit(ast.body);
  return schedules && !shadowed;
}

/** A closure's own context and its `previous` contexts, nearest first. */
function contextsOf(fn: IHeapNode, depth = 3): IHeapNode[] {
  const out: IHeapNode[] = [];
  let ctx = fn.getReferenceNode('context');
  while (ctx != null && out.length < depth) {
    out.push(ctx);
    ctx = ctx.getReferenceNode('previous');
  }
  return out;
}

function counterVars(
  fn: IHeapNode,
): Array<{name: string; value: number | null}> {
  const out: Array<{name: string; value: number | null}> = [];
  for (const ctx of contextsOf(fn, 2)) {
    for (const e of ctx.references) {
      if (e.type !== 'context') continue;
      const name = String(e.name_or_index);
      if (!COUNTER_NAME.test(name)) continue;
      const value = numberValue(e.toNode);
      if (out.some(c => c.name === name)) continue;
      out.push({name, value});
    }
  }
  return out;
}

const fnName = (fn: IHeapNode): string => fn.name || '(anonymous)';

/**
 * `name — Module` for a function: compiled handlers are often named
 * `then_$0` or `(anonymous)`, and the module that defines them names the loop.
 */
function fnLabel(snapshot: IHeapSnapshot, fn: IHeapNode): string {
  const module = moduleOf(snapshot, fn);
  return module != null ? `${fnName(fn)} — ${module}` : fnName(fn);
}

function moduleOf(snapshot: IHeapSnapshot, fn: IHeapNode): string | null {
  const module = sourceOfNode(snapshot, fn, 0).module;
  return module != null && module !== '' ? module : null;
}

/** Whether the function, or the module defining it, is named like a loop. */
function loopNamed(snapshot: IHeapSnapshot, fn: IHeapNode): boolean {
  if (LOOP_NAME.test(fnName(fn))) return true;
  const module = moduleOf(snapshot, fn);
  return module != null && MODULE_LOOP_NAME.test(module);
}

/** The retry / poll loops pending in one snapshot. */
/** Promises of a loop whose handlers are read, at most. */
const MAX_MEMBERS_READ = 200;

/**
 * The first handler among `promises`' reactions that is named like a loop
 * (or whose module is), else the first that keeps a retry counter.
 */
function loopHandler(
  snapshot: IHeapSnapshot,
  promises: readonly IHeapNode[],
): {fn: IHeapNode; named: boolean} | null {
  let counted: IHeapNode | null = null;
  for (const p of promises.slice(0, MAX_MEMBERS_READ)) {
    for (const h of reactionHandlers(p, 4)) {
      if (loopNamed(snapshot, h)) return {fn: h, named: true};
      if (counted == null && counterVars(h).length > 0) counted = h;
    }
  }
  return counted != null ? {fn: counted, named: false} : null;
}

function promiseLoop(
  snapshot: IHeapSnapshot,
  owner: string,
  hit: {fn: IHeapNode; named: boolean},
  chain: number,
  exampleId: number,
  where: string,
): LoopHit {
  const label = fnLabel(snapshot, hit.fn);
  return {
    kind: 'promise',
    key: `promise · ${label} · ${owner}`,
    fn: label,
    owner,
    why: hit.named
      ? `${where} handler (or its module) named like a loop`
      : `${where} handler keeps a retry counter`,
    chain,
    counters: counterVars(hit.fn),
    exampleId,
  };
}

/** The retry / poll loops pending in one snapshot. */
export function retryLoops(snapshot: IHeapSnapshot): LoopHit[] {
  const labeler = cachedPathLabeler(snapshot);
  const out: LoopHit[] = [];
  // Linked pending promises first: a retry step is often in the middle of a
  // chain (held only by the reaction of the step before), so every member's
  // handlers are read, and the row is the chain's root.
  const covered = new Set<number>();
  for (const c of promiseChains(snapshot)) {
    const members: IHeapNode[] = [];
    for (const id of c.memberIds) {
      covered.add(id);
      const n = snapshot.getNodeById(id);
      if (n != null) members.push(n);
    }
    const ordered = [c.head, ...members.filter(m => m.id !== c.head.id)];
    const hit = loopHandler(snapshot, ordered);
    if (hit == null) continue;
    out.push(
      promiseLoop(
        snapshot,
        labeler.labelOf(c.root),
        hit,
        reactionChain(members).reactions,
        c.root.id,
        `a chain member's (depth ${c.depth})`,
      ),
    );
  }
  for (const root of reactionChainRoots(snapshot)) {
    if (covered.has(root.node.id)) continue;
    const hit = loopHandler(snapshot, [root.node]);
    if (hit == null) continue;
    out.push(
      promiseLoop(
        snapshot,
        labeler.labelOf(root.node),
        hit,
        root.chain,
        root.node.id,
        "the root's",
      ),
    );
  }
  const timers = new Map<string, LoopHit>();
  for (const t of pendingTimers(snapshot)) {
    const fn = t.callback;
    const self = reschedulesItself(snapshot, fn);
    const label = fnLabel(snapshot, fn);
    if (!self && !loopNamed(snapshot, fn)) continue;
    const owner = labeler.labelOf(fn);
    const key = `timer · ${label} · ${owner}`;
    const seen = timers.get(key);
    if (seen != null) {
      seen.chain++;
      continue;
    }
    timers.set(key, {
      kind: 'timer',
      key,
      fn: label,
      owner,
      why: self
        ? `${t.kind} callback reschedules itself`
        : `${t.kind} callback named like a loop`,
      chain: 1,
      counters: counterVars(fn),
      exampleId: t.node.id,
    });
  }
  out.push(...timers.values());
  // One row per key: the longest chain of that loop.
  const byKey = new Map<string, LoopHit>();
  for (const h of out) {
    const prev = byKey.get(h.key);
    if (prev == null || h.chain > prev.chain) byKey.set(h.key, h);
  }
  return [...byKey.values()].sort((a, b) => b.chain - a.chain);
}

interface RungLoops {
  label: string;
  loops: Map<string, LoopHit>;
  numbers: boolean;
}

async function scanRung(p: string, label: string): Promise<RungLoops> {
  return withSnapshotAt(p, snap => ({
    label,
    loops: new Map(retryLoops(snap).map(h => [h.key, h])),
    numbers: numbersCaptured(snap),
  }));
}

const esc = (t: string): string => t.replace(/\|/g, '\\|');

function counterCell(h: LoopHit | undefined, numbers: boolean): string {
  if (h == null || h.counters.length === 0) return '—';
  return h.counters
    .map(
      c =>
        `${c.name} = ${c.value != null ? formatNumber(c.value) : numbers ? '?' : 'numbers not captured'}`,
    )
    .join(', ');
}

export function loopTable(
  rungs: readonly RungLoops[],
  settle: RungLoops | null,
  top: number,
): {
  lines: string[];
  rows: Array<Record<string, unknown>>;
  total: number;
  pendingAtSettle: number;
} {
  const last = rungs[rungs.length - 1];
  const keys = new Set<string>();
  for (const r of rungs) for (const k of r.loops.keys()) keys.add(k);
  if (settle != null) for (const k of settle.loops.keys()) keys.add(k);
  const pendingAtSettle = [...keys].filter(k => settle?.loops.has(k)).length;
  const ordered = [...keys]
    .sort(
      (a, b) =>
        (last.loops.get(b)?.chain ?? 0) - (last.loops.get(a)?.chain ?? 0),
    )
    .slice(0, top);
  const head = [
    '| Loop | Kind | Owner | Attempt counter | ' +
      rungs.map(r => `${esc(clampLabel(r.label, 24))}`).join(' | ') +
      (settle != null ? ' | settle | At settle' : '') +
      ' | Why |',
    '| --- | --- | --- | --- | ' +
      rungs.map(() => '---:').join(' | ') +
      (settle != null ? ' | ---: | ---' : '') +
      ' | --- |',
  ];
  const rows: Array<Record<string, unknown>> = [];
  const body = ordered.map(k => {
    const h =
      settle?.loops.get(k) ??
      last.loops.get(k) ??
      ([...rungs]
        .reverse()
        .map(r => r.loops.get(k))
        .find(x => x != null) as LoopHit);
    const series = rungs.map(r => r.loops.get(k)?.chain ?? null);
    const atSettle = settle != null ? (settle.loops.get(k) ?? null) : undefined;
    const pending =
      atSettle === undefined ? null : atSettle != null ? 'PENDING' : 'gone';
    rows.push({
      key: k,
      kind: h.kind,
      fn: h.fn,
      owner: h.owner,
      counters: (atSettle ?? h).counters,
      chain: series,
      settle_chain: atSettle === undefined ? null : (atSettle?.chain ?? 0),
      pending_at_settle: pending === 'PENDING',
      why: h.why,
      example_id: h.exampleId,
    });
    return (
      `| \`${esc(clampLabel(h.fn, 50))}\` | ${h.kind} | \`${esc(clampLabel(h.owner, 70))}\` | ${esc(counterCell(atSettle ?? h, (settle ?? last).numbers))} | ` +
      series.map(v => (v == null ? '—' : formatNumber(v))).join(' | ') +
      (settle != null
        ? ` | ${atSettle != null ? formatNumber(atSettle.chain) : '0'} | ${pending === 'PENDING' ? '**PENDING**' : 'gone'}`
        : '') +
      ` | ${h.why} (@${h.exampleId}) |`
    );
  });
  return {lines: [...head, ...body], rows, total: keys.size, pendingAtSettle};
}

const NOTE =
  '_Per rung: the reaction-chain length of a promise loop (each parked attempt adds reactions behind the one root promise; memlab_pending_promises prints the same chain), or the number of pending timers of a timer loop. **PENDING** at settle: the loop is still waiting once the app idled; one that also grows per rung, or carries a growing attempt counter, is a loop a fault or a stall left retrying. A counter reads `numbers not captured` when the capture has no numeric values. Scope capture alone does not prove timer rescheduling: unnamed timers need a direct scheduling call in captured source (up to 16 KiB per callback); missing or truncated source and indirect scheduling are not classified as loops._';

export function registerRetryLoops(server: McpServer): void {
  server.tool(
    'memlab_retry_loops',
    'Pending retry / poll / backoff loops: a promise loop (a pending root whose `.then` handler is named like a loop — retry, poll, backoff, reconnect, loop — or keeps an attempt counter in its own scope, the chain of parked attempts behind it walked as memlab_pending_promises does) and a self-rescheduling timer (a pending setTimeout / scheduler / browser timer whose captured callback source schedules itself, or is named like a loop). One row per loop: its owner, the attempt counter its scope keeps (numeric when the capture has numbers), the chain length per rung, and whether it is still pending at settle. With no ladder, reads the active snapshot (or `snapshot`). A loop is one promise or one timer at any moment, so promise and timer counts read it as 1 while its backlog grows.',
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          'Round directory with run.json (driven rungs and settle rung).',
        ),
      paths: z
        .array(z.string())
        .optional()
        .describe(
          'Rung files or resident handles, oldest first; a file named `*settle*` is the settle rung.',
        ),
      handles: z
        .array(z.string())
        .optional()
        .describe('Resident snapshot handles, oldest first.'),
      segment: z
        .number()
        .int()
        .optional()
        .describe('The segment of a split run_dir.'),
      snapshot: z
        .string()
        .optional()
        .describe(
          'Without a ladder: the one snapshot to read (default the active one).',
        ),
      include_settle: z
        .boolean()
        .default(true)
        .describe('Read the settle rung named in run.json (default true).'),
      top: z
        .number()
        .int()
        .min(1)
        .max(200)
        .default(30)
        .describe('Rows to print.'),
    },
    async params => {
      try {
        const given = [...(params.paths ?? []), ...(params.handles ?? [])];
        const ladder =
          (params.run_dir != null && params.run_dir !== '') || given.length > 0;
        if (!ladder) {
          const one = async () => {
            const snap = getSnapshot({allowLight: true});
            return {
              label: 'snapshot',
              loops: new Map(retryLoops(snap).map(h => [h.key, h])),
              numbers: numbersCaptured(snap),
            };
          };
          const r =
            params.snapshot != null
              ? await withSnapshotRef(params.snapshot, one)
              : await one();
          if (r.loops.size === 0) {
            return structuredResult(
              '## Retry loops\n\nNo pending retry, poll or backoff loop found.',
              {rows: []},
            );
          }
          const t = loopTable([r], null, params.top);
          return structuredResult(
            ['## Retry loops', '', ...t.lines, '', NOTE].join('\n'),
            {rows: t.rows},
          );
        }
        const lad = ladderOf({
          run_dir: params.run_dir,
          paths: params.paths,
          handles: params.handles,
          segment: params.segment,
          include_settle: params.include_settle,
          top: params.top,
        });
        const rungs: RungLoops[] = [];
        for (const p of lad.driven)
          rungs.push(await scanRung(p, p.replace(/^.*\//, '')));
        const settle =
          lad.settlePath != null
            ? await scanRung(lad.settlePath, 'settle')
            : null;
        const any =
          rungs.some(r => r.loops.size > 0) || (settle?.loops.size ?? 0) > 0;
        if (!any) {
          return structuredResult(
            `## Retry loops (${rungs.length} rungs${settle != null ? ' + settle' : ''})\n\nNo pending retry, poll or backoff loop on any rung.`,
            {rows: []},
          );
        }
        const t = loopTable(rungs, settle, params.top);
        const pendingAtSettle = t.pendingAtSettle;
        return structuredResult(
          [
            `## Retry loops (${rungs.length} rungs${settle != null ? ' + settle' : ''}): ${formatNumber(t.total)} loop(s)${settle != null ? `, ${formatNumber(pendingAtSettle)} pending at settle` : ''}${t.rows.length < t.total ? ` (${formatNumber(t.rows.length)} shown)` : ''}`,
            '',
            ...(lad.settleNote != null
              ? [`> ⚠️ **Settle:** ${lad.settleNote}`, '']
              : []),
            ...t.lines,
            '',
            NOTE,
          ].join('\n'),
          {rows: t.rows},
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
