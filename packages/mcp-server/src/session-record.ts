/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {IHeapEdge, IHeapNode} from '@memlab/core';

import {createHash} from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {currentAgent} from './agent-attribution.js';
import type {RecordAgent} from './agent-attribution.js';
import {analysisBackend, noteAnalysisBackend} from './analysis-backend.js';
import type {AnalysisBackend} from './analysis-backend.js';
import {evalCodeFields} from './code-hash.js';
import {getSnapshotMetadata, sourcePathOf} from './heap-state.js';
import {lastSnapshotReadInScope, noteRoundPath} from './read-scope.js';
import {
  recordsDir,
  recordUploadCommand,
  scheduleRecordUpload,
} from './record-upload.js';
import {SERVER_VERSION} from './server-version.js';

/**
 * Machine-readable records of a session, for a program that wraps the server
 * and keeps what each tool concluded.
 *
 * Records go to `MEMLAB_RECORD_FILE` when it names a file (`memlab-cli
 * --record <file>` sets it). On a host with a records uploader (see
 * `recordUploadCommand`) they also always go to a file of this process in the
 * records directory, whatever launched the server, so every session's rounds
 * are uploaded: a file named outside that directory gets a copy there. Each
 * recording tool appends one JSON line, and every tool call appends a
 * `tool_call` line with its duration and whether it failed. The tool's answer
 * is the same either way.
 *
 * Each record names its `analysis_backend`: `cli` when `memlab-cli` drove the
 * server, `mcp` for any other client (`analysis-backend.ts`).
 *
 * Each record names the round it belongs to: the directory of the snapshot
 * ladder the call read, as a hash of host and path, plus the directory's name
 * and the `app` and `combos` of its `run.json`. A wrapper groups records into
 * rounds by that hash.
 *
 * A record holds verdicts, counts, class names and that round summary. It
 * never holds snapshot paths, string contents or the answer text. The kinds
 * with prose, `finding_note` and `memlab_feedback`, hold only what the agent
 * wrote about a finding or about memlab, after `scrubNote` has hashed what it
 * quoted. A `tool_call` of
 * `memlab_eval` / `memlab_eval_across` also holds the caller's own code: its
 * first 200 characters and a hash of it normalized (`code-hash.ts`), so the
 * eval patterns repeated across sessions can be counted.
 */

/** Bumped when a field changes meaning or goes away; new fields keep it. */
export const RECORD_CONTRACT_VERSION = 1;

export type RecordKind =
  | 'round_audit'
  | 'leak_report'
  | 'verify_fix'
  | 'finding_check'
  | 'optimization'
  | 'retainer_trace'
  | 'finding_note'
  | 'finding_claim'
  | 'memlab_feedback'
  | 'tool_call';

export interface RecordRound {
  key: string;
  label: string | null;
  app: string | null;
  combos: string[];
}

export interface SessionRecord {
  contract: number;
  tool: string;
  kind: RecordKind;
  at: string;
  server_version: string;
  /** How the client reached the server (`analysis-backend.ts`). */
  analysis_backend?: AnalysisBackend;
  /** Who drives the server: runtime, model, effort, harness profile (`agent-attribution.ts`). */
  agent: RecordAgent;
  round?: RecordRound;
  data: Record<string, unknown>;
}

/** `MEMLAB_RECORD_FILE`, when set. */
export function recordFile(): string | null {
  const file = process.env.MEMLAB_RECORD_FILE;
  return file != null && file !== '' ? file : null;
}

let ownFile: {dir: string; file: string} | null = null;
/**
 * The last creation failure reported (directory, call and error code), so a
 * retry that fails alike stays quiet although the file name it tried differs.
 */
let ownFileError: string | null = null;

/**
 * This process's file in the records directory, created owner-only once.
 * A failed creation is retried on the next record, so one transient error
 * (ENOSPC, a network filesystem hiccup) does not end recording.
 */
function ownRecordFile(dir: string): string | null {
  if (ownFile?.dir === dir) return ownFile.file;
  try {
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
    const file = path.join(dir, `${stamp}Z-${process.pid}.jsonl`);
    fs.closeSync(fs.openSync(file, 'a', 0o600));
    ownFile = {dir, file};
    ownFileError = null;
    return file;
  } catch (err) {
    const message = `could not create a session-record file in ${dir}: ${err instanceof Error ? err.message : String(err)}`;
    const {syscall, code} = (err ?? {}) as NodeJS.ErrnoException;
    const key =
      code != null ? `${dir}\0${syscall ?? ''}\0${code}` : `${dir}\0${message}`;
    if (key !== ownFileError) console.error(`memlab: ${message}`);
    ownFileError = key;
    return null;
  }
}

function isInside(file: string, dir: string): boolean {
  const rel = path.relative(dir, path.resolve(file));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Every file a record goes to: `MEMLAB_RECORD_FILE`, plus this process's file
 * in the records directory when the host has an uploader and that file is not
 * already inside it.
 */
export function recordFiles(): string[] {
  const named = recordFile();
  const files = named != null ? [named] : [];
  if (recordUploadCommand() != null) {
    const dir = recordsDir();
    if (named == null || !isInside(named, dir)) {
      const own = ownRecordFile(dir);
      if (own != null) files.push(own);
    }
  }
  return files;
}

/** For tests: forget this process's records file. */
export function resetRecordFilesForTests(): void {
  ownFile = null;
  ownFileError = null;
}

/**
 * Append one record when recording is on, and say whether a file took it.
 * Never throws: a record that cannot be written is reported on stderr, and
 * the wrapper, which knows which tools it called, treats the missing line as
 * a failed session. The record names `round` when given, none for `null`,
 * else the round of the snapshot the call read.
 */
export function noteRecord(
  tool: string,
  kind: RecordKind,
  data: Record<string, unknown>,
  named?: RecordRound | null,
): boolean {
  const files = recordFiles();
  if (files.length === 0) {
    return false;
  }
  const round = named === undefined ? currentRound() : (named ?? undefined);
  const backend = analysisBackend();
  const record: SessionRecord = {
    contract: RECORD_CONTRACT_VERSION,
    tool,
    kind,
    at: new Date().toISOString(),
    server_version: SERVER_VERSION,
    ...(backend != null ? {analysis_backend: backend} : {}),
    agent: currentAgent(),
    ...(round != null ? {round} : {}),
    data,
  };
  const line = JSON.stringify(record) + '\n';
  let written = false;
  for (const file of files) {
    try {
      fs.appendFileSync(file, line);
      written = true;
    } catch (err) {
      console.error(
        `memlab: could not write the ${tool} record to ${file}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // A report closes a round's analysis; per-call lines alone are not worth
  // an upload.
  if (written && kind !== 'tool_call') scheduleRecordUpload();
  return written;
}

function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

/** Node types whose whole name is a value: a string, a regexp's source, a symbol's description, a number. */
const VALUE_NAMED_TYPE = /string|^regexp$|^symbol$|^number$|^bigint$/i;
/** A URL in a name: `Window / https://…`, `system / NativeContext / blob:…`. */
const NAME_URL =
  /\b(?:[a-z][a-z0-9+.-]*:\/\/|(?:about|blob|data|file|javascript|mailto):)[^\s"'<>]*/gi;
/** An attribute value in a DOM node's name (`<div id="…" class="…">`). */
const NAME_ATTRIBUTE = /="([^"]*)"/g;
const CSS_TOKEN = /^-?[A-Za-z_][\w-]{0,63}$/;

/**
 * A heap class name fit for a record. For a node whose name is a value (a
 * string's content, a regexp's source) the label is a short hash: still the
 * same across sessions, so two runs can be matched on it. In any other name,
 * a URL and an attribute value that is not a plain class token are hashed
 * the same way, so `Window / <url>` keeps `Window`.
 */
export function recordLabel(name: string, type: string): string {
  if (VALUE_NAMED_TYPE.test(type)) {
    const kind = /string/i.test(type) ? 'string' : type.toLowerCase();
    return `(${kind} ${shortHash(name)})`;
  }
  const scrubbed = name
    .replace(NAME_ATTRIBUTE, (_, value: string) => {
      const tokens = value
        .split(/\s+/)
        .filter(Boolean)
        .map(token =>
          CSS_TOKEN.test(token) && !DATA_SHAPED.test(token)
            ? token
            : `(value ${shortHash(token)})`,
        );
      return `="${tokens.join(' ')}"`;
    })
    .replace(NAME_URL, url => `(url ${shortHash(url)})`);
  return scrubbed.length > 200 ? `${scrubbed.slice(0, 199)}…` : scrubbed;
}

/** Whether a node type's whole name is a value (`VALUE_NAMED_TYPE`). */
export function isValueNamedType(type: string): boolean {
  return VALUE_NAMED_TYPE.test(type);
}

const IDENTIFIER = /^[A-Za-z_$][\w$]{0,63}$/;
/** A run of digits or of hex in an identifier: an id or a token used as a key. */
const DATA_SHAPED = /\d{4}|[0-9a-f]{16}/i;
/**
 * Element indices below this stay. An object keyed by an integer id (a phone
 * number, an FBID) stores it as an element, so a larger index can be data.
 */
const RECORD_INDEX_MAX = 65_536;

/** Characters a row fingerprint may take before its tail becomes a hash. */
export const ROW_FINGERPRINT_MAX = 256;

/**
 * A leak-report row's fingerprint, `<class>:<type>` with the class as
 * `recordLabel` writes it (the key a record consumer files the row under
 * when no finding names it). Past `ROW_FINGERPRINT_MAX` characters the end
 * is replaced by `#` and a hash of the whole key.
 */
export function rowFingerprint(recordClass: string, type: string): string {
  const key = `${recordClass}:${type}`;
  if (key.length <= ROW_FINGERPRINT_MAX) return key;
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return `${key.slice(0, ROW_FINGERPRINT_MAX - hash.length - 1)}#${hash}`;
}

/**
 * An edge name fit for a record. A small index or a code identifier
 * (`_listeners`, `next`) stays, since it is what a reader fixes. Anything
 * else is a key of an object used as a dictionary, which can be data (a chat
 * id, a URL, `user_8812`), so it becomes a short hash, still the same across
 * sessions.
 */
export function recordEdge(name: string | number): string {
  const text = String(name);
  const kept =
    typeof name === 'number'
      ? Number.isInteger(name) && name >= 0 && name < RECORD_INDEX_MAX
      : IDENTIFIER.test(text) && !DATA_SHAPED.test(text);
  if (kept) return text;
  return `(key ${shortHash(text)})`;
}

/**
 * A module name kept in a record: a code identifier, or one with a numeric
 * id after a colon.
 */
const MODULE_NAME = /^([A-Za-z_$][\w$]{0,63})(:\d{1,9})?$/;

const isKeptKey = (head: string): boolean => recordEdge(head) === head;
const isKeptModuleName = (head: string): boolean => {
  const m = MODULE_NAME.exec(head);
  return m != null && !DATA_SHAPED.test(m[1]);
};

/**
 * A dotted path fit for a record (`kept`, `store.byId`): its head, when
 * `keepHead` keeps it, and the rest as one key through `recordEdge`. A head
 * that is data, or a rest with a `.`, `/` or `:` of its own (the rest of a
 * dotted host, URL or id), hashes the whole path, so no piece of it survives.
 */
function recordKeyPath(
  keys: string,
  keepHead: (head: string) => boolean,
): string {
  const dot = keys.indexOf('.');
  const head = dot < 0 ? keys : keys.slice(0, dot);
  const tail = dot < 0 ? null : keys.slice(dot + 1);
  if (!keepHead(head) || (tail != null && /[./:]/.test(tail))) {
    return `(key ${shortHash(keys)})`;
  }
  return tail == null ? head : `${head}.${recordEdge(tail)}`;
}

/**
 * A shortest-path owner label (`module:<Name>.<export>`, `global:<key>`,
 * `harness:<key>`, `script:<file>:<line>:<col>`, `dom`, `root`) fit for a
 * record. A global's key and a module's export can be a dictionary key (an
 * id, a URL), so they go through `recordEdge`; a module's name stays when it
 * is a code identifier (`Name`, `ns:1234`); a script's file is hashed and its
 * position kept. Anything else is hashed whole.
 */
export function recordOwnerLabel(label: string): string {
  if (label === 'root' || label === 'dom') return label;
  const script = /^script:(.*?)((?::\d+){0,2})$/s.exec(label);
  if (script != null) {
    const file = /^script \d+$/.test(script[1])
      ? script[1]
      : `(file ${shortHash(script[1])})`;
    return `script:${file}${script[2]}`;
  }
  const module = /^module:(.*)$/s.exec(label);
  if (module != null) {
    return `module:${recordKeyPath(module[1], isKeptModuleName)}`;
  }
  const keyed = /^(global|harness):(.*)$/s.exec(label);
  if (keyed != null) {
    return keyed[2].startsWith('module:')
      ? `${keyed[1]}:${recordOwnerLabel(keyed[2])}`
      : `${keyed[1]}:${recordKeyPath(keyed[2], isKeptKey)}`;
  }
  return `(owner ${shortHash(label)})`;
}

/** One hop of a recorded retainer path; `edge` is the edge into the next hop. */
export interface RecordHop {
  name: string;
  type: string;
  edge?: string;
  edge_type?: string;
}

/** Hops a recorded path keeps: the root end for context, the rest nearest the object. */
const RECORD_PATH_ROOT_HOPS = 3;
const RECORD_PATH_MAX = 16;

/**
 * A retainer path fit for a record, root first and the retained object last,
 * from `[{node, edgeName, edgeType}]` in that order. Labels go through
 * `recordLabel` and edges through `recordEdge`. A longer chain keeps its first
 * hops and the hops nearest the object, and says how many it left out.
 */
export function recordPath(
  items: ReadonlyArray<{
    node: {name: string; type: string};
    edgeName?: string | number;
    edgeType?: string;
  }>,
): {path: RecordHop[]; elided: number} {
  const hops = items.map(item => ({
    name: recordLabel(item.node.name, item.node.type),
    type: item.node.type,
    ...(item.edgeName != null
      ? {edge: recordEdge(item.edgeName), edge_type: item.edgeType ?? ''}
      : {}),
  }));
  if (hops.length <= RECORD_PATH_MAX) return {path: hops, elided: 0};
  const tail = RECORD_PATH_MAX - RECORD_PATH_ROOT_HOPS;
  return {
    path: [...hops.slice(0, RECORD_PATH_ROOT_HOPS), ...hops.slice(-tail)],
    elided: hops.length - RECORD_PATH_MAX,
  };
}

/** `node`'s shortest path from a GC root, as `recordPath` items, root first. */
export function shortestPathItems(node: IHeapNode): Array<{
  node: IHeapNode;
  edgeName?: string | number;
  edgeType?: string;
}> {
  const items: Array<{
    node: IHeapNode;
    edgeName?: string | number;
    edgeType?: string;
  }> = [{node}];
  const visited = new Set<number>([node.id]);
  let cur: IHeapNode | null = node;
  while (cur != null && cur.hasPathEdge) {
    const edge: IHeapEdge | null = cur.pathEdge;
    if (edge == null) break;
    const from: IHeapNode = edge.fromNode;
    if (visited.has(from.id)) break;
    visited.add(from.id);
    items.push({node: from, edgeName: edge.name_or_index, edgeType: edge.type});
    cur = from;
  }
  return items.reverse();
}

/**
 * Run one tool call and, when recording is on, append its `tool_call` record.
 * A call naming a `run_dir` counts toward that round's analysis backend.
 * A call that throws (a timeout, say) is recorded as an error and rethrown.
 * The round its parameters name counts as read, so a tool that loads rungs
 * without noting them still names its round; files it reads take precedence.
 */
export async function withToolCallRecord<T>(
  tool: string,
  params: unknown,
  call: () => Promise<T>,
  extra: Record<string, unknown> = {},
): Promise<T> {
  noteAnalysisBackend(tool, params);
  if (recordFiles().length === 0) {
    return call();
  }
  const pointed = roundPathOfParams(params);
  if (pointed != null) {
    noteRoundPath(pointed);
  }
  const started = Date.now();
  let isError = true;
  let head: Record<string, unknown> = {};
  try {
    const result = await call();
    isError = (result as {isError?: unknown} | null)?.isError === true;
    head = answerHeadFields(result, isError);
    return result;
  } finally {
    noteRecord(tool, 'tool_call', {
      ms: Date.now() - started,
      is_error: isError,
      ...head,
      ...evalCallFields(tool, params),
      // `extra` describes the answer (a spanning caveat); a failed call has none.
      ...(isError ? {} : extra),
    });
  }
}

const EVAL_TOOLS = new Set(['memlab_eval', 'memlab_eval_across']);

const ANSWER_HEAD_MAX_CHARS = 200;

/**
 * `answer_head` (`warning` or `error`) and `answer_head_id` for an answer
 * that is an error or opens with a `⚠` line, so a later analysis can count
 * which refusal or warning fires, for which model, and what the agent called
 * next. The id is 12 hex of the first line's shape: quoted strings, paths and
 * numbers are replaced before hashing, so one refusal keeps one id whatever
 * it names, and no answer text is recorded. Empty for any other answer.
 */
export function answerHeadFields(
  result: unknown,
  isError: boolean,
): Record<string, unknown> {
  const content = (result as {content?: unknown} | null)?.content;
  const first = Array.isArray(content)
    ? (content as Array<{type?: unknown; text?: unknown}>).find(
        c => c?.type === 'text' && typeof c.text === 'string',
      )
    : undefined;
  const text = typeof first?.text === 'string' ? first.text : '';
  const line =
    text
      .split('\n')
      .map(l => l.trim())
      .find(l => l !== '') ?? '';
  const warning = line.startsWith('⚠');
  if (!isError && !warning) return {};
  const shape = line
    .replace(/"[^"]*"|'[^']*'/g, '"…"')
    .replace(/(?:~|\.{1,2})?(?:\/[^\s/`]+)+\/?/g, '/…')
    .replace(/\d+(?:[.,]\d+)*/g, '#')
    .replace(/\s+/g, ' ')
    .slice(0, ANSWER_HEAD_MAX_CHARS);
  return {
    answer_head: warning ? 'warning' : 'error',
    answer_head_id: shortHash(shape),
  };
}

/**
 * `code_hash`, `code_head` and `code_chars` of an eval call's code (its
 * `queries` as `name: code` lines), plus `eval_mode` when it is not a run.
 * Empty for any other tool, and for a call whose code is a file or a probe set.
 */
export function evalCallFields(
  tool: string,
  params: unknown,
): Record<string, unknown> {
  if (!EVAL_TOOLS.has(tool) || params == null || typeof params !== 'object') {
    return {};
  }
  const p = params as {code?: unknown; queries?: unknown; mode?: unknown};
  let code: string | null = null;
  if (typeof p.code === 'string' && p.code.trim() !== '') {
    code = p.code;
  } else if (Array.isArray(p.queries)) {
    code = p.queries
      .map(q => {
        const {name, code: c} = (q ?? {}) as {name?: unknown; code?: unknown};
        return typeof c === 'string' ? `${String(name ?? '')}: ${c}` : null;
      })
      .filter((x): x is string => x != null)
      .join('\n');
  }
  if (code == null || code === '') return {};
  return {
    ...evalCodeFields(code),
    ...(typeof p.mode === 'string' && p.mode !== 'eval'
      ? {eval_mode: p.mode}
      : {}),
  };
}

/**
 * The file a call's parameters point at: its round's `run.json` for `run_dir`,
 * else the last of `after_paths` or `paths`, else `file_path`.
 */
function roundPathOfParams(params: unknown): string | null {
  if (params == null || typeof params !== 'object') {
    return null;
  }
  const {run_dir, after_paths, paths, file_path} = params as Record<
    string,
    unknown
  >;
  if (typeof run_dir === 'string' && run_dir !== '') {
    return run_dir.endsWith('.json') ? run_dir : path.join(run_dir, 'run.json');
  }
  for (const list of [after_paths, paths]) {
    const last = Array.isArray(list) ? list.at(-1) : undefined;
    if (typeof last === 'string' && last !== '') {
      return last;
    }
  }
  return typeof file_path === 'string' && file_path !== '' ? file_path : null;
}

/** A rung's round: its directory, or the one above a `snapshots/` directory. */
export function roundDirOf(filePath: string): string {
  const dir = path.dirname(path.resolve(filePath));
  return path.basename(dir) === 'snapshots' ? path.dirname(dir) : dir;
}

const MAX_LABEL_CHARS = 64;
const MAX_COMBO_CHARS = 128;
const MAX_COMBOS = 20;

function cleanName(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const name = value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, maxChars);
  return name === '' ? null : name;
}

interface RoundManifest {
  mtimeMs: number;
  app: string | null;
  combos: string[];
}

const manifests = new Map<string, RoundManifest>();

/** `app` and `combos` from the round's `run.json`, re-read when it changes. */
function readManifest(dir: string): Omit<RoundManifest, 'mtimeMs'> {
  const file = path.join(dir, 'run.json');
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return {app: null, combos: []};
  }
  const cached = manifests.get(dir);
  if (cached != null && cached.mtimeMs === mtimeMs) {
    return cached;
  }
  let app: string | null = null;
  let combos: string[] = [];
  try {
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      app?: unknown;
      combos?: unknown;
      config?: {combos?: unknown} | null;
    };
    app = cleanName(manifest.app, MAX_LABEL_CHARS);
    // hunt_runner writes the combos under `config`.
    const named = manifest.combos ?? manifest.config?.combos;
    if (Array.isArray(named)) {
      combos = named
        .map(combo => cleanName(combo, MAX_COMBO_CHARS))
        .filter((combo): combo is string => combo != null)
        .slice(0, MAX_COMBOS);
    }
  } catch {
    // An unreadable or half-written manifest leaves the round unnamed.
  }
  const entry = {mtimeMs, app, combos};
  manifests.set(dir, entry);
  return entry;
}

export function roundOf(dir: string): RecordRound {
  const key = createHash('sha256')
    .update(`${os.hostname()}\0${dir}`)
    .digest('hex')
    .slice(0, 16);
  const {app, combos} = readManifest(dir);
  return {
    key,
    label: cleanName(path.basename(dir), MAX_LABEL_CHARS),
    app,
    combos,
  };
}

/**
 * The round of the snapshot the current call read last, else of the resident
 * snapshot; none when the call touched no snapshot.
 */
function currentRound(): RecordRound | undefined {
  const file = lastSnapshotReadInScope() ?? activeFilePath();
  return file == null ? undefined : roundOf(roundDirOf(sourcePathOf(file)));
}

/** The active snapshot's file; none when a borrowed one was unloaded. */
function activeFilePath(): string | null {
  try {
    return getSnapshotMetadata()?.filePath ?? null;
  } catch {
    return null;
  }
}
