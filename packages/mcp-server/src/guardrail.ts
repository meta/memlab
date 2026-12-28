/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import crypto from 'crypto';
import {z} from 'zod';
import {
  snapshotParam,
  takesSnapshotParam,
  snapshotRefConflict,
  withSnapshotRef,
} from './snapshot-ref.js';
import {
  runWithRungStats,
  sessionRungCap,
  sessionRungCapFixed,
} from './snapshot-borrow.js';
import {
  AUTO_JOB_TOOLS,
  attachedJobReply,
  autoJobReply,
  backgroundByDefault,
  backgroundParam,
  shouldAutoJob,
  waitParam,
} from './auto-job.js';
import {
  jobKey,
  MAX_STATUS_WAIT_MS,
  runningJobFor,
  startJob,
  waitForJob,
} from './tools/jobs.js';
import {
  noteAnswered,
  noteCallStarted,
  stallBefore,
  startStallWatch,
  waitNote,
} from './loop-stall.js';
import {trackSdkTool} from './toolsets.js';
import {toolsetsOf} from './tools/tools-index.js';
import {
  evictionSeq,
  evictionsSince,
  peakRss,
  recordCall,
  recordCallError,
  recordCallTimeout,
} from './perf-stats.js';
import {withFeedbackPointer} from './feedback.js';
import {toolAnnotations} from './tool-annotations.js';
import {
  getSnapshotMetadata,
  isCachedHandle,
  isTerse,
  listSnapshots,
  shouldEmitNote,
} from './heap-state.js';
import {makeProgressReporter, runWithProgress} from './progress.js';
import {runWithReadScope} from './read-scope.js';
import {setClientNameSource} from './analysis-backend.js';
import {recordFiles, withToolCallRecord} from './session-record.js';
import {withFileSizeLimit} from './file-size-scope.js';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  beginAnalysisBudget,
  endAnalysisBudget,
  runWithOwnBudget,
  getAnalysisTimeoutMs,
  activeElapsedMs,
  activeTimeoutMs_,
  ScanTimeoutError,
} from './analysis-budget.js';
import {errorResult, toolResult} from './utils.js';
import {meterOn, scaffoldOn} from './harness-profile.js';
import {
  markdownToJson,
  rowsFormatParam,
  stripNextSteps,
  terseText,
} from './terse-output.js';
import {getRegisteredTool, recordToolHandler} from './tool-registry.js';
import {ROUND_PARAM, translateAliases} from './param-aliases.js';
import {noteRunJsonRead} from './run-manifest.js';
import {
  spannedIsolates,
  spanningRecordFields,
  withSpanningCaveat,
} from './spanning-caveat.js';
import {
  runDevRoots,
  withDevRootsNote,
  withRunDevRoots,
} from './dev-root-scope.js';
import {resolveRoundDir} from './round-index.js';
import {withSegmentEach} from './segment-each.js';
import {
  invalidParamMessage,
  invalidParams,
  schemaPointer,
  unknownParamMessage,
} from './param-messages.js';

export {translateAliases};

type AnyFn = (...a: unknown[]) => unknown;

/**
 * Install a process-wide wall-clock guardrail around every tool call.
 *
 * Monkey-patches `server.tool` so each registered handler is wrapped: a budget
 * is armed for the call (per-call `timeout_ms` arg > MEMLAB_ANALYSIS_TIMEOUT_MS
 * env > 90s default), the heap-iteration funnels (see heap-state.ts) feed it,
 * and if the budget trips the handler's loop throws a {@link ScanTimeoutError}
 * which we convert into a clean "analysis stopped" result instead of letting a
 * runaway scan wedge / OOM the server.
 *
 * Must be called BEFORE the tools are registered so they register wrapped.
 */

/**
 * Parameters the caller passed that the tool does not declare.
 *
 * `timeout_ms` is universally accepted — the guardrail reads it off every call
 * whether or not a given tool declares it — so it is never reported.
 */
/** `note` as the last paragraph of a tool result. */
function appendNote(result: unknown, note: string): unknown {
  const r = result as {content?: Array<{type: string; text?: string}>} | null;
  if (r == null || typeof r !== 'object') return result;
  if (!Array.isArray(r.content)) r.content = [];
  r.content.push({type: 'text', text: note});
  return r;
}

export function unknownParamNames(
  params: unknown,
  shape: Record<string, unknown>,
): Array<{key: string; suggestion: string | null}> {
  if (params == null || typeof params !== 'object' || Array.isArray(params)) {
    return [];
  }
  const known = Object.keys(shape);
  const knownSet = new Set([...known, 'timeout_ms']);
  const out: Array<{key: string; suggestion: string | null}> = [];
  for (const key of Object.keys(params as Record<string, unknown>)) {
    if (knownSet.has(key)) continue;
    out.push({key, suggestion: closestKey(key, known)});
  }
  return out;
}

/**
 * The declared parameter a typo most likely meant, or null when nothing is
 * close enough. Deliberately conservative: a wrong suggestion sends the caller
 * down a worse path than no suggestion.
 */
function closestKey(key: string, known: string[]): string | null {
  const lower = key.toLowerCase();
  for (const meant of PARAM_SYNONYMS[lower] ?? []) {
    if (known.includes(meant)) return meant;
  }
  let best: string | null = null;
  let bestScore = Infinity;
  for (const candidate of known) {
    const c = candidate.toLowerCase();
    if (c === lower) return candidate;
    // Substring either way catches the common shapes: `shape` vs `properties`
    // is not a typo, but `class` vs `class_name` and `path` vs `paths` are.
    if (c.includes(lower) || lower.includes(c)) {
      const score = Math.abs(c.length - lower.length);
      if (score < bestScore) {
        bestScore = score;
        best = candidate;
      }
    }
  }
  if (best != null || lower.length < 5) return best;
  // A transposed or dropped letter (`snaphsot`, `run_dr`).
  for (const candidate of known) {
    const d = editDistance(lower, candidate.toLowerCase());
    if (d <= 2 && d < bestScore) {
      bestScore = d;
      best = candidate;
    }
  }
  return best;
}

/**
 * Names that mean a parameter but share no letters with it, for the
 * "did you mean" hint only: their values differ, so they are never rewritten.
 */
const PARAM_SYNONYMS: Record<string, string[]> = {
  depth: ['profile'],
  level: ['profile'],
  mode: ['profile', 'action'],
  probe_set: ['probes'],
  probeset: ['probes'],
  max: ['limit', 'top'],
  count: ['limit', 'top'],
  n: ['limit', 'top'],
};

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({length: b.length + 1}, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Refuse a tool call that passes a parameter the tool does not declare.
 *
 * This has to sit at the REQUEST level, not around the handler: the SDK builds
 * `z.object(shape)` from each tool's shape, and a plain `z.object` STRIPS
 * unknown keys, so by the time a handler runs the offending key is already
 * gone. Wrapping the handler therefore cannot see it — which is exactly why the
 * behaviour went unnoticed.
 *
 * The cost of ignoring it is a wrong answer that looks right. Measured:
 * `memlab_retainer_summary({class_name: "Object", typename: "CIXLoggerOutput"})`
 * — `retainer_summary` has no `typename`, so the filter silently vanished and
 * the call sampled 60 arbitrary `Object`s. The output was read as the retainer
 * structure of the typename population, and nothing in it said otherwise. A
 * caller cannot detect this by inspection; only the server can.
 *
 * `McpServer` installs its own `tools/call` handler lazily on first tool
 * registration, so this patches `setRequestHandler` (before any tool registers)
 * and wraps whatever handler is installed, rather than replacing it.
 */
/**
 * A tool result refusing the call's parameters: nothing ran, so it is an
 * error result (`isError`), which a script reads as a failed call. It is
 * still a result, not the protocol error the client pads with the schema.
 */
function refusal(text: string) {
  return {...toolResult(text, null), isError: true};
}

/** The job a `memlab_job_status` request collects, else null. */
function collectedJobId(request: unknown): string | null {
  const params = (
    request as {params?: {name?: unknown; arguments?: {job_id?: unknown}}}
  )?.params;
  const id = params?.arguments?.job_id;
  return params?.name === 'memlab_job_status' && typeof id === 'string'
    ? id
    : null;
}

function installUnknownParamRejection(server: McpServer): void {
  const inner = (server as unknown as {server?: {setRequestHandler?: AnyFn}})
    .server;
  if (inner == null || typeof inner.setRequestHandler !== 'function') {
    // A future SDK could restructure this. Losing the check is acceptable;
    // throwing here and taking the whole server down with it is not.
    return;
  }
  const origSet = inner.setRequestHandler.bind(inner) as AnyFn;
  (inner as {setRequestHandler: AnyFn}).setRequestHandler = (
    ...setArgs: unknown[]
  ) => {
    const [schema, handler, ...rest] = setArgs;
    if (typeof handler !== 'function') return origSet(...setArgs);
    const call = handler as AnyFn;
    const wrapped = async (request: unknown, extra: unknown) => {
      const isCall =
        (request as {method?: string} | undefined)?.method === 'tools/call';
      // Read before anything else runs: the block, if any, is behind us.
      const waited = isCall
        ? waitNote(stallBefore(), collectedJobId(request))
        : null;
      const callId = isCall
        ? noteCallStarted(
            String(
              (request as {params?: {name?: unknown}}).params?.name ?? 'tool',
            ),
          )
        : null;
      let result: unknown;
      try {
        result = await handle(request, extra);
      } finally {
        // A rejected call was answered too (with the error).
        if (isCall) noteAnswered(Date.now(), callId);
      }
      return waited == null ? result : appendNote(result, waited);
    };
    const handle = async (request: unknown, extra: unknown) => {
      const req = request as
        | {method?: string; params?: {name?: string; arguments?: unknown}}
        | undefined;
      if (req?.method === 'tools/call' && req.params?.name != null) {
        const registered = getRegisteredTool(String(req.params.name));
        const shape = registered?.shape;
        if (shape != null) {
          const translated = translateAliases(req.params.arguments, shape);
          if (translated != null && 'error' in translated) {
            // A refusal read no snapshot, so it names none.
            return refusal(
              `⚠ ${translated.error}\n\n${schemaPointer(req.params.name)}`,
            );
          }
          const args = translated?.args ?? req.params.arguments;
          const unknown = unknownParamNames(args, shape);
          if (unknown.length > 0) {
            return refusal(
              unknownParamMessage(req.params.name, unknown, shape),
            );
          }
          // The SDK would reject these too, as a protocol error the client
          // answers with the tool's whole input schema; a plain reply that
          // names the parameter and its type is shorter and says more.
          const issues = invalidParams(args, shape);
          if (issues != null) {
            return refusal(
              invalidParamMessage(req.params.name, issues, args, shape),
            );
          }
          if (translated != null && translated.notes.length > 0) {
            const result = (await call(
              {...req, params: {...req.params, arguments: args}},
              extra,
            )) as {content?: Array<{type: string; text?: string}>};
            const note = {
              type: 'text',
              text: `_Read ${translated.notes.join('; ')}._`,
            };
            if (result == null) return toolResult(note.text, null);
            if (Array.isArray(result.content)) result.content.unshift(note);
            else result.content = [note];
            return result;
          }
        }
      }
      return call(request, extra);
    };
    return origSet(schema, wrapped, ...rest);
  };
}

/** Explanatory paragraphs shorter than this are never touched. */
const STANDING_NOTE_MIN_CHARS = 160;

/**
 * Drop explanatory paragraphs the session has already been shown.
 *
 * The same italic notes — what the Dev-only column means, why settle matters,
 * how newest-cohort voting works — printed on every call of every tool, and
 * a sweep calls `leak_report` dozens of times. A paragraph (blank-line
 * delimited) that starts with `_` or `> ` and is at least 160 characters is
 * keyed by its exact text: printed the first time, replaced by one pointer
 * line after that. A note carrying this call's numbers has different text
 * and still prints. Under the session `terse` flag, a long note is also cut to
 * its first sentence on first sight.
 */
function trimStandingNotes(result: unknown): unknown {
  if (process.env.MEMLAB_REPEAT_NOTES === '1') return result;
  const content = (result as {content?: Array<{type: string; text?: string}>})
    ?.content;
  if (!Array.isArray(content)) return result;
  const terse = isTerse();
  let dropped = 0;
  for (const c of content) {
    if (c.type !== 'text' || typeof c.text !== 'string') continue;
    if (c.text.trimStart().startsWith('{')) continue;
    const paras = c.text.split(/\n{2,}/);
    const kept: string[] = [];
    for (const para of paras) {
      const t = para.trim();
      const isNote =
        (t.startsWith('_') || t.startsWith('> ')) &&
        t.length >= STANDING_NOTE_MIN_CHARS;
      if (!isNote) {
        kept.push(para);
        continue;
      }
      const key = `para:${crypto.createHash('sha1').update(t).digest('hex')}`;
      if (!shouldEmitNote(key)) {
        dropped++;
        continue;
      }
      if (terse) {
        // A sentence end is a terminator before a capitalised word, a closing
        // `_`, or the end; `e.g.` and `run_dir.` mid-sentence are not one.
        const first = /^(.{40,}?[.!?])(?:\s+(?=[A-Z`*(])|_|$)/.exec(t);
        // Only a wholly italic note needs its closing underscore restored; one
        // that merely opens with an italic word would gain a stray `_`.
        const suffix = t.startsWith('_') && t.endsWith('_') ? '…_' : '…';
        // A cut inside `**bold**`, a code span or a link would leave it open
        // for the rest of the message; keep such a note whole.
        const count = (re: RegExp) => (first?.[1].match(re) ?? []).length;
        const balanced =
          first != null &&
          count(/\*\*/g) % 2 === 0 &&
          count(/`/g) % 2 === 0 &&
          count(/\[/g) === count(/\]/g) &&
          count(/\(/g) === count(/\)/g);
        kept.push(
          first != null && balanced && first[1].length < t.length
            ? `${first[1]}${suffix}`
            : para,
        );
      } else {
        kept.push(para);
      }
    }
    c.text = kept.join('\n\n');
  }
  if (dropped > 0) {
    content.push({
      type: 'text',
      text: `_(${dropped} explanatory note(s) already shown in this session were omitted; \`memlab_snapshots({repeat_notes: true})\` prints them again.)_`,
    });
  }
  return result;
}

/** Tools whose `format: "json"` returns `markdownToJson` of their report. */
export const JSON_FORMAT_TOOLS = new Set([
  'memlab_leak_report',
  'memlab_detached_dom',
  'memlab_event_listener_leaks',
  'memlab_react_update_queues',
]);

// Their output is the session's own state or the tool catalog; trimming it
// would hide the very switches a terse session is looking for.
const TERSE_EXEMPT = new Set(['memlab_tools', 'memlab_snapshots']);

type TextResult = {
  content?: Array<{type: string; text?: string}>;
  isError?: boolean;
};

/**
 * The session `terse` flag, applied to every tool's result here so that no
 * tool has to implement it. Runs before `trimStandingNotes`, so a note this
 * drops is not first cut to a sentence and kept.
 */
function terseOutput(name: string, result: unknown): unknown {
  const r = result as TextResult;
  if (!isTerse() || TERSE_EXEMPT.has(name)) return result;
  if (!Array.isArray(r?.content) || r.isError === true) return result;
  for (const c of r.content) {
    if (c.type === 'text' && typeof c.text === 'string') {
      c.text = terseText(c.text);
    }
  }
  return result;
}

/**
 * Tools whose `format: "json"` returns their `structuredContent`: typed rows
 * with raw byte counts and node ids, not a parse of the markdown table.
 */
export const ROW_JSON_TOOLS = new Set([
  'memlab_largest_objects',
  'memlab_class_histogram',
  'memlab_diff_snapshots',
  'memlab_query_objects',
  'memlab_find_nodes_by_class',
  'memlab_retainer_trace',
  'memlab_shape_histogram',
  'memlab_duplicated_strings',
]);

function wantsJson(name: string, params: unknown): boolean {
  return (
    (JSON_FORMAT_TOOLS.has(name) || ROW_JSON_TOOLS.has(name)) &&
    params != null &&
    typeof params === 'object' &&
    (params as {format?: unknown}).format === 'json'
  );
}

/**
 * A per-call `format: "json"` on the tools in `JSON_FORMAT_TOOLS`. Parsed
 * from the untrimmed markdown: the session's terse mode and standing-note
 * trimming are for a reader, and must not change a machine-read report.
 */
function jsonOutput(name: string, params: unknown, result: unknown): unknown {
  const r = result as TextResult & {structuredContent?: unknown};
  if (
    !wantsJson(name, params) ||
    !Array.isArray(r?.content) ||
    r.isError === true
  ) {
    return result;
  }
  if (ROW_JSON_TOOLS.has(name)) {
    const rows = r.structuredContent;
    // A reply with no rows (a node with no path, say) is still JSON.
    const message = r.content
      .filter(c => c.type === 'text' && typeof c.text === 'string')
      .map(c => c.text)
      .join('\n\n');
    r.content = [
      {
        type: 'text',
        text: JSON.stringify(
          rows != null && typeof rows === 'object'
            ? {tool: name, ...rows}
            : {tool: name, message},
        ),
      },
    ];
    return result;
  }
  const markdown = r.content
    .filter(c => c.type === 'text' && typeof c.text === 'string')
    .map(c => c.text)
    .join('\n\n');
  // A report's typed rows, when it returns them: whole names, raw numbers.
  const rows = (r.structuredContent as {rows?: unknown} | null)?.rows;
  r.content = [
    {
      type: 'text',
      text: JSON.stringify({
        ...markdownToJson(name, markdown),
        ...(Array.isArray(rows) ? {rows} : {}),
      }),
    },
  ];
  return result;
}

/** Parameters through which a tool reads snapshot files. */
const FILE_INPUT_KEYS = [
  'paths',
  'run_dir',
  'run_dirs',
  'file_path',
  'baseline',
  'target',
  'compare',
  'compare_to',
];

function readsFiles(key: string): boolean {
  return FILE_INPUT_KEYS.includes(key) || /(^|_)(run_dirs?|paths?)$/.test(key);
}

function fileSizeParam() {
  return z
    .number()
    .optional()
    .describe(
      'Per-file size limit in MB for the snapshots this call reads (default scales with the server heap; MEMLAB_MAX_FILE_SIZE_MB sets it for all calls). Snapshots already loaded are never refused.',
    );
}

function fileLimitOf(params: unknown): number | undefined {
  if (params == null || typeof params !== 'object') return undefined;
  const v = (params as {max_file_size_mb?: unknown}).max_file_size_mb;
  return typeof v === 'number' ? v : undefined;
}

function timeoutParam() {
  return z
    .number()
    .optional()
    .describe(
      'Wall-clock budget for this call in ms (default 90 s, more on heaps over 10M nodes; 0 disables).',
    );
}

type Evicted = ReturnType<typeof evictionsSince>;

/**
 * The server's memory and cache state: RSS (and peak), resident snapshots
 * with how many are cached rungs against the cache cap, and the snapshots
 * evicted during the call with the reason. Terse mode keeps the evictions.
 */
export function serverMemoryLine(evicted: Evicted): string {
  const parts: string[] = [];
  if (!isTerse()) {
    const rssGB = (b: number) => (b / 1024 ** 3).toFixed(1);
    parts.push(
      `server RSS ${rssGB(process.memoryUsage().rss)} GB (peak ${rssGB(peakRss())} GB)`,
    );
    const resident = listSnapshots({includeCached: true});
    const cachedRungs = resident.filter(m => isCachedHandle(m.handle)).length;
    parts.push(
      `${resident.length} resident (rung cache ${cachedRungs}/${sessionRungCap()}${sessionRungCapFixed() ? '' : ' auto'})`,
    );
  }
  if (evicted.count > 0) {
    const shown = evicted.recent.slice(-3).map(e => `${e.file} (${e.reason})`);
    const more = evicted.count - shown.length;
    parts.push(
      `evicted ${shown.join(', ')}${more > 0 ? ` +${more} more` : ''}`,
    );
  }
  return parts.join(' · ');
}

/**
 * Apply each text part of a result through `edit`; other parts are kept.
 */
function mapText(result: unknown, edit: (text: string) => string): unknown {
  const content = (result as {content?: Array<{type: string; text?: string}>})
    ?.content;
  if (!Array.isArray(content)) return result;
  return {
    ...(result as object),
    content: content.map(c =>
      c.type === 'text' && typeof c.text === 'string'
        ? {...c, text: edit(c.text)}
        : c,
    ),
  };
}

/**
 * The per-call meter (`harness-profile.ts` `meterOn`): what the call took and,
 * unless the rung line already said it, the server's memory and resident
 * snapshots, so a model that manages its own budget sees what each call cost.
 */
export function withMeter<T>(
  result: T,
  ms: number,
  memoryShown: boolean,
  evicted: Evicted,
): T {
  const content = (result as {content?: Array<{type: string; text?: string}>})
    ?.content;
  if (!Array.isArray(content) || content.length === 0) return result;
  const last = content[content.length - 1];
  if (last.type !== 'text' || typeof last.text !== 'string') return result;
  const memory = memoryShown ? '' : serverMemoryLine(evicted);
  const line = [`meter: ${(ms / 1000).toFixed(1)} s`, memory]
    .filter(Boolean)
    .join(' · ');
  return {
    ...result,
    content: [
      ...content.slice(0, -1),
      {...last, text: `${last.text}\n\n_${line}_`},
    ],
  };
}

/**
 * `re-parsed N evicted rung(s) (Xs)`, or '' when the call re-parsed none: a
 * caller that sees it can batch per-rung work into one call, or raise the
 * cache (`MEMLAB_SESSION_RUNGS`).
 */
export function reparseNote(r: {count: number; ms: number}): string {
  if (r.count === 0) return '';
  return `re-parsed ${r.count} evicted rung(s) (${(r.ms / 1000).toFixed(0)}s): batch per-rung work in one call (\`memlab_batch\`, the battery) or raise MEMLAB_SESSION_RUNGS`;
}

/**
 * `rungs: k cached / n parsed` under a result that read snapshot files, so a
 * slow call says whether it paid for parsing, followed by the server's memory
 * and cache state (`serverMemoryLine`), which says why.
 */
export function withRungLine<T>(
  result: T,
  parsed: number,
  cached: number,
  evicted: Evicted = {count: 0, recent: []},
  reparsed: {count: number; ms: number} = {count: 0, ms: 0},
): T {
  if (parsed + cached === 0) return result;
  const content = (result as {content?: Array<{type: string; text?: string}>})
    ?.content;
  if (!Array.isArray(content) || content.length === 0) return result;
  const last = content[content.length - 1];
  if (last.type !== 'text' || typeof last.text !== 'string') return result;
  return {
    ...result,
    content: [
      ...content.slice(0, -1),
      {
        ...last,
        text: `${last.text}\n\n_${[`rungs: ${cached} cached / ${parsed} parsed`, reparseNote(reparsed), serverMemoryLine(evicted)].filter(Boolean).join(' · ')}_`,
      },
    ],
  };
}

/**
 * A call naming a round (`run_dir`, or `round`) records its run.json as the
 * one read last, so a later live tool attaches to that round's browser.
 */
export function noteRoundRead(params: unknown): void {
  if (params == null || typeof params !== 'object') return;
  const p = params as {run_dir?: unknown; round?: unknown};
  for (const ref of [p.run_dir, p.round]) {
    if (typeof ref !== 'string' || ref === '') continue;
    try {
      noteRunJsonRead(resolveRoundDir(ref));
    } catch {
      // The tool reports a round it cannot find.
    }
    return;
  }
}

export function installAnalysisGuardrail(server: McpServer): void {
  startStallWatch();
  installUnknownParamRejection(server);
  setClientNameSource(() => server.server.getClientVersion()?.name);
  const origTool = (server.tool as AnyFn).bind(server) as AnyFn;
  (server as unknown as {tool: AnyFn}).tool = (...toolArgs: unknown[]) => {
    const name = String(toolArgs[0]);
    const lastIdx = toolArgs.length - 1;
    const handler = toolArgs[lastIdx];
    let params: string[] = [];
    if (typeof handler === 'function') {
      // `segment: "each"` (the default on an A/B round) runs a ladder tool
      // once per segment, here, so every caller gets it.
      const inner = withSegmentEach(name, handler as AnyFn) as AnyFn;
      // Index the raw handler plus its zod shape so tools can dispatch to each
      // other in-process without re-entering the budget, and without losing the
      // schema defaults the SDK would normally apply (see tool-registry.ts).
      // Registration is tool(name, description?, shape?, handler): the shape is
      // whatever plain object sits immediately before the handler.
      const maybeShape = lastIdx > 0 ? toolArgs[lastIdx - 1] : undefined;
      const shape =
        maybeShape != null &&
        typeof maybeShape === 'object' &&
        !Array.isArray(maybeShape)
          ? (maybeShape as Record<string, unknown>)
          : null;
      const statelessSnapshot =
        shape != null && takesSnapshotParam(name, shape);
      // A tool whose own `background` defaults to true: a job is not forced.
      const jobByDefault =
        shape != null && backgroundByDefault(shape.background);
      if (statelessSnapshot && shape != null) shape.snapshot = snapshotParam();
      // Declared on every tool: argument parsing drops undeclared keys, so a
      // `timeout_ms` the shape does not name never reaches the budget below.
      if (shape != null && !('timeout_ms' in shape)) {
        shape.timeout_ms = timeoutParam();
      }
      // One way to name a round on every tool that reads one; the request
      // handler reads it as `run_dir` (param-aliases.ts).
      if (shape != null && 'run_dir' in shape && !('round' in shape)) {
        shape.round = ROUND_PARAM;
      }
      // Declared here for every typed-rows tool, so the list below and the
      // tools' schemas cannot drift apart.
      if (shape != null && ROW_JSON_TOOLS.has(name) && !('format' in shape)) {
        shape.format = rowsFormatParam;
      }
      if (
        shape != null &&
        !('max_file_size_mb' in shape) &&
        Object.keys(shape).some(readsFiles)
      ) {
        shape.max_file_size_mb = fileSizeParam();
      }
      if (
        shape != null &&
        AUTO_JOB_TOOLS.has(name) &&
        !('background' in shape)
      ) {
        shape.background = backgroundParam();
      }
      if (shape != null && AUTO_JOB_TOOLS.has(name) && !('wait_s' in shape)) {
        shape.wait_s = waitParam(MAX_STATUS_WAIT_MS / 1000);
      }
      recordToolHandler(name, inner, shape);
      if (shape != null) params = Object.keys(shape);
      // tool(name, [description,] shape, handler) → insert the annotations
      // between the shape and the handler; the SDK has an overload for both
      // forms. Registrations without a shape keep their form: there is no
      // annotations overload for them.
      const hasAnnotations =
        lastIdx >= 4 && typeof toolArgs[lastIdx - 1] === 'object';
      if (shape != null && !hasAnnotations) {
        toolArgs.splice(lastIdx, 0, toolAnnotations(name, params));
      }
      const handlerIdx = toolArgs.length - 1;
      const takesSegment = shape != null && 'segment' in shape;
      const guarded = (...hArgs: unknown[]): Promise<unknown> =>
        runWithOwnBudget(async () => {
          const dev = runDevRoots(hArgs[0]);
          return withDevRootsNote(
            await withRunDevRoots(dev.roots, () => guardedCall(...hArgs)),
            dev.note,
          );
        });
      const guardedCall = async (...hArgs: unknown[]): Promise<unknown> => {
        // The SDK calls handler(args, extra) for schema tools, handler(extra)
        // otherwise. Read an optional per-call timeout_ms off the params.
        const params = hArgs[0];
        noteRoundRead(params);
        const spans = spannedIsolates(params, takesSegment);
        const spanFields = spanningRecordFields(spans, params);
        const override =
          params && typeof params === 'object' && 'timeout_ms' in params
            ? (params as {timeout_ms?: unknown}).timeout_ms
            : undefined;
        const timeoutMs = getAnalysisTimeoutMs(
          typeof override === 'number' ? override : undefined,
          getSnapshotMetadata()?.nodeCount ?? 0,
        );
        beginAnalysisBudget(timeoutMs, typeof override !== 'number');
        // Timed in `finally`, so calls that time out or throw count too.
        const started = Date.now();
        const startEvictionSeq = evictionSeq();
        // A call promoted to a job is counted by the job, when it ends.
        let promoted = false;
        try {
          // `extra` is the second argument for a schema tool, the first
          // otherwise.
          const extra = hArgs.length > 1 ? hArgs[1] : hArgs[0];
          const ref =
            statelessSnapshot &&
            params != null &&
            typeof params === 'object' &&
            typeof (params as {snapshot?: unknown}).snapshot === 'string'
              ? (params as {snapshot: string}).snapshot
              : null;
          const conflict =
            ref != null ? snapshotRefConflict(params as object) : null;
          if (conflict != null) return errorResult(new Error(conflict));
          // The same output shaping for a foreground call and a promoted job.
          // A job's result is not shown until `memlab_job_status` returns it,
          // and that reply is trimmed then: trimmed here too, a note would be
          // marked as shown and dropped from the only reply that carries it.
          const finish = (
            result: unknown,
            rungs: {parsed: number; cached: number},
            evicted: Evicted,
            reparsed?: {count: number; ms: number},
            shownNow = true,
          ): unknown => {
            if (wantsJson(name, params)) {
              return withSpanningCaveat(
                jsonOutput(name, params, result),
                spans,
              );
            }
            // Scaffold groups (`harness-profile.ts`): next-call pointers and
            // the digest of repeated notes can each be turned off.
            let shaped = terseOutput(name, result);
            if (!scaffoldOn('pointers'))
              shaped = mapText(shaped, stripNextSteps);
            if (shownNow && scaffoldOn('digests')) {
              shaped = trimStandingNotes(shaped);
            }
            shaped = withRungLine(
              shaped,
              rungs.parsed,
              rungs.cached,
              evicted,
              reparsed,
            );
            if (meterOn()) {
              shaped = withMeter(
                shaped,
                Date.now() - started,
                rungs.parsed + rungs.cached > 0,
                evicted,
              );
            }
            return withSpanningCaveat(
              withFeedbackPointer(name, shaped, () => recordFiles().length > 0),
              spans,
            );
          };
          const est = shouldAutoJob(name, params);
          const key = est != null ? jobKey(name, params) : null;
          const running = key != null ? runningJobFor(key) : null;
          if (running != null) {
            return toolResult(
              attachedJobReply(name, running.id, running.startedAt),
              null,
            );
          }
          if (est != null) {
            const job = startJob(
              name,
              async jobExtra => {
                const jobStarted = Date.now();
                let failed = true;
                try {
                  const {result, stats, evicted, reparsed} =
                    await runWithRungStats(() =>
                      withFileSizeLimit(fileLimitOf(params), () =>
                        runWithReadScope(() =>
                          withToolCallRecord(
                            name,
                            params,
                            async () =>
                              ref != null
                                ? withSnapshotRef(ref, () =>
                                    inner(params, jobExtra),
                                  )
                                : inner(params, jobExtra),
                            spanFields,
                          ),
                        ),
                      ),
                    );
                  const out = finish(result, stats, evicted, reparsed, false);
                  failed =
                    (out as {isError?: unknown} | null)?.isError === true;
                  return out;
                } catch (e) {
                  // As in the foreground: a timeout is counted as one, not
                  // as an error.
                  if (e instanceof ScanTimeoutError) {
                    recordCallTimeout();
                    failed = false;
                  }
                  throw e;
                } finally {
                  recordCall(name, Date.now() - jobStarted);
                  if (failed) recordCallError();
                }
              },
              key,
              {predictedMs: est.ms},
            );
            if (typeof job !== 'string') {
              promoted = true;
              const waitS = (params as {wait_s?: unknown}).wait_s;
              if (typeof waitS === 'number' && waitS > 0) {
                await waitForJob(
                  job,
                  Math.min(waitS * 1000, MAX_STATUS_WAIT_MS),
                );
                if (job.status !== 'running') {
                  job.retrieved = true;
                  return job.result;
                }
              }
              return toolResult(
                autoJobReply(
                  name,
                  job.id,
                  est,
                  (params as {background?: unknown}).background === true,
                  jobByDefault,
                ),
                null,
              );
            }
            // No free job slot: run in the foreground as before.
          }
          const {
            result,
            stats: rungs,
            evicted,
            reparsed,
          } = await runWithRungStats(() =>
            runWithProgress(
              makeProgressReporter(extra, name.replace(/^memlab_/, '')),
              () =>
                withFileSizeLimit(fileLimitOf(params), () =>
                  runWithReadScope(() =>
                    withToolCallRecord(
                      name,
                      params,
                      async () =>
                        ref != null
                          ? withSnapshotRef(ref, () => inner(...hArgs))
                          : inner(...hArgs),
                      spanFields,
                    ),
                  ),
                ),
            ),
          );
          return finish(result, rungs, evicted, reparsed);
        } catch (e) {
          if (e instanceof ScanTimeoutError) {
            recordCallTimeout();
            const ran = Math.round(activeElapsedMs() / 1000);
            const limit = Math.round((activeTimeoutMs_() || timeoutMs) / 1000);
            const memory = serverMemoryLine(evictionsSince(startEvictionSeq));
            const memoryTail = memory !== '' ? `\n\n_${memory}_` : '';
            return toolResult(
              `⚠ Analysis stopped: \`${name}\` exceeded the ${limit}s guardrail (ran ~${ran}s) and was halted to keep the MCP server responsive. No complete result was produced.\n\n` +
                `This usually means the heap is very large. Options:\n` +
                `- Narrow the query with filters (min_count / min_self_size / min_retained_size / a specific name or type).\n` +
                `- For memlab_class_histogram, pass include_retained_size:false for an instant count + self-size histogram.\n` +
                `- Prefer targeted node-id tools (memlab_object_shape, memlab_trace_dominators, memlab_retainer_trace) or memlab_auto_investigate over whole-heap scans.\n` +
                `- Raise the limit for this call where supported (timeout_ms) or globally via the MEMLAB_ANALYSIS_TIMEOUT_MS env var (current default ${limit}s; set 0 to disable).` +
                memoryTail,
            );
          }
          throw e;
        } finally {
          if (!promoted) recordCall(name, Date.now() - started);
          endAnalysisBudget();
        }
      };
      toolArgs[handlerIdx] = async (...hArgs: unknown[]) => {
        let failed = true;
        try {
          const result = await guarded(...hArgs);
          failed = (result as {isError?: unknown} | null)?.isError === true;
          return result;
        } finally {
          if (failed) recordCallError();
        }
      };
    }
    const registered = origTool(...toolArgs);
    trackSdkTool(name, registered, toolsetsOf(name), params);
    return registered;
  };
}
