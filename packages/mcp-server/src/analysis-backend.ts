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
 * Which way the analysis reached the server: `cli` when `memlab-cli` drove
 * it (its handshake names the client `memlab-cli`), `mcp` for any other MCP
 * client. An agent that lost its MCP connection can fall back to the CLI, and
 * a reviewer of the round then cannot tell which tools ran where; every
 * session record names the backend, and a call with a `run_dir` merges it
 * into `<run_dir>/analysis_backend.json`.
 */

import fs from 'fs';
import path from 'path';

import {SERVER_VERSION} from './server-version.js';

export type AnalysisBackend = 'cli' | 'mcp';

export const ANALYSIS_BACKEND_FILE = 'analysis_backend.json';
export const CLI_CLIENT_NAME = 'memlab-cli';

let clientNameSource: () => string | undefined = () => undefined;

/** Where the connected client's name comes from (the MCP handshake). */
export function setClientNameSource(source: () => string | undefined): void {
  clientNameSource = source;
}

export function clientName(): string | null {
  try {
    const name = clientNameSource();
    return typeof name === 'string' && name !== '' ? name : null;
  } catch {
    return null;
  }
}

/** The backend of this session; null before a client has connected. */
export function analysisBackend(): AnalysisBackend | null {
  const name = clientName();
  if (name == null) return null;
  return name === CLI_CLIENT_NAME ? 'cli' : 'mcp';
}

export interface BackendUse {
  calls: number;
  first_at: string;
  last_at: string;
  /** Client names seen on this backend (`memlab-cli`, an agent's own name). */
  clients: string[];
  /** Calls per tool. */
  tools: Record<string, number>;
}

export interface AnalysisBackendFile {
  version: 1;
  /** `cli`, `mcp`, or `both` when the round was analyzed both ways. */
  backend: AnalysisBackend | 'both';
  backends: Partial<Record<AnalysisBackend, BackendUse>>;
  server_version: string;
  updated_at: string;
}

const MAX_CLIENTS = 8;

/** The directory a `run_dir` parameter names, when it is one that exists. */
function runDirOf(params: unknown): string | null {
  if (params == null || typeof params !== 'object') return null;
  const runDir = (params as {run_dir?: unknown}).run_dir;
  if (typeof runDir !== 'string' || runDir === '') return null;
  const dir = runDir.endsWith('.json') ? path.dirname(runDir) : runDir;
  try {
    return fs.statSync(dir).isDirectory() ? path.resolve(dir) : null;
  } catch {
    return null;
  }
}

export function readAnalysisBackendFile(
  dir: string,
): AnalysisBackendFile | null {
  try {
    const v = JSON.parse(
      fs.readFileSync(path.join(dir, ANALYSIS_BACKEND_FILE), 'utf8'),
    ) as Partial<AnalysisBackendFile> | null;
    if (
      v == null ||
      v.version !== 1 ||
      v.backends == null ||
      typeof v.backends !== 'object'
    ) {
      return null;
    }
    const backends: Partial<Record<AnalysisBackend, BackendUse>> = {};
    for (const key of ['cli', 'mcp'] as const) {
      const use = sanitizeUse((v.backends as Record<string, unknown>)[key]);
      if (use != null) backends[key] = use;
    }
    return {...(v as AnalysisBackendFile), backends};
  } catch {
    return null;
  }
}

/** A prior entry with the expected shape, or null for anything else. */
function sanitizeUse(raw: unknown): BackendUse | null {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const tools: Record<string, number> = {};
  if (r.tools != null && typeof r.tools === 'object') {
    for (const [k, n] of Object.entries(r.tools as Record<string, unknown>)) {
      if (typeof n === 'number' && Number.isFinite(n)) tools[k] = n;
    }
  }
  return {
    calls:
      typeof r.calls === 'number' && Number.isFinite(r.calls) ? r.calls : 0,
    first_at: typeof r.first_at === 'string' ? r.first_at : '',
    last_at: typeof r.last_at === 'string' ? r.last_at : '',
    clients: Array.isArray(r.clients)
      ? r.clients.filter((c): c is string => typeof c === 'string')
      : [],
    tools,
  };
}

/**
 * Count one call of `tool` under this session's backend in the run directory
 * its `run_dir` names. Best effort: a run directory that cannot be written
 * (a read-only round index entry) is left as it is.
 */
export function noteAnalysisBackend(tool: string, params: unknown): void {
  try {
    writeAnalysisBackend(tool, params);
  } catch {
    // Never let the bookkeeping stop the tool call it describes.
  }
}

function writeAnalysisBackend(tool: string, params: unknown): void {
  const backend = analysisBackend();
  const dir = backend != null ? runDirOf(params) : null;
  if (backend == null || dir == null) return;
  const now = new Date().toISOString();
  const prior = readAnalysisBackendFile(dir);
  const backends = {...(prior?.backends ?? {})};
  const use: BackendUse = backends[backend] ?? {
    calls: 0,
    first_at: now,
    last_at: now,
    clients: [],
    tools: {},
  };
  const client = clientName();
  backends[backend] = {
    ...use,
    calls: use.calls + 1,
    last_at: now,
    clients:
      client != null && !use.clients.includes(client)
        ? [...use.clients, client].slice(0, MAX_CLIENTS)
        : use.clients,
    tools: {...use.tools, [tool]: (use.tools[tool] ?? 0) + 1},
  };
  const out: AnalysisBackendFile = {
    version: 1,
    backend: backends.cli != null && backends.mcp != null ? 'both' : backend,
    backends,
    server_version: SERVER_VERSION,
    updated_at: now,
  };
  const file = path.join(dir, ANALYSIS_BACKEND_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(tmp, {force: true});
  }
}
