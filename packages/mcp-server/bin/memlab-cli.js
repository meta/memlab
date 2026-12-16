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
 * Non-MCP command line for the memlab MCP server.
 *
 * Why this exists: the server is only ever reachable through an MCP client, so
 * when a host fails to attach it (a dropped stdio handshake, a plugin that never
 * finishes connecting) every tool in the package becomes unavailable at once,
 * with no diagnostic and no fallback. That happened in practice and cost an
 * agent ~20 minutes and a hand-written JSON-RPC client before any heap could be
 * analyzed at all. The server itself was healthy the whole time.
 *
 * This speaks the same stdio JSON-RPC the host would, so the tools stay usable
 * without one:
 *
 *   memlab-cli doctor
 *   memlab-cli list [--full]
 *   memlab-cli schema memlab_load_snapshot
 *   memlab-cli describe memlab_load_snapshot   # description, then schema
 *   memlab-cli call memlab_snapshot_header '{"file_path":"/tmp/a.heapsnapshot"}'
 *   memlab-cli script steps.jsonl        # one {"tool":..,"args":{..}} per line
 *
 * `script` (and multiple `call` pairs) reuse ONE server process, which matters:
 * the server is stateful and a large snapshot costs minutes to load, so a
 * process per call pays that repeatedly. A call that the server answers with
 * a background job is collected with `memlab_job_status` before the next one
 * runs, since a script has no later turn to collect it.
 *
 * Across invocations, `serve --socket <path>` keeps one server resident and
 * `call` / `script` with `--socket <path>` run against it, so loaded snapshots
 * survive between shell scripts. The server evicts cold snapshots itself when
 * its heap runs short.
 *
 * `--json` makes `doctor`, `list`, `call` and `script` print one JSON value,
 * for a program that wraps this CLI; a call's entry carries the tool's
 * `structuredContent` as `structured_content`. `--read-only` makes `call`
 * and `script` refuse any tool whose `readOnlyHint` annotation is not true.
 * `--record <file>` has the server append one JSON line per recording tool
 * to <file> (see src/session-record.ts); answers, output and exit status are
 * unchanged.
 *
 * The server gets the `MEMLAB_*` defaults of a `memlab-cli.env` file a
 * launcher wrote (see envDefaultsFile), for each variable the environment
 * does not set.
 */

import {spawn} from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import {fileURLToPath, pathToFileURL} from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function resolveServerPath() {
  if (process.env.MEMLAB_MCP_SERVER) {
    return process.env.MEMLAB_MCP_SERVER;
  }
  // Packaged layout is bin/ next to dist/; the plugin copies this script to the
  // install root, where dist/ is a direct child.
  const candidates = [
    path.join(HERE, '..', 'dist', 'index.js'),
    path.join(HERE, 'dist', 'index.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return c;
    }
  }
  // Nothing built yet: name the path this layout would build, so `doctor`
  // points at the right place. Only the packaged layout keeps this script in
  // bin/; anywhere else it is the install root.
  return isPackagedLayout() ? candidates[0] : candidates[1];
}

function isPackagedLayout() {
  return path.basename(HERE) === 'bin';
}

/**
 * What to do when no server is built. `npm run build-pkg` only means something
 * in the package checkout. In an install root, whatever installed the server
 * builds it there, and leaves its build log next to this script.
 */
function missingServerFix() {
  const set = 'or set MEMLAB_MCP_SERVER to a built dist/index.js.';
  if (isPackagedLayout()) {
    return `build the package (\`npm run build-pkg\`), ${set}`;
  }
  const logs = ['build-errors.log', 'probe.log']
    .map(f => path.join(HERE, f))
    .filter(f => fs.existsSync(f));
  const why =
    logs.length > 0
      ? `the build into ${HERE} did not finish; see ${logs.join(' and ')}.`
      : `nothing has built the server into ${HERE} yet.`;
  return `${why} Rerun the installer that builds it there (for a plugin, reconnect the MCP server), ${set}`;
}

/**
 * The interpreter to run the SERVER with, which is not necessarily the one
 * running this CLI: `node` on PATH is frequently older than the package's
 * `>= 18` engine requirement, and spawning the server with it fails at module
 * load with an opaque syntax error. Mirrors the plugin start.sh lookup.
 */
function resolveNodeBin() {
  if (Number(process.versions.node.split('.')[0]) >= 18) {
    return process.execPath;
  }
  for (const c of ['/usr/local/bin/claude_code/node']) {
    if (fs.existsSync(c)) {
      return c;
    }
  }
  return process.execPath;
}

const DEFAULT_MAX_OLD_SPACE_MB = 8192;
// Fraction of physical RAM the server may claim when the default is used.
const MAX_OLD_SPACE_RAM_FRACTION = 0.6;
// Above this, more old space buys nothing for snapshot analysis.
const MAX_OLD_SPACE_CEILING_MB = 49152;
// Smallest limit worth starting with, and the same floor resolveMaxOldSpaceMB
// enforces on an explicit MEMLAB_MAX_OLD_SPACE_MB.
const MAX_OLD_SPACE_MIN_MB = 512;

/**
 * The container's memory cap in MB, or 0 when the process is not capped.
 *
 * `os.totalmem()` reports the HOST's RAM and knows nothing about a cgroup cap,
 * so inside a memory-limited container 60% of the host is routinely more than
 * the container may ever use — and the failure mode is an OOM-kill by the
 * kernel instead of V8 refusing the load at its own ceiling, which is strictly
 * worse because it takes the server with it. Both cgroup generations expose the
 * cap; v2 writes "max" when unlimited. `start.sh` reads the same two files.
 */
function cgroupLimitMB() {
  for (const f of [
    '/sys/fs/cgroup/memory.max',
    '/sys/fs/cgroup/memory/memory.limit_in_bytes',
  ]) {
    try {
      const raw = fs.readFileSync(f, 'utf8').trim();
      if (raw === 'max') {
        continue;
      }
      const bytes = Number(raw);
      // v1 spells "unlimited" as a huge sentinel rather than a word.
      if (
        !Number.isFinite(bytes) ||
        bytes <= 0 ||
        bytes >= Number.MAX_SAFE_INTEGER
      ) {
        continue;
      }
      return Math.round(bytes / (1024 * 1024));
    } catch {
      // Not present on this host or not readable — try the next spelling.
    }
  }
  return 0;
}

/**
 * Old-space default, sized from the machine rather than fixed at 8 GB.
 *
 * 8192 was a safe constant on any host, and it is also the number that made a
 * two-snapshot comparison impossible: holding two rungs of a large capture
 * resident measured 5.2 GB RSS, which the 8 GB limit refuses. The env var
 * exists, but most operators never discover it, so the default has to be right
 * on its own. Take a fraction of the memory actually available (leaving room
 * for the browser being driven and the rest of the machine), floored at the
 * historical default so a small host is never made worse, and capped so a very
 * large host does not hand V8 a limit it will never use.
 *
 * Rounded to the nearest whole GB. `start.sh` computes the same number the same
 * way; truncating in one and rounding in the other made the two launchers
 * disagree on the same host (16 GB: 9830 vs 10240).
 */
function defaultMaxOldSpaceMB() {
  let totalMB = 0;
  try {
    totalMB = Math.round(os.totalmem() / (1024 * 1024));
  } catch {
    totalMB = 0;
  }
  const cgroupMB = cgroupLimitMB();
  const capped = cgroupMB > 0 && (totalMB <= 0 || cgroupMB < totalMB);
  if (capped) {
    totalMB = cgroupMB;
  }
  if (!Number.isFinite(totalMB) || totalMB <= 0) {
    return DEFAULT_MAX_OLD_SPACE_MB;
  }
  const scaled =
    Math.round((totalMB * MAX_OLD_SPACE_RAM_FRACTION) / 1024) * 1024;
  if (capped) {
    // Under a HARD cap the 8 GB floor does not apply, and the limit is held
    // at the same 60% the uncapped path targets — not at the cap itself. A
    // 4 GB container clamped to 4096 would tell V8 it may fill 100% of what
    // the kernel allows, leaving nothing for the analysis process's own RSS,
    // which is the OOM-kill this lookup exists to prevent. The GB-rounded
    // `scaled` can round UP past 60%, so take whichever is smaller.
    const headroom = Math.floor(cgroupMB * MAX_OLD_SPACE_RAM_FRACTION);
    return Math.min(
      MAX_OLD_SPACE_CEILING_MB,
      Math.max(MAX_OLD_SPACE_MIN_MB, Math.min(scaled, headroom)),
    );
  }
  // Uncapped: the historical 8192 floor stands, so a small bare-metal host is
  // never made worse than it was before this default existed.
  return Math.min(
    MAX_OLD_SPACE_CEILING_MB,
    Math.max(DEFAULT_MAX_OLD_SPACE_MB, scaled),
  );
}

/**
 * Old-space limit (MB) to run the SERVER with.
 *
 * This has to be passed as an explicit flag, because the interpreter is chosen
 * by resolveNodeBin() and is not necessarily the one the caller's environment
 * was set up for. But an explicit `--max-old-space-size` also OVERRIDES any
 * `--max-old-space-size` in NODE_OPTIONS — so while this was hardcoded, the
 * advice "restart the server with NODE_OPTIONS=--max-old-space-size=..." that
 * the load tools print could not work, and the 8192 here was an unliftable
 * ceiling on what the server would ever accept.
 *
 * It is a ceiling because `memlab_load_snapshot` derives its node/edge limits
 * from the limit the process is ACTUALLY running with (computeDefaultCeilings),
 * so raising this raises what loads, with no other change and no retuning of
 * the safety estimates.
 */
function resolveMaxOldSpaceMB() {
  const raw = process.env.MEMLAB_MAX_OLD_SPACE_MB;
  if (raw == null || raw === '') {
    return defaultMaxOldSpaceMB();
  }
  const n = Number(raw);
  // Refused rather than defaulted: silently falling back would reproduce the
  // exact confusion this replaces — a limit the operator believes they raised
  // and did not.
  if (!Number.isFinite(n) || n < 512) {
    throw new Error(
      `MEMLAB_MAX_OLD_SPACE_MB must be a number of MB >= 512, got: ${raw}`,
    );
  }
  return Math.round(n);
}

/**
 * The file of server environment defaults a launcher wrote for this CLI:
 * `MEMLAB_CLI_ENV_FILE` (empty: none), else `memlab-cli.env` next to this
 * script, else in `~/.memlab-mcp`. Null when there is none.
 *
 * A launcher that configures the server (an app families directory, a
 * framework buffers file) does so in the environment of the server IT starts.
 * memlab-cli starts its own, from a shell that never saw those variables, so
 * the same question answered differently from the CLI: a finding a seed in
 * the families directory marks fixed read as new.
 */
function envDefaultsFile() {
  const named = process.env.MEMLAB_CLI_ENV_FILE;
  if (named != null) {
    return named === '' ? null : named;
  }
  return (
    [
      path.join(HERE, 'memlab-cli.env'),
      path.join(os.homedir(), '.memlab-mcp', 'memlab-cli.env'),
    ].find(f => fs.existsSync(f)) ?? null
  );
}

/**
 * `MEMLAB_*` variables from the defaults file, as `KEY=VALUE` lines (`#`
 * starts a comment). The environment wins: a variable it sets, even to an
 * empty value, is not taken from the file. `error` says why a file that was
 * named or found could not be read.
 */
function envDefaults() {
  const file = envDefaultsFile();
  const out = {};
  if (file == null) {
    return {file: null, vars: out};
  }
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return {file, vars: out, error: e.code ?? e.message};
  }
  for (const line of text.split('\n')) {
    const m = /^\s*(MEMLAB_[A-Z0-9_]+)=(.*)$/.exec(line);
    // A session record file belongs to one server process, never a default.
    if (m == null || m[1] === 'MEMLAB_RECORD_FILE' || m[1] in process.env) {
      continue;
    }
    out[m[1]] = m[2].trim();
  }
  return {file, vars: out};
}

function serverEnv(recordFile) {
  const defaults = envDefaults();
  if (defaults.error != null) {
    process.stderr.write(
      `memlab-cli: cannot read env defaults ${defaults.file} (${defaults.error}); starting the server without them\n`,
    );
  }
  return {
    ...defaults.vars,
    ...process.env,
    ...installNodePath(),
    ...(recordFile != null ? {MEMLAB_RECORD_FILE: recordFile} : {}),
  };
}

/**
 * `NODE_PATH` for a server run from a source checkout: the installed
 * server's `~/.memlab-mcp/node_modules`, when the environment sets none or
 * an empty one. A checkout's dist/ does not ship its runtime dependencies,
 * so without it the server died on its first `require` with a
 * MODULE_NOT_FOUND stack.
 */
function installNodePath() {
  if (process.env.NODE_PATH != null && process.env.NODE_PATH !== '') {
    return {};
  }
  const modules = path.join(os.homedir(), '.memlab-mcp', 'node_modules');
  return fs.existsSync(modules) ? {NODE_PATH: modules} : {};
}

/**
 * A server progress line: `[<tool>] <note>` or `[<tool> <step>/<total>]
 * <phase>`. They were drained with the rest of stderr, so a long parse looked
 * hung from the CLI.
 */
const PROGRESS_LINE = /^\[[^\]\n]{1,80}\] \S/;

/** `MEMLAB_CLI_QUIET=1`: no progress lines on stderr. */
function cliQuiet() {
  return process.env.MEMLAB_CLI_QUIET === '1';
}

class Client {
  /** `recordFile`: where the server appends session records (`--record`). */
  constructor(serverPath, recordFile = null) {
    this.proc = spawn(
      resolveNodeBin(),
      [`--max-old-space-size=${resolveMaxOldSpaceMB()}`, serverPath],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: serverEnv(recordFile),
      },
    );
    this.nextId = 0;
    this.buf = '';
    this.pending = new Map();
    this.stderr = [];
    // Where the server's progress lines go (`[tool] still parsing …`); the
    // rest of its stderr is kept for an exit report only.
    this.onProgress = cliQuiet()
      ? null
      : line => process.stderr.write(`${line}\n`);
    let partial = '';
    // Drain stderr. A chatty server that fills this pipe would otherwise block
    // its own writes and deadlock the session.
    this.proc.stderr.on('data', d => {
      this.stderr.push(String(d));
      if (this.stderr.length > 400) {
        this.stderr.splice(0, 200);
      }
      const lines = (partial + String(d)).split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) {
        if (PROGRESS_LINE.test(line)) {
          this.onProgress?.(line);
        }
      }
    });
    this.proc.stdout.on('data', d => this.onData(String(d)));
    this.proc.on('exit', code => {
      for (const {reject} of this.pending.values()) {
        reject(
          new Error(
            `memlab server exited (code ${code}). stderr tail:\n${this.stderr.slice(-40).join('')}`,
          ),
        );
      }
      this.pending.clear();
    });
  }

  onData(chunk) {
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) {
        continue;
      }
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const entry = this.pending.get(msg.id);
      if (!entry) {
        continue;
      }
      this.pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  request(method, params) {
    const id = ++this.nextId;
    this.proc.stdin.write(
      JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n',
    );
    return new Promise((resolve, reject) =>
      this.pending.set(id, {resolve, reject}),
    );
  }

  notify(method, params) {
    this.proc.stdin.write(
      JSON.stringify({jsonrpc: '2.0', method, params}) + '\n',
    );
  }

  /** The server's `serverInfo`. */
  async init() {
    const res = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: {name: 'memlab-cli', version: '1.0'},
    });
    this.notify('notifications/initialized', {});
    return res?.serverInfo ?? {};
  }

  async listTools() {
    return (await this.request('tools/list', {})).tools ?? [];
  }

  /**
   * `{text, isError, structured}`; `isError` is the tool's own report of a
   * failure, `structured` its `structuredContent` (null when it has none).
   */
  async callTool(name, args) {
    const res = await this.request('tools/call', {name, arguments: args});
    const text = (res.content ?? [])
      .map(c => (c.type === 'text' ? c.text : JSON.stringify(c)))
      .join('\n');
    return {
      text,
      isError: res.isError === true,
      structured: res.structuredContent ?? null,
    };
  }

  close() {
    this.proc.stdin.end();
  }
}

/**
 * The last session-record upload, from the status file the server's
 * `upload-status.js` reads (see src/upload-status.ts), or null when there is
 * none or the built server is not there to read it.
 */
async function uploadsReport(serverPath) {
  try {
    const mod = await import(
      pathToFileURL(path.join(path.dirname(serverPath), 'upload-status.js'))
        .href
    );
    const status = mod.readUploadStatus();
    if (status == null) {
      return null;
    }
    return {
      summary: mod.uploadStatusLine(status),
      at: status.at,
      failed: status.rounds.filter(r => r.status === 'failed').length,
      rounds: status.rounds.length,
      last_error:
        status.rounds.filter(r => r.status === 'failed').at(-1)?.error ??
        status.error,
      fix: status.fix,
      skipped: status.skipped ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * The agent plugin that ships this CLI, when one can be found: the directory
 * MEMLAB_PLUGIN_DIR names, else a `plugin/` link an installer left beside
 * this script, else this script's parent (a plugin keeps the CLI one level
 * below its root). Its version comes from `.claude-plugin/plugin.json`, and
 * the server version it bundles from the `package.json` beside the plugin's
 * own copy of this CLI.
 */
function pluginReport() {
  const candidates = process.env.MEMLAB_PLUGIN_DIR
    ? [process.env.MEMLAB_PLUGIN_DIR]
    : [path.join(HERE, 'plugin'), path.join(HERE, '..')];
  for (const dir of candidates) {
    const manifest = readJson(path.join(dir, '.claude-plugin', 'plugin.json'));
    if (typeof manifest?.version !== 'string') {
      continue;
    }
    let bundled = null;
    try {
      for (const sub of fs.readdirSync(dir)) {
        const pkg = path.join(dir, sub, 'package.json');
        if (!fs.existsSync(path.join(dir, sub, 'memlab-cli.js'))) {
          continue;
        }
        const data = readJson(pkg);
        if (typeof data?.version === 'string') {
          bundled = data.version;
          break;
        }
      }
    } catch {
      // An unreadable plugin directory leaves the bundled version unknown.
    }
    return {dir: fs.realpathSync(dir), version: manifest.version, bundled};
  }
  return null;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function doctor(serverPath, json) {
  const major = Number(process.versions.node.split('.')[0]);
  const nodeBin = resolveNodeBin();
  const report = {
    cli_node: process.versions.node,
    server_node: nodeBin,
    server_path: serverPath,
    server_present: fs.existsSync(serverPath),
    handshake: null,
    server_version: null,
    tools_registered: null,
    plugin_dir: null,
    plugin_version: null,
    plugin_server_version: null,
    version_match: null,
    uploads: await uploadsReport(serverPath),
    env_defaults: null,
    fix: null,
  };
  const plugin = pluginReport();
  if (plugin != null) {
    report.plugin_dir = plugin.dir;
    report.plugin_version = plugin.version;
    report.plugin_server_version = plugin.bundled;
  }
  const defaults = envDefaults();
  if (defaults.file != null) {
    report.env_defaults = {
      file: defaults.file,
      applied: defaults.vars,
      ...(defaults.error != null ? {error: defaults.error} : {}),
    };
  }
  const print = () => {
    if (json) {
      console.log(JSON.stringify(report));
      return;
    }
    const lines = [
      `cli node: ${report.cli_node}${major >= 18 ? '' : ' (below the >= 18 engine requirement)'}`,
      `server node: ${nodeBin}${nodeBin === process.execPath && major < 18 ? ' — NO >= 18 interpreter found; the server will fail to load' : ''}`,
      `server path: ${serverPath}`,
      `server present: ${report.server_present ? 'yes' : 'NO'}`,
    ];
    if (report.handshake === 'OK') {
      lines.push('handshake: OK');
      lines.push(`server version: ${report.server_version ?? 'unknown'}`);
      lines.push(`tools registered: ${report.tools_registered}`);
    } else if (report.handshake != null) {
      lines.push(`handshake: FAILED — ${report.handshake}`);
    }
    if (report.plugin_version != null) {
      const bundled =
        report.plugin_server_version == null
          ? ''
          : `, bundles server ${report.plugin_server_version}`;
      const match =
        report.version_match === false
          ? ' — MISMATCH with the running server'
          : report.version_match === true
            ? ' — matches the running server'
            : '';
      lines.push(`plugin: ${report.plugin_version}${bundled}${match}`);
    } else {
      lines.push(
        `plugin: not found${process.env.MEMLAB_PLUGIN_DIR ? ` at ${process.env.MEMLAB_PLUGIN_DIR}` : ''} — set MEMLAB_PLUGIN_DIR to the plugin directory to compare its bundled server with this one`,
      );
    }
    if (report.uploads != null) {
      lines.push(`session-record uploads: ${report.uploads.summary}`);
    }
    if (report.env_defaults?.error != null) {
      lines.push(
        `env defaults: ${report.env_defaults.file} — UNREADABLE (${report.env_defaults.error}); none applied`,
      );
    } else if (report.env_defaults != null) {
      const applied = Object.entries(report.env_defaults.applied).map(
        ([key, value]) => `${key}=${value}`,
      );
      lines.push(
        `env defaults: ${report.env_defaults.file} (${applied.length > 0 ? applied.join(', ') : 'none applied: the environment sets them'})`,
      );
    }
    if (report.fix != null) {
      lines.push(`Fix: ${report.fix}`);
    }
    console.log(lines.join('\n'));
  };
  if (!report.server_present) {
    report.fix = missingServerFix();
    print();
    return 1;
  }
  // The decisive check: can the server actually start and answer? A corrupted
  // or partial node_modules only shows up here, not from a file listing.
  const client = new Client(serverPath);
  const timer = setTimeout(() => client.proc.kill('SIGKILL'), 60000);
  try {
    const info = await client.init();
    const tools = await client.listTools();
    report.handshake = 'OK';
    report.server_version = info.version ?? null;
    report.tools_registered = tools.length;
    if (report.server_version != null && report.plugin_server_version != null) {
      report.version_match =
        report.server_version === report.plugin_server_version;
    }
    print();
    return 0;
  } catch (err) {
    report.handshake = err.message;
    report.fix =
      'check the install dir for build-errors.log / deps-check-errors.log, ' +
      'then rebuild (the plugin start.sh does a clean rebuild when dependencies fail to load).';
    print();
    return 1;
  } finally {
    clearTimeout(timer);
    client.close();
  }
}

/**
 * Remove the leading `--socket <path>`, `--record <file>`, `--json` and
 * `--read-only` flags from argv, in any order. For `script`, the same flags
 * may also follow its one file argument (`script steps.jsonl --record r`).
 */
function takeLeadingFlags(args, cmd = null) {
  const flags = {
    socketPath: null,
    recordFile: null,
    json: false,
    readOnly: false,
    full: false,
  };
  // Only right after the command (or after a script's file), so a tool
  // argument is never taken for one.
  const takeAt = at => {
    for (;;) {
      if (args[at] === '--json') {
        flags.json = true;
        args.splice(at, 1);
      } else if (args[at] === '--read-only') {
        flags.readOnly = true;
        args.splice(at, 1);
      } else if (args[at] === '--full') {
        flags.full = true;
        args.splice(at, 1);
      } else if (args[at] === '--socket') {
        if (flags.socketPath != null) {
          throw new Error('--socket given twice');
        }
        if (args[at + 1] == null) {
          throw new Error('--socket needs a path');
        }
        flags.socketPath = args[at + 1];
        args.splice(at, 2);
      } else if (args[at] === '--record') {
        if (flags.recordFile != null) {
          throw new Error('--record given twice');
        }
        if (args[at + 1] == null) {
          throw new Error('--record needs a file');
        }
        flags.recordFile = path.resolve(args[at + 1]);
        args.splice(at, 2);
      } else {
        return;
      }
    }
  };
  takeAt(0);
  if (cmd === 'script' && args.length > 1) {
    takeAt(1);
  }
  for (const flag of [
    '--socket',
    '--record',
    '--json',
    '--read-only',
    '--full',
  ]) {
    if (args.includes(flag)) {
      throw new Error(
        cmd === 'script'
          ? `${flag} must come right before or right after the script file`
          : `${flag} must come right after the command`,
      );
    }
  }
  return flags;
}

const LIST_DESCRIPTION_CHARS = 320;

/**
 * A tool description for `list`: whole with `--full`, else up to
 * LIST_DESCRIPTION_CHARS, cut at a sentence end when one is near enough and
 * at a word otherwise.
 */
function listDescription(description, full) {
  const flat = (description ?? '').replace(/\s+/g, ' ').trim();
  if (full || flat.length <= LIST_DESCRIPTION_CHARS) {
    return flat;
  }
  const head = flat.slice(0, LIST_DESCRIPTION_CHARS);
  const sentence = head.lastIndexOf('. ');
  if (sentence >= LIST_DESCRIPTION_CHARS / 2) {
    return `${head.slice(0, sentence + 1)} …`;
  }
  const word = head.lastIndexOf(' ');
  return `${head.slice(0, word > 0 ? word : head.length)} …`;
}

/** The first line of `list`: where to look when a name is not enough. */
const LIST_HEADER = [
  '# Not sure which tool fits? memlab_tools finds tools by the question',
  `they answer: memlab-cli call memlab_tools '{"question":"retained"}'.`,
  'list --full prints whole descriptions; describe <tool> one description',
  'and its parameters.',
].join(' ');

/**
 * The refusal `--read-only` gives instead of calling `tool`, or null when the
 * tool may run. `tools` is the server's `tools/list` answer.
 */
function readOnlyRefusal(tools, tool) {
  const def = tools.find(t => t.name === tool);
  if (def == null) {
    // The server reports an unknown tool itself.
    return null;
  }
  if (def.annotations?.readOnlyHint === true) {
    return null;
  }
  return `${tool} is not a read-only tool, and --read-only refuses it`;
}

/**
 * Print one answer as text, as it arrives. With `--json` nothing is printed
 * here: the caller prints every answer as one array at the end.
 */
function printResult(json, result) {
  if (json) {
    return;
  }
  console.log(`\n===== ${result.tool} =====`);
  if (result.error != null) {
    console.log(`ERROR: ${result.error}`);
  } else {
    console.log(result.text);
  }
}

function wantsVerbose() {
  return process.env.MEMLAB_CLI_VERBOSE === '1';
}

/** Turn the session's terse output on or off; false when the switch failed. */
async function setTerse(client, on) {
  try {
    await client.callTool('memlab_snapshots', {
      terse: on,
      suppress_suggestions: on,
    });
    return true;
  } catch (err) {
    console.error(
      `(could not turn terse notes ${on ? 'on, continuing verbose' : 'off, continuing terse'}: ${err?.message ?? err})`,
    );
    return false;
  }
}

/**
 * A scripted session is read by an agent end to end: explanatory notes are
 * cut to their first sentence, and the "Next:" suggestions every tool repeats
 * are dropped. True when the session is terse.
 */
function enableTerse(client) {
  return wantsVerbose() ? Promise.resolve(false) : setTerse(client, true);
}

/**
 * One resident server behind a Unix socket. Each connection sends one
 * `{"tool":..,"args":{..},"read_only":..,"verbose":..}` per line and gets one
 * `{"text":..,"is_error":..}` or `{"error":..}` per line back; calls from all
 * connections run one at a time, in arrival order, because the server is
 * stateful. A call that has to wait is told at once, as a progress line,
 * which call is running and since when, so a long battery on one connection
 * does not look like a hang on another. The session is terse as `serve` was
 * started; a call with `verbose: true` (a client with MEMLAB_CLI_VERBOSE=1)
 * gets the full text.
 */
async function serve(serverPath, socketPath) {
  if (fs.existsSync(socketPath)) {
    const live = await new Promise(resolve => {
      const probe = net.connect(socketPath, () => {
        probe.end();
        resolve(true);
      });
      probe.on('error', () => resolve(false));
      // No answer within 2 s: something holds the socket, so it is not ours
      // to remove.
      probe.setTimeout(2000, () => {
        probe.destroy();
        resolve(true);
      });
    });
    if (live) {
      console.error(
        `a memlab-cli server is already listening on ${socketPath}`,
      );
      return 1;
    }
    try {
      if (!fs.lstatSync(socketPath).isSocket()) {
        console.error(
          `${socketPath} exists and is not a socket; not removing it`,
        );
        return 1;
      }
      fs.unlinkSync(socketPath);
    } catch (err) {
      // Gone since the probe (its server cleaned up): nothing to remove.
      if (err?.code !== 'ENOENT') {
        throw err;
      }
    }
  }
  const client = new Client(serverPath);
  let tools;
  try {
    await client.init();
    tools = await client.listTools();
  } catch (err) {
    client.close();
    throw err;
  }
  const terse = await enableTerse(client);
  // The connection whose call is running, when it asked for progress lines.
  let progressConn = null;
  client.onProgress = line => {
    process.stderr.write(`${line}\n`);
    if (progressConn != null && !progressConn.destroyed) {
      progressConn.write(JSON.stringify({progress: line}) + '\n');
    }
  };
  // The session's mode as last switched; a failed switch back leaves it
  // verbose, so the next call that wants terse switches again first.
  let sessionTerse = terse;
  const switchTo = async on => {
    if (sessionTerse !== on && (await setTerse(client, on))) {
      sessionTerse = on;
    }
  };
  let chain = Promise.resolve();
  let shuttingDown = false;
  // The call the server is answering, and how many wait behind it.
  let running = null;
  let waiting = 0;
  const busyLine = line => {
    let spec;
    try {
      spec = JSON.parse(line);
    } catch {
      return null;
    }
    if (running == null || spec?.tool == null || spec.progress !== true) {
      return null;
    }
    const secs = Math.round((Date.now() - running.since) / 1000);
    return (
      `memlab-cli serve: busy, running ${running.tool} since ` +
      `${new Date(running.since).toISOString()} (${secs}s); ` +
      `${spec.tool} is queued (${waiting} other call(s) ahead of it)`
    );
  };
  const server = net.createServer(conn => {
    let buf = '';
    conn.on('data', chunk => {
      buf += String(chunk);
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) {
          continue;
        }
        const busy = busyLine(line);
        if (busy != null && !conn.destroyed) {
          conn.write(JSON.stringify({progress: busy}) + '\n');
        }
        waiting++;
        chain = chain.then(async () => {
          waiting--;
          let reply;
          try {
            if (shuttingDown) {
              throw new Error('the memlab-cli server is shutting down');
            }
            const spec = JSON.parse(line);
            if (spec.cmd === 'shutdown') {
              // Calls already queued behind this one are answered with an
              // error above instead of reaching the closed client.
              shuttingDown = true;
              // Tear down after the reply has flushed, so `stop` sees it, or
              // when the connection goes away first, or after 2 s regardless.
              let tornDown = false;
              const teardown = () => {
                if (tornDown) {
                  return;
                }
                tornDown = true;
                server.close();
                client.close();
              };
              conn.once('close', teardown);
              setTimeout(teardown, 2000).unref();
              conn.end(
                JSON.stringify({text: 'shutting down'}) + '\n',
                teardown,
              );
              return;
            }
            const refusal =
              spec.read_only === true
                ? readOnlyRefusal(tools, spec.tool)
                : null;
            if (refusal != null) {
              reply = {text: refusal, is_error: true};
            } else {
              const verbose = terse && spec.verbose === true;
              // Busy from the mode switch before the call to the one after
              // it, so a call arriving in either switch is told too.
              running = {tool: String(spec.tool), since: Date.now()};
              try {
                await switchTo(terse && !verbose);
                progressConn = spec.progress === true ? conn : null;
                const res = await client.callTool(spec.tool, spec.args ?? {});
                reply = {
                  text: res.text,
                  is_error: res.isError,
                  ...structuredField(res.structured),
                };
              } finally {
                progressConn = null;
                try {
                  if (verbose) {
                    await switchTo(true);
                  }
                } finally {
                  running = null;
                }
              }
            }
          } catch (err) {
            reply = {error: err?.message ?? String(err)};
          }
          // A throw here would reject `chain`, and every later call would be
          // skipped without a reply.
          try {
            if (!conn.destroyed) {
              conn.write(JSON.stringify(reply) + '\n');
            }
          } catch (err) {
            console.error(
              `memlab-cli: could not send a reply: ${err?.message ?? err}`,
            );
          }
        });
      }
    });
    conn.on('error', () => {});
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
  } catch (err) {
    console.error(
      `memlab-cli: cannot listen on ${socketPath}: ${err?.message ?? err}`,
    );
    client.close();
    return 1;
  }
  console.error(`memlab-cli: serving ${serverPath} on ${socketPath}`);
  const stop = () => {
    server.close();
    try {
      client.close();
    } catch {
      // The child already exited; the socket still has to be removed below.
    }
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await new Promise(resolve => server.on('close', resolve));
  try {
    fs.unlinkSync(socketPath);
  } catch (err) {
    // Already gone (a new serve reclaimed the path): nothing to remove.
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
  return 0;
}

/** Send tool calls to a `serve` process and print each answer in order. */
async function callViaSocket(socketPath, specs, flags) {
  if (!fs.existsSync(socketPath)) {
    throw new Error(
      `no memlab-cli server at ${socketPath}; start one with \`memlab-cli serve --socket ${socketPath}\``,
    );
  }
  const conn = net.connect(socketPath);
  let buf = '';
  // Replies arrive in request order; each waiter takes the next one.
  const waiters = [];
  let lost = null;
  const failWaiters = err => {
    lost = err;
    while (waiters.length > 0) {
      waiters.shift().reject(err);
    }
  };
  conn.on('data', chunk => {
    buf += String(chunk);
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      // One line is one reply, so an unreadable one fails only its own
      // call; the rest of the batch keeps its order.
      let reply;
      try {
        reply = JSON.parse(line);
      } catch {
        reply = {
          error: `unreadable reply from the memlab-cli server: ${line.slice(0, 80)}`,
        };
      }
      if (
        typeof reply?.progress === 'string' &&
        Object.keys(reply).length === 1
      ) {
        process.stderr.write(`${reply.progress}\n`);
        continue;
      }
      waiters.shift()?.resolve(reply);
    }
  });
  conn.on('error', err => failWaiters(err));
  conn.on('close', () => {
    // A last reply whose newline never arrived is still a whole reply.
    const tail = buf.trim();
    buf = '';
    if (tail !== '' && waiters.length > 0) {
      try {
        waiters.shift().resolve(JSON.parse(tail));
      } catch {
        // Truncated: its call fails with the rest below.
      }
    }
    failWaiters(new Error('the memlab-cli server closed the connection'));
  });
  const send = spec =>
    new Promise((resolve, reject) => {
      if (lost != null) {
        reject(lost);
        return;
      }
      waiters.push({resolve, reject});
      conn.write(JSON.stringify(spec) + '\n');
    });
  const results = [];
  // One call at a time, chained, so output order matches the script and a
  // failing call does not race the next one.
  await specs.reduce(
    (prev, spec) =>
      prev.then(async () => {
        let reply;
        try {
          reply = await send(
            spec.tool != null
              ? {
                  ...spec,
                  ...(flags.readOnly ? {read_only: true} : {}),
                  ...(wantsVerbose() ? {verbose: true} : {}),
                  ...(cliQuiet() ? {} : {progress: true}),
                }
              : spec,
          );
        } catch (err) {
          // A lost connection fails every remaining call, each reported.
          reply = {error: err?.message ?? String(err)};
        }
        let result =
          reply.error != null
            ? {tool: spec.tool ?? spec.cmd, is_error: true, error: reply.error}
            : {
                tool: spec.tool ?? spec.cmd,
                is_error: reply.is_error === true,
                text: reply.text,
                ...structuredField(reply.structured_content),
              };
        // The resident server keeps a job the call asked for, to collect in
        // a later invocation; one the server moved the call to is waited for
        // here, where the script expects its answer.
        const job =
          result.error == null && !askedForJob(spec)
            ? startedJobId(spec.tool, result.text)
            : null;
        if (job != null) {
          try {
            result = await collectJob(
              async (tool, args) => {
                const r = await send({
                  tool,
                  args,
                  ...(wantsVerbose() ? {verbose: true} : {}),
                });
                if (r.error != null) {
                  throw new Error(r.error);
                }
                return {
                  text: r.text,
                  isError: r.is_error === true,
                  structured: r.structured_content ?? null,
                };
              },
              result,
              job,
            );
          } catch (err) {
            result = {
              tool: spec.tool,
              is_error: true,
              error: `lost background job \`${job}\`: ${err?.message ?? err}`,
            };
          }
        }
        results.push(result);
        printResult(flags.json, result);
      }),
    Promise.resolve(),
  );
  conn.end();
  if (flags.json) {
    console.log(JSON.stringify(results));
  }
  return exitStatus(results, flags);
}

/**
 * The id of the background job an answer started or attached to, else null.
 * Every such answer names the job and the `memlab_job_status` call that
 * collects it.
 */
function startedJobId(tool, text) {
  if (tool === 'memlab_job_status' || typeof text !== 'string') {
    return null;
  }
  const id = /\bjob `([0-9a-f]{6,})`/.exec(text)?.[1];
  return id != null && text.includes(`memlab_job_status({job_id: "${id}"`)
    ? id
    : null;
}

/** True when the call asked for a job itself, rather than being moved to one. */
function askedForJob(spec) {
  const args = spec.args ?? {};
  return (
    spec.tool === 'memlab_start_job' ||
    args.background === true ||
    args.async === true
  );
}

/**
 * Wait for job `id` with `call(tool, args) -> {text, isError}`, and return
 * `result` with the job's answer in place of the notice that started it.
 *
 * A script or `call` has no later turn in which to collect a job, and a
 * server started for one session exits with the CLI, taking its jobs along:
 * ladder tools and `memlab_eval_across` calls that returned a job notice in a
 * script never delivered their results.
 */
async function collectJob(call, result, id, started = Date.now()) {
  const res = await call('memlab_job_status', {job_id: id, wait_s: 90});
  let state = null;
  try {
    state = JSON.parse(res.text.split('\n')[0])?.state ?? null;
  } catch {
    // Not the one-line progress answer: the job has ended.
  }
  if (state === 'running' && res.isError !== true) {
    // Each poll waits up to 90 s server-side, so this does not spin.
    return collectJob(call, result, id, started);
  }
  const secs = Math.max(1, Math.round((Date.now() - started) / 1000));
  // The job's own rows, not those of the notice that started it.
  const rest = {...result};
  delete rest.structured_content;
  return {
    ...rest,
    ...structuredField(res.structured),
    job_id: id,
    is_error:
      res.isError === true ||
      /^Job `[0-9a-f]+` \(`[^`]+`\): \*\*(error|abandoned)\*\*/.test(res.text),
    text: `(memlab-cli waited ${secs} s for background job \`${id}\`, which a script has no later turn to collect.)\n\n${res.text}`,
  };
}

/**
 * A `--json` entry's `structured_content`: the tool's `structuredContent`
 * (typed rows, raw byte counts, node ids), omitted when it has none.
 */
function structuredField(structured) {
  return structured != null ? {structured_content: structured} : {};
}

/**
 * 1 when a call never reached the server. With `--json` or `--read-only`, also
 * 1 when any call reports `is_error` (a refusal included), so a wrapper can
 * trust the exit status. Without either flag a tool error still exits 0, which
 * scripts written before the flags rely on: a nonzero `script` reads as a
 * failed run to them.
 */
function exitStatus(results, flags) {
  if (results.some(r => r.error != null)) {
    return 1;
  }
  const strict = flags.json || flags.readOnly;
  return strict && results.some(r => r.is_error) ? 1 : 0;
}

/**
 * Run `specs` in the session `client` holds; one result per spec. The exit
 * status, as exitStatus() decides it.
 */
async function callDirect(client, specs, flags) {
  const tools = flags.readOnly ? await client.listTools() : [];
  const results = [];
  // One call at a time, chained: JSON-RPC over ONE stdio socket to a stateful
  // server (a loaded snapshot). The server answers one request at a time and
  // later calls depend on earlier ones.
  await specs.reduce(
    (prev, spec) =>
      prev.then(async () => {
        const refusal = flags.readOnly
          ? readOnlyRefusal(tools, spec.tool)
          : null;
        let result;
        if (refusal != null) {
          result = {tool: spec.tool, is_error: true, text: refusal};
        } else {
          const res = await client.callTool(spec.tool, spec.args ?? {});
          result = {
            tool: spec.tool,
            is_error: res.isError,
            text: res.text,
            ...structuredField(res.structured),
          };
          // This session's server exits with the CLI, and its jobs with it,
          // so even a job the call asked for is collected now.
          const job = startedJobId(spec.tool, res.text);
          if (job != null) {
            result = await collectJob(
              (tool, args) => client.callTool(tool, args),
              result,
              job,
            );
          }
        }
        results.push(result);
        printResult(flags.json, result);
      }),
    Promise.resolve(),
  );
  if (flags.json) {
    console.log(JSON.stringify(results));
  }
  return exitStatus(results, flags);
}

function readScript(file) {
  const specs = [];
  const bad = [];
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n].trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    try {
      specs.push(JSON.parse(line));
    } catch (err) {
      bad.push(`${file}:${n + 1}: ${err?.message ?? err}`);
    }
  }
  // Every bad line at once, before any call runs: a half-run batch is
  // harder to resume than a script fixed up front.
  if (bad.length > 0) {
    throw new Error(`invalid JSON in the script:\n${bad.join('\n')}`);
  }
  return specs;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const serverPath = resolveServerPath();
  const flags = takeLeadingFlags(rest, cmd);
  const {socketPath} = flags;

  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(
      [
        'Usage: memlab-cli <command>',
        '',
        '  doctor                      check node, server presence, and a live handshake',
        '  list [--full]               list tool names and descriptions (cut to ~320 chars; --full: whole);',
        '                              the first line points at memlab_tools, which finds tools by question',
        '  schema <tool>               print a tool input schema as JSON',
        '  describe <tool>             print a tool description, then its input schema',
        '  call <tool> <json> [...]    call one or more tools in ONE server session',
        '  script <file.jsonl>         run {"tool":..,"args":{..}} lines in ONE session',
        '                              (terse notes, no "Next:" suggestions; MEMLAB_CLI_VERBOSE=1 for the full text,',
        '                              also against a `serve` process; a call moved to a background job is waited for)',
        '  serve --socket <path>       keep ONE server resident across invocations',
        '  call|script --socket <path> ...   run against a `serve` process (snapshots stay loaded;',
        '                              calls run one at a time, and a call that waits says what is running)',
        '  stop --socket <path>        shut a `serve` process down',
        '',
        'Flags, right after the command (for script, also right after its file):',
        '  --json                      doctor, list, call, script: print one JSON value',
        '                              (call and script: [{"tool","is_error","text","structured_content"?}, ...],',
        "                              structured_content being the tool's structuredContent when it has one)",
        '  --read-only                 call, script: refuse tools not annotated readOnlyHint',
        '  --record <file>             call, script: the server writes one JSON line per recording',
        '                              tool to <file> (emptied first); answers and output are unchanged',
        '',
        "The server's progress lines (`[tool] still parsing …`) go to stderr; MEMLAB_CLI_QUIET=1 drops them.",
        'Server is resolved from $MEMLAB_MCP_SERVER, else dist/index.js next to this script.',
      ].join('\n'),
    );
    return 0;
  }

  // Before every command branch, so no command (`serve`, `doctor`) can
  // silently ignore the flag.
  if (flags.full && cmd !== 'list') {
    throw new Error(`--full works with list, not ${cmd}`);
  }
  if (flags.recordFile != null) {
    if (cmd !== 'call' && cmd !== 'script') {
      throw new Error(`--record works with call and script, not ${cmd}`);
    }
    if (socketPath != null) {
      // A resident server was started without a record file, and its
      // environment can't be changed per connection.
      throw new Error('--record does not work with --socket');
    }
    fs.writeFileSync(flags.recordFile, '', {mode: 0o600});
    // `mode` applies only to a new file; an existing one keeps its own.
    fs.chmodSync(flags.recordFile, 0o600);
  }
  if (cmd === 'doctor') {
    return doctor(serverPath, flags.json);
  }
  if (cmd === 'serve') {
    if (socketPath == null) {
      throw new Error('serve needs --socket <path>');
    }
    return serve(serverPath, socketPath);
  }
  if (socketPath != null) {
    if (cmd === 'call') {
      if (rest.length === 0 || rest.length % 2 !== 0) {
        throw new Error(
          'usage: memlab-cli call --socket <path> <tool> <json-args> [<tool> <json-args> ...]',
        );
      }
      const specs = [];
      for (let i = 0; i < rest.length; i += 2) {
        let args;
        try {
          args = JSON.parse(rest[i + 1]);
        } catch (err) {
          throw new Error(
            `invalid JSON args for ${rest[i]}: ${err?.message ?? err}`,
          );
        }
        specs.push({tool: rest[i], args});
      }
      return callViaSocket(socketPath, specs, flags);
    }
    if (cmd === 'script') {
      if (rest[0] == null) {
        throw new Error(
          'usage: memlab-cli script --socket <path> <file.jsonl>',
        );
      }
      return callViaSocket(socketPath, readScript(rest[0]), flags);
    }
    if (cmd === 'stop') {
      return callViaSocket(socketPath, [{cmd: 'shutdown'}], flags);
    }
    throw new Error(`--socket works with call, script and stop, not ${cmd}`);
  }

  const client = new Client(serverPath, flags.recordFile);
  try {
    await client.init();
    if (cmd === 'list') {
      const tools = await client.listTools();
      if (flags.json) {
        console.log(JSON.stringify(tools));
      } else {
        console.log(LIST_HEADER);
        for (const t of tools) {
          console.log(
            `${t.name}\t${listDescription(t.description, flags.full)}`,
          );
        }
      }
    } else if (cmd === 'schema' || cmd === 'describe') {
      const want = rest[0];
      const tool = (await client.listTools()).find(t => t.name === want);
      if (!tool) {
        console.error(`Unknown tool: ${want}`);
        return 1;
      }
      const schema = JSON.stringify(tool.inputSchema ?? {}, null, 2);
      if (cmd === 'schema') {
        console.log(schema);
      } else if (flags.json) {
        console.log(
          JSON.stringify({
            name: tool.name,
            description: tool.description ?? '',
            inputSchema: tool.inputSchema ?? {},
          }),
        );
      } else {
        console.log(`${tool.name}\n\n${tool.description ?? ''}\n\n${schema}`);
      }
    } else if (cmd === 'call') {
      const specs = [];
      for (let i = 0; i < rest.length; i += 2) {
        specs.push({
          tool: rest[i],
          args: rest[i + 1] ? JSON.parse(rest[i + 1]) : {},
        });
      }
      return await callDirect(client, specs, flags);
    } else if (cmd === 'script') {
      // Parsed before any call, so a bad line fails the script up front.
      const specs = readScript(rest[0]);
      // A script is a whole investigation read by an agent, so explanatory
      // notes are cut to their first sentence for the session (repeats are
      // dropped by the server regardless). MEMLAB_CLI_VERBOSE=1 keeps them.
      await enableTerse(client);
      return await callDirect(client, specs, flags);
    } else {
      console.error(`Unknown command: ${cmd}. Try --help.`);
      return 1;
    }
    return 0;
  } finally {
    client.close();
  }
}

/**
 * Exit once stdout has drained. Writes to a pipe are asynchronous, and
 * process.exit() drops whatever the pipe has not taken yet, which cut a
 * program reading the output off after the first 64 KB.
 */
function exitAfterFlush(code) {
  process.stdout.write('', () => process.exit(code));
}

// Terminal by construction: both arms exit, so there is nothing left to chain
// and no rejection can escape.
// eslint-disable-next-line fb-www/promise-termination
main().then(
  code => exitAfterFlush(code ?? 0),
  err => {
    console.error(err.message ?? String(err));
    exitAfterFlush(1);
  },
);
