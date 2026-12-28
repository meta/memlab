# @memlab/mcp-server

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io/) server that wraps [MemLab](https://meta.github.io/memlab/)'s heap analysis APIs, giving AI coding assistants (Claude Code, Cursor, etc.) interactive tools to explore JavaScript heap snapshots, find memory leaks, and identify optimization opportunities.

It registers about 150 `memlab_*` tools, covering:

- **Single-snapshot analysis**: what the heap is made of, who retains what, detached DOM, duplicated strings, caches and collections.
- **Ladder analysis**: an ordered series of snapshots taken while an interaction repeats. These tools report per-cycle growth rates, fit the growth, and tell a leak apart from a bounded working set or in-flight backlog.
- **Verification**: separating real growth from dev-tool and measurement artifacts, checking that a fix worked, and checking that a result reproduces.

The package also ships `memlab-cli`, which runs the same tools from a shell without an MCP client.

## Prerequisites

- Node.js 18 or later.
- A large V8 heap. The server loads and analyzes large heap snapshots in memory, which can exceed Node.js's default heap limit. Run it with `--max-old-space-size=8192` or higher to avoid out-of-memory crashes. The configuration examples below include this setting.

**Snapshot-size ceiling.** The server keeps the full parsed graph resident: nodes, edges, dominator tree and indexes. A full load needs several times the snapshot's on-disk size in memory. To avoid an out-of-memory crash, which would lose all loaded state, `memlab_load_snapshot` refuses a load in three cases:

- **File size.** The file is larger than `max_file_size_mb`. The default is 900 MB or 0.25 × the old-space limit, whichever is larger. That is 2,048 MB on an 8 GB server. `MEMLAB_MAX_FILE_SIZE_MB` changes the default for every call, and every tool that reads snapshot files (`paths`, `run_dir`, `baseline`/`target`, ...) accepts `max_file_size_mb` for one call. A snapshot that is already loaded is never refused by path.
- **Node/edge count.** The node or edge count in the snapshot header is above the load ceiling. The ceiling is derived from the old-space limit the process is actually running with: about 13.9M nodes and 55.7M edges at 8 GB. Raising the heap raises it with no other change. To make a one-off oversized load anyway, pass `force: true`.
- **Memory headroom.** The projected working set doesn't fit in the remaining old space. In that case the least-recently-used resident snapshot is evicted first, and the load is refused only if it still doesn't fit.

`memlab_snapshot_header` reads a file's node and edge counts without loading it. It tells you whether the file will load, and if not, roughly how large a capture of the same app would. When you load several snapshots with `keep_previous: true`, each one adds its full graph to memory. Unload the ones you're done with via `memlab_snapshots`.

**Which setting raises the heap depends on how the server is launched.**

- **`memlab-mcp` and `memlab-cli`:** these size the heap themselves: 60% of RAM (or of the container's memory cap), at least 8 GB on an uncapped host and at most 48 GB. Set `MEMLAB_MAX_OLD_SPACE_MB` to choose it. `memlab-mcp` keeps a `--max-old-space-size` already given in `NODE_OPTIONS`; `memlab-cli` passes its own flag, which overrides `NODE_OPTIONS`.
- **`dist/index.js` run directly:** set `NODE_OPTIONS="--max-old-space-size=…"`. Node's default (about 4 GB) refuses snapshots over about 1 GB.

By default `memlab-cli` uses 60% of physical RAM, rounded to the nearest GB. The value is never less than 8,192 MB and never more than 49,152 MB. Inside a memory-limited container it uses 60% of the container limit instead, and the 8,192 MB minimum doesn't apply.

## Quick Start

**Claude Code and Codex users**: the [memlab plugin](https://github.com/meta/memlab/tree/main/plugins/memlab)
installs this server together with Agent Skills that teach the agent when and how to use it.
In Claude Code: `claude plugin marketplace add meta/memlab`, then `claude plugin install memlab@memlab`.
In Codex: `codex plugin marketplace add meta/memlab`, then `codex plugin add memlab@memlab`.

### Option 1: Global install

```bash
npm install -g @memlab/mcp-server
```

Then configure (`~/.claude.json` for Claude Code, or `.mcp.json` for Cursor/Windsurf):

```json
{
  "mcpServers": {
    "memlab": {
      "type": "stdio",
      "command": "memlab-mcp",
      "env": {
        "NODE_OPTIONS": "--max-old-space-size=8192"
      }
    }
  }
}
```

### Option 2: npx (no install)

Add to your Claude Code MCP config (`~/.claude.json` for Claude Code, or `.mcp.json` for Cursor/Windsurf):

```json
{
  "mcpServers": {
    "memlab": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "-p", "@memlab/mcp-server", "memlab-mcp"],
      "env": {
        "NODE_OPTIONS": "--max-old-space-size=8192"
      }
    }
  }
}
```

### opencode

opencode reads MCP servers from `opencode.json` in its own format:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "memlab": {
      "type": "local",
      "command": ["npx", "-y", "-p", "@memlab/mcp-server", "memlab-mcp"],
      "environment": {
        "NODE_OPTIONS": "--max-old-space-size=8192"
      }
    }
  }
}
```

To use the memlab Agent Skills with it too, copy the directories under
[`plugins/memlab/skills/`](https://github.com/meta/memlab/tree/main/plugins/memlab/skills)
into `.opencode/skills/` in your project, or into `~/.config/opencode/skills/`.

### Option 3: From source

```bash
git clone https://github.com/meta/memlab.git
cd memlab
npm install
npm run build
```

To check a change, run these in `packages/mcp-server`:

- `npm run test-pkg` reads the source only, so it needs no build or install. It checks that no tool description tells the caller to use a parameter its schema lacks, that every tool is in the tools index, that the tool tables below match that index, and that the version the server reports matches `package.json`.
- `npm run test-units` unit-tests the shared helpers against the built `dist/`: size parsing (`"1MB"`, `"1MB-10MB"`), the paging contract every ranked list uses, and the report formatters (sizes, counts, clamped labels, collapsed retainer runs, tables). It runs every `scripts/check-*.mjs` except the few that `scripts/run-checks.mjs` excludes by name, several at a time, and reports every failure. A new check needs no registration. `node scripts/run-checks.mjs --only <regex>` runs a subset, `--fast` skips the checks marked slow, and `--slow` runs only those. When no check can run (no built `dist/`, or a dependency that does not resolve), it stops with one message that names the command to fix it.
- `node scripts/check-huge-heap.mjs` is the huge-heap gate (opt-in: about a minute and ~10 GB of RAM). It writes a synthetic snapshot with more than 2^24 nodes and runs the whole-heap tools on it through the stock `memlab-mcp` launcher. It fails on a `Map`/`Set maximum size exceeded`, on a scan budget that stops a tool with no output, and on a refusal of the loaded file by path. `--server <dist/index.js>` runs another build instead.
- `npm run test-fixtures` drives the built server against snapshots it generates and checks invariants every report must keep: exact dead-variable answers on hand-built scope-tree snapshots, no share above 100%, partitions that add up, and complete, repeatable paging.

Then configure (`~/.claude.json` for Claude Code, or `.mcp.json` for Cursor/Windsurf):

```json
{
  "mcpServers": {
    "memlab": {
      "type": "stdio",
      "command": "node",
      "args": ["--max-old-space-size=8192", "/path/to/memlab/packages/mcp-server/dist/index.js"]
    }
  }
}
```

## Command Line (`memlab-cli`)

`memlab-cli` speaks the same stdio JSON-RPC that an MCP host does. Use it when no MCP client is attached, for example in a shell script or CI job, or when a host fails to connect to the server.

```bash
memlab-cli doctor                      # check node, server presence, and a live handshake
memlab-cli list                        # tool names and descriptions (--full: not cut)
memlab-cli schema memlab_load_snapshot # a tool's input schema as JSON
memlab-cli describe memlab_load_snapshot # its description, then its schema
memlab-cli call memlab_load_snapshot '{"file_path":"/tmp/a.heapsnapshot"}' \
                memlab_app_heap '{}'   # several calls in ONE server session
memlab-cli script steps.jsonl          # one {"tool":..,"args":{..}} per line, ONE session
```

Every tool the server registers has a CLI entry point; the [CLI Equivalents table in MCP_SKILL.md](./MCP_SKILL.md#cli-equivalents-no-mcp-client) lists each tool's `memlab-cli call` with its required arguments. `node scripts/sync-tool-catalog.mjs` regenerates it from the built server, and `scripts/check-cli-parity.mjs` fails when a registered tool has no row or is missing from `memlab-cli list`.

`list` opens with a line pointing at `memlab_tools`, which finds tools by the question they answer (`memlab-cli call memlab_tools '{"question":"retained"}'`), and cuts each description to about 320 characters at a sentence end; `list --full` prints them whole. The `bin/launcher/memlab-cli` launcher runs it without `node` in front (npm links it as `memlab-cli`).

The server is stateful and loading a large snapshot takes minutes, so `call` with several tool/argument pairs, and `script`, reuse one server process. To keep snapshots loaded across separate invocations, run one resident server and point later commands at its socket:

```bash
memlab-cli serve --socket /tmp/memlab.sock &
memlab-cli call --socket /tmp/memlab.sock memlab_load_snapshot '{"file_path":"/tmp/a.heapsnapshot"}'
memlab-cli script --socket /tmp/memlab.sock steps.jsonl
memlab-cli stop --socket /tmp/memlab.sock
```

The resident server answers one call at a time, in arrival order, because it is stateful. A call that has to wait gets a stderr line at once naming the call that is running and since when (`memlab-cli serve: busy, running memlab_analysis_battery since … (95s); memlab_get_node is queued …`), so a long battery on one shell does not look like a hang on another. For independent analyses in parallel, run separate `memlab-cli` processes.

A call that the server moves to a background job (a ladder tool predicted to run past the foreground budget, or `memlab_eval_across({async: true})`) is waited for before the next call runs: the CLI polls `memlab_job_status` and prints the job's result in place of the job notice, so a script never ends with a result nobody collected. Against a `serve` socket, a job the call asked for (`memlab_start_job`, `background: true`, `async: true`) is left running on the resident server to collect later; without `--socket` every job is waited for, because the server exits with the CLI.

A launcher that configures the server through its environment (an app families directory, a framework buffers file) can give `memlab-cli` the same configuration: the CLI reads `KEY=VALUE` lines from `memlab-cli.env` next to itself, else from `~/.memlab-mcp/memlab-cli.env`, and passes each `MEMLAB_*` variable the environment does not set to the server it starts (`MEMLAB_CLI_ENV_FILE` names another file; empty reads none). Without it, a check run from a shell could read a finding as new that the server the launcher started reads as fixed. `memlab-cli doctor` names the file and the variables it applied, or that it could not read the file (a missing or unreadable file is reported there and in a stderr warning, never skipped in silence).

When the CLI ships inside an agent plugin, `doctor` also reports `plugin_version` (from the plugin's `.claude-plugin/plugin.json`: the directory `MEMLAB_PLUGIN_DIR` names, else a `plugin/` link beside the CLI, else the CLI's parent directory), `plugin_server_version` (the `package.json` beside the plugin's own copy of the CLI) and `version_match` (whether the server that answered the handshake is that version; null when either is unknown), so a harness can tell a stale running server from the one the plugin bundles.

`script` output, and every call against a `serve` socket, is terse, with no "Next:" suggestions. Tables, verdicts, warnings, retainer paths, data results and the calls a line names are kept. Set `MEMLAB_CLI_VERBOSE=1` for the full text; on a socket client it applies to that client's calls. The CLI runs `dist/index.js` next to itself unless `MEMLAB_MCP_SERVER` points at a different server entry point.

Two flags, placed right after the command (for `script`, before or after its file), are for a program that wraps the CLI:

- **`--json`:** `doctor`, `list`, `call` and `script` print one JSON value. `call` and `script` print an array with one `{"tool", "is_error", "text", "structured_content"}` entry per call, where `is_error` is the tool's own report of a failure and `structured_content` is the tool's `structuredContent` (typed rows, raw byte counts, node ids), left out when the tool returns none.
- **`--read-only`:** `call` and `script` refuse every tool whose `readOnlyHint` annotation is not true (see [Tool Safety and Auto-Approval](#tool-safety-and-auto-approval)), answering that call with an error instead of running it.

With either flag, the exit status is 1 when any call reports `is_error`, a refusal included. Without them it stays 0 for a tool error, as before, and is 1 only when the CLI could not run a call at all.

A third flag, **`--record <file>`** (`call` and `script` only, not with `--socket`), empties `<file>` and has the server append one JSON line to it per recording tool call: `memlab_round_audit`, `memlab_leak_report`, `memlab_verify_fix`, `memlab_finding_index` (`check`), `memlab_duplicated_strings` and `memlab_largest_objects`. Each line is `{"contract", "tool", "kind", "at", "data"}`, where `data` holds the tool's verdicts, counts and class names, never snapshot paths or string contents (see `src/session-record.ts`); an owner label or a retainer path keeps code names (a module, a global, a property) and hashes dictionary keys, URLs and script file names. A `memlab_eval` / `memlab_eval_across` call's `tool_call` line also carries `code_hash` (a hash of the code with comments, spacing and numeric literals normalized, so the same question asked of another node id hashes equal), `code_head` (its first 200 characters, with comments, regular expressions, search terms and every quoted value other than a plain one-word code name replaced by a hash) and `code_chars`, which is how repeated eval patterns are found across sessions. Answers, output and exit status are the same with or without it. `doctor` also reports the last upload of those records when a status file is there (see `MEMLAB_UPLOAD_STATUS_FILE`).

Every record also names its `analysis_backend`: `cli` when `memlab-cli` started the server (its handshake names the client `memlab-cli`), `mcp` for any other MCP client. A call with a `run_dir`, from either, also counts itself in `<run_dir>/analysis_backend.json` (`backend` is `cli`, `mcp` or `both`, with each backend's call count, client names and calls per tool), so a reviewer can tell whether a round's analysis ran over MCP or fell back to the CLI.

```bash
memlab-cli call --json --read-only memlab_load_snapshot '{"file_path":"/tmp/a.heapsnapshot"}' \
                memlab_largest_objects '{"limit":5}'
```

## Tool Safety and Auto-Approval

By default, Claude Code prompts you to approve each MCP tool call. **No tool ever modifies the heap snapshot it analyzes.** Most tools are read-only analysis that is safe to auto-approve. The exceptions fall into two groups.

Every tool declares MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` and a `title`), from one table in `src/tool-annotations.ts`. A client that honours them can auto-approve the 134 read-only tools and keep prompting for the ones below: the code runners are marked destructive and open-world, `memlab_prune_run` destructive, and the other writers not read-only.

### Tools that execute JavaScript

> [!CAUTION]
> These tools run JavaScript supplied by the caller, or read from files a round directory provides, **with the full privileges of the MCP server process**. They use `node:vm` to scope the globals they inject, but [`node:vm` is not a security sandbox](https://nodejs.org/api/vm.html). Code can reach the host realm, for example with `Object.constructor('return process')()`, and from there touch the filesystem, network and shell. Treat each call as equivalent to running code on your machine. Heap snapshot contents are attacker-influenceable input, so a prompt injection could steer the model into running hostile code here. **Do not auto-approve these tools**, and avoid the `mcp__memlab__*` wildcard, which would auto-approve them. To remove them altogether, start the server with `MEMLAB_DISABLE_CODE_TOOLS=1`.

| Tool | What runs |
| --- | --- |
| `memlab_eval`, `memlab_eval_across` | The `code` (and `prelude`) you pass |
| `memlab_live_eval` | The `code` you pass, in the live page over CDP, with the page's privileges and session. V8 refuses side effects unless `allow_side_effects` is set |
| `memlab_for_each` | The `filter_code` / `map_code` / `reduce_code` strings |
| `memlab_hypothesis` | The `predicate` / `predicates` |
| `memlab_ladder_probe`, `memlab_replicate` | The probe `code` (and `prelude`); `memlab_ladder_probe` also a saved probe set (`probes`, or the set whose `match` is in the round's URL filter) |
| `memlab_judges`, `memlab_calibrate_judges`, `memlab_switch_matrix` | Invariant probes from `invariants`, `invariants_file`, or a round's `invariants.json` |
| `memlab_ab_compare` | The probe `metrics` and `prelude`, and a saved probe set (as for `memlab_ladder_probe`; passing `metrics` turns the automatic pick off, and `probes: "none"` uses no set) |
| `memlab_analysis_battery` | Runs `memlab_judges` when the round directory holds an `invariants.json`, and a saved probe set whose `match` is in the round's URL filter (`probes: "none"` turns it off) |
| `memlab_batch`, `memlab_start_job` | Can call any other tool, including the ones above |

### Tools with side effects outside the heap

| Tool | Side effect |
| --- | --- |
| `memlab_capture` | Connects to a running Chrome on its remote-debugging port (`port`, else `MEMLAB_CDP_PORT`, else the round's run.json `config.cdp_port`, else 9222), and writes snapshots to `out_dir` |
| `memlab_prune_run` | Gzips a round's snapshot files in place (`mode: "compress"`), or **deletes** them (`mode: "delete"`). The default, `dry_run`, touches nothing |
| `memlab_anonymize_snapshot` | Writes a rewritten snapshot to `output_path` (nothing with `audit_only: true`) |
| `memlab_analysis_battery` | Writes `battery.md`, whose header names the round, the profile and the `memlab-mcp <version>` that wrote it, and per-tool reports to `out_dir` (default `<run_dir>/analysis`), each with a `<tool>.json` summary (verdict, headline, up to 20 main-table rows; merged by `memlab_round_digest({format: "json"})`), and `battery.done.json` with each step's time, output size and status (`timings`). When the leak report names a closure candidate (an anonymous or minified closure), it also writes `closure_growth_by_module.txt`: `memlab_growth_cohort` by source module for that class, against the first rung |
| `memlab_finding_index` | Updates the findings file, and `export` writes to the `to` path |
| `memlab_metric`, `memlab_ladder`, `memlab_probes` | Persist small JSON state files (see [State and Cache Files](#state-and-cache-files)) |

To auto-approve the read-only tools while keeping the rest on manual approval, allowlist the tools you use explicitly. Put the list in `~/.claude/settings.json` (user-level) or `.claude/settings.json` (project-level):

```json
{
  "permissions": {
    "allow": [
      "mcp__memlab__memlab_tools",
      "mcp__memlab__memlab_load_snapshot",
      "mcp__memlab__memlab_snapshot_header",
      "mcp__memlab__memlab_snapshots",
      "mcp__memlab__memlab_app_heap",
      "mcp__memlab__memlab_snapshot_summary",
      "mcp__memlab__memlab_class_histogram",
      "mcp__memlab__memlab_retainer_trace"
    ]
  }
}
```

## How It Works

- **Resident snapshots.** The server keeps loaded `IHeapSnapshot` graphs in memory across tool calls, because loading is expensive for large heaps. Several snapshots can be resident at once (`keep_previous: true`). Tools read the active one, which `memlab_snapshots` switches. Node ids are only valid within the snapshot they came from. Most ladder tools load each snapshot transiently and release it, so they don't change the active snapshot. Any parameter that takes a rung or baseline path (`paths`, `baseline`) also takes a resident handle, which reuses the loaded graph instead of parsing the file again.
- **Light loads.** `light: true` skips the dominator, retained-size and shortest-path pass, which roughly halves load time. Tools that need those values return an error that names the light-safe tools, instead of reporting zeros.
- **Wall-clock guardrail.** Every tool call runs under a wall-clock budget: 90 s by default, or 9 µs per node of the snapshot the call walks when that is longer (about 4 minutes on a 26M-node heap). That is the active snapshot, or the one a per-call `snapshot` or a ladder rung names. Every tool accepts `timeout_ms` to override it for one call; `MEMLAB_ANALYSIS_TIMEOUT_MS` overrides it globally; a value of 0 or less disables it, including the script timeout of `memlab_eval`, `memlab_eval_across`, `memlab_ladder_probe`, `memlab_ab_compare` and `memlab_for_each`. `memlab_sweep` budgets each section separately, so one slow section is skipped and listed instead of failing the report (a skipped detached-DOM headline points to `memlab_detached_dom`, and one whose dedup ran out is labelled a lower bound). `memlab_detached_dom` keeps its work: a census that runs out returns the groups or nodes found so far, labelled PARTIAL with the fraction of the heap scanned (a lower bound, not the total), and its `timeout_ms` is the budget of the whole call, its ladder rungs and `baseline` read included. On a heap where even a partial census is too slow, `memlab_island_doors({top_islands: 10})` finds the ten largest detached DOM islands and the doors into each without one: a pass for the detached nodes, a walk to split them into islands (capped by `max_detached_nodes`), and one walk of the live graph for every door list (continued through the other islands, so a door held through one of them is not missed), each on a share of the budget, with any bound that cut it short named in the reply. When a heap scan runs past the budget, the tool returns a clean "analysis stopped" result instead of wedging the server. The dominator pass inside a load is synchronous, so the guardrail can't interrupt it. That is why the load ceilings exist.
- **Background jobs.** A tool that would outlast the client's tool timeout can run in the background with `memlab_start_job`, or with `async: true` on `memlab_eval`, `memlab_eval_across` and `memlab_analysis_battery`. `async: true` on `memlab_load_snapshot` or `memlab_eval` runs inline when the work is predicted to take under 60 s, since a job would only add a call to collect it; on `memlab_eval_across` it always starts a job. Collect the result with `memlab_job_status` or `memlab_battery_status`; both take `wait_ms` (`memlab_job_status` also `wait_s`), capped at 90 s so the call stays under a 120 s client tool timeout (a larger value is read as 90 s, with a note), return as soon as the work finishes, and a RUNNING reply says when it was written. While a job runs, `memlab_job_status` answers with one `{state, pct, eta_s, elapsed_s, phase}` line (`detail: "notes"` adds its progress notes); `phase` is the stage it is in, the rung for a ladder job, and for an async snapshot load `resolve / fetch`, `guards`, `parse + dominator pass`, `index` or `diagnose`. An async load's `pct` and `eta_s` come from its predicted time, read from the file header (after the fetch, for a file fetched from the remote snapshot store, and then counted from the end of the fetch).
- **Parameter names.** A parameter a tool does not declare is refused with the closest name it does (a substring, a typo within two letters, or a name that means it, such as `depth` for `profile`), never dropped silently. A few names are read as the one they mean, and the reply says so: `path`, `file`, `snapshot_path` and `snapshot_file` as `file_path` or `snapshot` (whichever the tool takes), `file_path` as `snapshot`, `snapshots` as `paths`, `id`, `node` and `nodeId` as `node_id`, `className` as `class_name`, `runDir` as `run_dir`, `run_dir` as `run_json` (`memlab_hunt_report`, `memlab_analyze_run`), `expression` and `js` as `code` (the eval tools), `before`/`after` as `baseline`/`target`, `app` as `workstream` (`memlab_finding_index`, which also reads `query` on `list` as `title`), `limit` as `n`, `page_size` or `top` (the first the tool takes). Some change shape on the way: `node_id` as `node_ids: [id]` or `seed_node_ids: [id]`, a one-element `node_ids` as `node_id`, `snapshot` (or `path`, `file_path`) as `paths: [snapshot]` on a tool that takes `paths` but no `snapshot`, a one-element `paths` as `snapshot`, and `baseline` + `target` (or `before` + `after`) as `paths: [baseline, target]`. On a tool without `run_dir`, `run_dir` with optional `rungs` is read as the `baseline` and `target` rung paths (default first and last), as `paths` (default every rung), or as `snapshot` (default the last rung), and the reply names the rungs it picked; on a tool with `run_dir` and `paths` but no `rungs`, `run_dir` + `rungs` is read as `paths`. A rung is an index (negative from the end), a cycle count like `"c50"`, `"r2"` (the rung file `rung_02_…`), `"first"`, `"last"`, `"settle"` (`"settle_off"` / `"settle_on"` in an A/B round), or a file name; one that names no rung, and a snapshot path that does not exist, are answered with the rungs that do exist and the closest match. `background` on a tool with no background mode is dropped with a note. A budget past its maximum (`wait_ms`, `limit`, `top`, `page_size`, `max_*`, …) is read as the maximum, with a note, instead of the call being refused. A call is refused only when the meaning is ambiguous: an alias and the name it means given different values, or several values where the tool takes one.
- **Refusals.** A refusal is a plain error result (`isError: true`, nothing ran), not a protocol error, so the client does not append the whole input schema and a script reads it as a failed call. An unknown parameter is named first, with a "did you mean", then the tool's parameters with their types (`*` marks the required ones). A value the schema rejects is checked before the call runs and gets one line per problem: `` `kind`: got "dev_only"; expected one of retainer-path | update-queue | … ``. Every refusal (in `memlab_batch` too) ends with the call that prints the full schema: `memlab_tools({tool: "<name>", schema: true})`.
- **Snapshot header.** A reply starts with `> Snapshot: …` only when the call read that snapshot: the active one, or the rung files it read by path. A refusal, and a tool that reads no snapshot (such as `memlab_finding_index` or `memlab_job_status`), prints none.
- **Compressed snapshots.** Snapshots may be gzipped. The loader resolves `<file>.gz` transparently, decompressing into a private per-user cache directory under the OS temp dir.

## Reading the numbers

memlab and the browser's own heap profiler read the same snapshot, but a few figures are defined or grouped differently. When two numbers disagree, check this table before treating it as a bug.

| memlab | Heap profiler | How they relate |
| --- | --- | --- |
| Self size | Shallow size | The same value: the object's own bytes. |
| Retained size of a node | Retained size | The same definition: what the dominator tree says freeing this node would free. |
| Class retained size (`memlab_class_histogram` with `include_retained_size`) | Retained size of a constructor row | Both count each byte once even when instances hold one another. memlab marks a row `~` when it only has an upper bound. Rows overlap across classes, so neither adds up down the table. |
| Class key `type::name` (e.g. `closure::onClick`, `object::Map`) | Constructor name, with `(closure)`, `(string)`, `(array)`, `(system)` groups | memlab keeps the node type in the key, so a closure named `Map` and a `Map` object are different rows. |
| Total (`memlab_snapshot_summary`) | Total size | Both are the root's retained size plus `extra_native_bytes`, the native memory that has no node. |
| Distance (`memlab_get_node`) | Distance | Hops from the root over strong edges, with page globals at 1. |
| Detachedness (`memlab_get_node`) | Detached flag | The snapshot's own three states: attached, detached, unknown. JS objects are always unknown. |
| Default lists | Everything | `memlab_largest_objects` and several scans leave out engine-internal node types (arrays, code, native, synthetic) unless you ask for them by `node_type`. |
| Engine code in a delta | Listed with the other classes | `memlab_explain_delta` and `memlab_dev_subtracted_delta` sum V8 engine code (compiled code, bytecode, feedback and inline caches, and what code flushing drops) in one line instead of ranking it with app classes. It grows as new paths are compiled and shrinks when cold code is flushed, and no app fix changes it. `include_engine: true` lists it in the tables. |

Dev-only figures (the `Dev-only` column of `memlab_leak_report`, production-only totals in `memlab_explain_delta` and `memlab_dev_subtracted_delta`) leave out memory reachable only through a dev root or a dev edge. Dev edges include React `_debug*` fields, Fast Refresh registries and the React Compiler's dev hook-guard links: a compiler temporary `tN` holding a closure into an earlier context of the same scope, which a production compile never creates. Memory reached through a debug overlay's keyboard shortcuts (a layer under the shortcut registry's `_tokenLayers` keyed d, e, f, m, p, LEFT, RIGHT, or a sampled node that is itself a token whose callback property is a `*DebugOverlay` closure; a holder further up with such a callback does not count), which a test-user feature gate turns on, is labelled flag-gated rather than production. Dev roots include the Next.js dev server's debug channel: the `pairs` Map in the scope of `getOrCreateDebugChannelReadableWriterPair`, one readable/writer pair per request, which only `next dev` has; it is subtracted like the Fast Refresh registries and reported as its own family.

Every `memlab_leak_report` opens with one headline under its heap line: **Dev-only share of growth: X (Y%)** of the listed classes' net byte growth, each class counted as its net bytes times the share of its instances reachable only through dev roots or dev edges (`structuredContent.dev_growth`). Past half, the line says the growth is mostly a development-build artifact. When rows are tagged dev-only or flag-gated MODULE (held by ordinary references, so the dev-root share misses them), the bold part also gives the non-production share with those rows counted whole (`; X (Y%) counting N dev-only or flag-gated MODULE row(s)`; `dev_growth.nonProdBytes`, `dev_growth.moduleRows`). `memlab_hunt_report` and `memlab_round_digest` repeat the line from the round's battery leak report (`<run_dir>/analysis/memlab_leak_report.txt`), or say it was not measured, so a development build's growth does not read as a large leak even without a preset that subtracts it.

The leak report's table clips long class names; `structuredContent.rows` (and `rows` in its `format: "json"` answer and the analysis battery's `memlab_leak_report.json` sidecar) lists every row with its class as the table names it but unclipped (`(unnamed array)` for a class with no name; a string's content is still cut at 200 characters), its `record_class` (the class as a session record writes it: value-named types hashed, cut at 200 characters), its type, a `fingerprint` (`<record_class>:<type>`, the runs app's fallback fingerprint; a hash replaces the end past 256 characters), the verdict, net count and bytes, rate, shape and settle state.

An app can also have its own dev-only tool: an auditor or profiler that only its development build runs, kept on an ordinary object that no built-in family recognises, so its memory reads as app memory and a development build looks like a leak. `dev_roots` names such objects for one call: node-name regexes (for example `["^MyDevAuditor$"]`) on `memlab_artifact_budget` and `memlab_dev_artifacts`. Each matching object becomes a dev root, so what it alone keeps alive moves from App to Dev/automation-retained, and `app_delta` leaves it out. A run directory's `run.json` can carry the same list as `dev_roots`, and `memlab_analysis_battery` passes it to both tools. An invalid regex is refused. `MEMLAB_DEV_ARTIFACT_NODE_PATTERN` does the same for every call of the process; `dev_roots` keeps the pattern with the app it belongs to.

A node is dev-only when nothing reaches it from a GC root or a module's top-level scope once every dev edge is cut, which is a reachability test on the whole graph, not a look at the shortest path. On a development build the shortest path often runs through Fast Refresh, because a hook signature closes over every module that defines hooks, so that path alone proves nothing. Every tool that prints a dev-only label (`memlab_detached_dom`, `memlab_dev_artifacts`, `memlab_dev_subtracted_delta`, `helpers.isArtifact`, the production paths in `memlab_retainer_trace`, `memlab_dominator_chain` and `memlab_leak_report`) reads one cut graph per snapshot. A node whose shortest path crosses a dev edge but that the cut graph still reaches is labelled `production-reachable (dev path is only the shortest)`, and the tools print both the dev path and the surviving production path. An object that the DevTools console holds counts as app memory when the app holds it too, and a WeakMap value counts only once both its key and the WeakMap's table are reached (a production key does not keep a dev-only WeakMap's value alive). A scope variable that holds a Fast Refresh signature function (`var _s = $RefreshSig$()`, recognised by its `savedType` slot) is a dev edge too, so the `allSignaturesByType` entries that hold one another through their `getCustomHooks` closures read dev-only.

Ladder tables (`memlab_eval_across` growth, `memlab_collection_diff`, `memlab_collection_trend`, `memlab_sequence_analysis`, `memlab_leak_report`, the `memlab_sweep` growth section) print one Shape per row from a shared helper: `linear`, `step→flat`, `late-step`, `drains-at-settle`, `transient`, `flat` or `unknown`, beside the last-interval Δ and, in `memlab_eval_across`, the rate per cycle of each interval. Only `linear` with a non-zero last-interval Δ that survives the settle rung is a leak candidate: a step that then stays flat also never fell, so "grew at every step" is not printed as a leak signal any more. Two rungs give `unknown`.

`memlab_hypothesis({class_name})` turns one growing class into the standard explanations for it, tested together over the ladder: its instances captured by closures held in a Set or Map (a subscriber set), held as a Map value or plain-Object property (a cache without eviction), reached through a `queue` / `pending` / `next` edge (an update queue), held under a detached DOM node, captured in a scope beside a fiber or `stateNode` (a closure over a component), or captured by a timer or listener callback. Each is expected to grow, so the row that PASSes names the mechanism holding the new instances, and an Example column gives one matching node id on the last rung to trace. A first row counts every instance for scale. The holder checks look one level up (two through V8 storage such as a collection's table or a scope), so a FAIL rules out only a direct holder of that kind.

`memlab_collection_diff` also prints a least-squares slope per row (`LSQ/cycle (r²)`, fitted on the driven rungs) and, with `include_payload` (default on), what its top 5 rows hold: for each, the newest 200 entries of the largest instance on the last rung, the class that dominates them with its share, and a compact sample holder chain. A closure entry counts as the objects its scope captures, one level deep, so a module-level `Set` of subscriber callbacks is named by the data source the callbacks keep alive rather than by the anonymous functions.

The browser's performance-timeline buffers (`PerformanceEventTiming`, `LayoutShift`, `LayoutShiftAttribution`, `LargestContentfulPaint`) hold at most a fixed number of entries per document. A class of these at or under its cap reads `⏱ browser performance buffer under its cap (bounded)` in `memlab_leak_report`, `memlab_sequence_analysis` and the verdict table's artifact column, and is not a leak candidate; past the cap, something else holds the entries and the row is not labelled.

In `memlab_leak_report`, a row that grew at every step and survived settle is checked with `memlab_bound_evidence` on its newest instance before it is called a LEAK candidate: when the collection holding it has a cap at or above its size, an LRU shape (a Map beside a linked list) or a per-entry expiry timer, the row reads `📏 bounded by design` with what bounds it, and is a leak only once it grows past that.

The leak report's class table is ranked by bytes and cut to `limit` rows above a `min_growth_count` floor, so a leak of small objects can miss it. Every report therefore ends with "Count growth (all sizes)": up to 30 classes not in that table whose instance count rises on a least-squares line (3 or more rungs, r² ≥ 0.95, at least one instance per cycle, or per rung without a cycle axis), steepest first, with the counts per rung, the slope, r² and net bytes. Known artifacts stay out unless `include_artifacts` is set. Compact output keeps the section.

A growing native population whose newest instance's shortest path runs from the document only through its internal slots (`HTMLDocument → InternalNode[26] → … → ReadableByteStreamController`, no JS object on that path) is listed under its own note: likely Blink loader or stream state with no URL in the heap. Only that one path is read, so the note asks for a `memlab_retainer_trace` of the node before concluding no JS object holds it, and then a network trace to tie it to requests.

When run.json has per-rung request windows, rows whose growth is the same multiple of one request path's count at every interval (and that path's own rate varies) are grouped under that path: likely one per-request cause, to be traced once and reported as one finding. Each such record row carries `request_lock: {path, per_request}`.

On a round whose run.json says `environment.dev_build: true`, a row with at least 95% of its instances held only through dev roots reads `🛠 dev-build artifact` (verdict `dev_artifact` in the record) and is to be replicated on a production-like build before filing. The leak report's record rows also carry `dev_share` and `dev_build`, so a finding filed from several rounds can be checked against every one of them, plus `counts` (the per-rung instance counts) and, when the owner vote over the newest instances ran, `cohort_owner: {label, votes, of, kind}`.

The Shape's per-interval rate is per cycle by default. `memlab_validate_finding` and `memlab_counterevidence` take `axis: "time"` (run.json `elapsed_s` per rung) or `axis: "requests"` (run.json request windows, cumulative; `axis_path` keeps the paths containing it, and one that matches no request in any window is refused) for a population that grows per event rather than per cycle, such as an adaptive poller that slows down once idle: one record per poll reads `unknown` per cycle and `linear` per request.

The verdict table and the leak gate also read React update queues: an `update` row counts the pending update records `memlab_react_update_queues` names for one component or setter, per rung, so `memlab_validate_finding({population: "update:<label>"})` gates the records a no-op `setState` leaves behind instead of a closure or string class that happens to share the setter's name.

Over a ladder, `memlab_react_update_queues` ranks components by the least-squares slope of their pending records (the `LSQ slope` column, with r²) rather than by the first-to-last change, so a component that jumped once on the last rung does not outrank one that grew on every rung. A pending update counts as a no-op when its action is the state already rendered or when React precomputed its result (`hasEagerState`) and that `eagerState` is the hook's current state, which is what an updater returning its input (`setX(x => x)`) leaves behind. Each component row also gives the self bytes of its pending records and the bytes per record (`Pending bytes`, on the last rung over a ladder), and the report prints the compact retainer path of the fiber that owns each component's longest queue, so a finding has its figure and its holder from one call. When two or more linearly growing no-op rows grow at exactly the same per-cycle rate, a "Probably one trigger" section groups them: one event (a document-level class change, a shared listener) is likely calling each of those setters once per cycle.

A probe population that grows linearly is a finding in its own right. Over a ladder, `memlab_react_update_queues` lists every component whose pending records rise by at least one per cycle on a least-squares line with r² ≥ 0.9 under "Probe findings", each with the fingerprint `memlab_finding_index` computes for it: `kind: "update-queue"` with `component` and `hook_ordinal` (or `setter`), else `kind: "probe"` with `probe: "react_update_queues:<component>"`. `structuredContent.probe_findings` carries them with the per-rung counts, slope, r² and the records' bytes on the last rung. A `memlab_leak_report` on the same rungs (unchanged since the probe read them; the analysis battery runs the probe first) lists them too, in its `structuredContent` and in its session record's `probe_findings`, so a leak no class row names still has an id to check, record and register a fix against.

On a minified build, variable names are mangled but record fields are not. A probe that returns -1 ("not found") at every rung, or a positive control whose edge is missing on a minified heap, is reported UNRESOLVED rather than FLAT or FAIL. A `map-size` positive control can declare `value_keys` (property names its values carry) so it is found by shape instead.

`memlab_report_lint` also checks a draft's numbers before it is filed. Pass the draft as `text` (or a markdown `path`) with one snapshot (`file_path`) or two (`before` and `after`, paths or resident handles). Each numeric claim comes back confirmed, refuted with the measured number, or unverifiable: the heap grew, shrank or stayed flat (by a size, "from A to B", or `heap_grew=yes|no`; a "growing leak" in a heap that shrank is refuted), the heap total, a class named in backticks (or a CamelCase class name, or a detached element's `Detached X` name) with a self or retained size, an object count, or a change of either, and the detached-DOM total, which must be the dominator-deduped figure (a quoted per-node sum is refuted as one). A change needs two snapshots, so with one it is unverifiable. Sentences and table rows are read by pattern only, and the reply lists what it does not check: retainer paths, causes, savings and what-if figures, percentages and per-cycle rates. When a sentence is ambiguous it is skipped, never read as the opposite claim: a negated direction ("did not shrink", "not a growing leak") is not checked, except "did not grow", "hasn't grown", "not growing" or "no growth", which a shrink also satisfies; "40% of the heap" or a "Total size" column next to a class is the class's figure, not the heap total; and a plain table cell takes the unit in its column header (`Self (bytes)`), so a delta column with no unit and no count word is skipped. If the retained-size or detached-DOM scan runs past its budget on either snapshot, those claims are unverifiable and the rest are still checked. Sizes match within 15% (counts within 10%), and a heap change under 1% of the heap (at least 256 KB) reads as flat. With a ladder (`run_dir` or `paths`) it gates each leak classification as well.

## Getting a Heap Snapshot

Both `.heapsnapshot` files and `.heaptimeline` files (snapshots recorded with allocation tracking on) load, and either suffix may be left off a handle. `memlab_allocation_sites` reads the allocation stacks such a capture carries. Given a hunt round's `run_dir`, it reads the rung that round's run.json `alloc_rung` names (a final rung the runner captured with allocation tracking on over its last cycles), so `class_name` of a class that grows names the line of code its new instances come from.

### Source maps

On a minified build a function is `t` at `app.js:1:48213`. When the app's source maps are on disk, memlab maps such positions back to the original file, line, column and name: allocation frames (`memlab_allocation_sites`, which also takes `source_map` per call), closure positions and closure names in `memlab_retainer_trace`, and `helpers.sourceOf` in `memlab_eval` (an `original` field). Point it at the maps with `memlab_snapshots({source_map})` for the session, or `MEMLAB_SOURCEMAP_DIR` at startup: a directory searched for `<script file>.map`, then `<url path>.map`; one `.map` file (applied only to the script its `file` names); or a path pattern with `{file}` (the script's file name) and `{path}` (its URL path). Only local files are read, and only revision 3 maps with a flat `mappings` field (not index maps with `sections`). With none configured nothing changes and nothing is read. A map is decoded once, and the last 8 are kept.

### Chrome DevTools

1. Open DevTools (F12) > Memory tab
2. Select "Heap snapshot" and click "Take snapshot"
3. Right-click the snapshot in the left panel > "Save..."
4. Save the `.heapsnapshot` file

### Live page and workers (`memlab_capture`)

Start Chrome with `--remote-debugging-port=9222 --user-data-dir=<temp dir>` (Chrome 136 and later ignore the port flag on the default profile), then call `memlab_capture` with an `out_dir`. It snapshots the page and its dedicated workers, which a page snapshot never contains. Load the resulting files with `memlab_load_snapshot`, or compare them with `memlab_realm_summary`. Snapshots record every number's value by default (`numeric_values: false` turns it off), so caps, limits and timer delays read as numbers in `memlab_get_value`, `memlab_bound_evidence` and `helpers.value`. `memlab_capture` and `memlab_live_eval` take the port from `port`, else `MEMLAB_CDP_PORT`, else the CDP port a leak-hunt round's run.json records (`run_dir`, the run the server read last, or the active snapshot's round), else 9222, and each reply names the page it attached to and where the port came from.

`memlab_live_eval({code, url_filter})` evaluates one expression in the same page and returns its JSON value, to check a hypothesis against the running app (is a global defined, how long is a queue now). It refuses expressions V8 cannot prove side-effect free unless `allow_side_effects` is set, and stops at `timeout_s` (default 10).

`memlab_capture({list_targets: true})` lists the pages Chrome offers, to choose `url_filter`. Give each capture a `label` ("baseline", "after-10-opens") and it is recorded in `<out_dir>/checkpoints.json`. Any tool that takes a snapshot path then accepts `checkpoint:<label>` (or `checkpoint:<out_dir>#<label>`, and `checkpoint:<label>/<worker title>` for a worker), so "capture, interact, capture, compare" is `memlab_diff_snapshots({before: "checkpoint:baseline", after: "checkpoint:after-10-opens"})`, with each side's capture time in the report.

### Node.js

```js
const v8 = require('v8');
const snapshot = v8.writeHeapSnapshot();
console.log(`Heap snapshot written to ${snapshot}`);
```

### Snapshot ladders

The trend tools work on an ordered list of snapshots captured while one interaction repeats. A ladder can be given in three ways:

- **`paths`:** an explicit, ordered list of snapshot files. Cycle counts are recovered from `rung_NN_cNNN.heapsnapshot` filenames. Otherwise the rungs are assumed evenly spaced, and the report says so.
- **`run_dir`:** a round directory whose `run.json` manifest lists the rungs, the cumulative cycles at each rung, and an optional settle rung captured after idle and GC. The per-cycle axis is then measured rather than assumed. `memlab_leak_report`, `memlab_settle_check`, `memlab_detached_dom` and `memlab_pending_promises` read the settle rung by default (`include_settle: false` skips it) and mark each grown row `HELD` or `DRAINED` at settle (when run.json marks the settle rung as taken on a new document, `settle_rung.new_document`, `memlab_leak_report` and `memlab_settle_check` report the settle as not comparable instead); a drained row never reads as a STEP or LINEAR leak, and the analysis battery prints "Detached DOM: DRAINED at settle — not a leak" above its digest when a detached ladder's growth is gone at settle.
- **`ladder:<name>`:** a name registered once with `memlab_ladder`, together with its capture provenance.

## Tools Reference

Call **`memlab_tools`** first when you are not sure which tool fits. It prints this index from the running server, filters by `question` (for example "growing", "retained" or "artifact"), finds a tool's group with `tool`, and prints a tool's input schema with `tool` plus `schema: true`. From a shell, use `memlab-cli schema <tool>`.

Tools are grouped by the question they answer. Within a group, try them in the order listed. A few tools appear in more than one group. The tables below are generated from `src/tools/tools-index.ts`, the same index `memlab_tools` prints (`npm run sync-catalog`; `npm run test-pkg` fails when they drift).

Every single-snapshot tool takes an optional `snapshot`: a resident handle, or a `.heapsnapshot` path that is loaded for that call only and released afterwards. Every parameter that names a resident snapshot (`snapshot`, `handles`, `baseline` / `target`, `memlab_snapshots` `handle`, …) takes the same references: its handle, its file stem or path (`.heapsnapshot` or `.heapsnapshot.gz`; a compressed rung's handle has no suffix either), `r<N>` for its rung number (`rung_NN_…`; the N-th loaded when no rung files are resident), and `first` / `last` / `settle`. A name that fits two residents (two rounds' `rung_00`) is refused, the error says which rung number is held by which files, and lists every resident with the aliases it answers to; two residents of the same file count as one. Concurrent calls that need the same rung file parse it once, `memlab_load_snapshot` of that file included: the later ones wait for the first parse and reuse its graph. The active snapshot does not move, so two captures can be queried side by side without `memlab_snapshots({action: "switch"})` between calls. The same holds for the ladder tools and `memlab_eval_across`: a borrowed snapshot is active only inside the call that borrowed it, so overlapping calls (a background job beside another call) each read their own snapshot and leave the session's active snapshot where it was.

The retainer samplers pick instances the same way: `memlab_retainer_summary` `sample_strategy` and `memlab_trace_all` `sample_order` take `newest` (the highest heap-object ids, the cohort a ladder added), `stratified` / `spread` (across the id range and the retained-size deciles), and for the summary `by-size` (its default); either name is read as the other. `memlab_cohort_owners` reads `class_name` as `classes` and `limit` as `n`.

`memlab_trace_all({format: "compact"})` prints one line per path cluster instead of the table and a block per path: `#k ×objects (share, retained): Name.edge → Name.edge → …`, with abbreviated names, framework frames folded to `⋯` and a head shared with an earlier cluster printed as `= #j for N hops`. `memlab_retainer_summary` takes the same `format` (`"compact"` is `compact: true`). On every printed retainer path, an edge name longer than 40 characters is clipped.

`memlab_what_if({edge})` checks a hypothesised root cause by cutting one reference: `{from: 123, name: "items"}`, or `"123.items"`, `"@123[3]"` or `"Registry @123 .items"` as a retainer trace prints the hop. It recomputes reachability from the GC roots without that one edge and reports the bytes and nodes that become unreachable. When the target stays reachable it says the edge is co-held, frees 0 B, and names other references that hold it; otherwise it calls the edge the sole door.

`memlab_react_owners({node_id})` names the React owner of ONE node. A hook, its queue, its `memoizedState` value or an update record pending on its queue reads as `Component › hook #k (useState #n)`: `#k` is the position in the fiber's hook list (from 0), and the useState/useReducer number counts only state hooks, so it is the Nth such call in the component source. A DOM node reads as its host fiber, from its `__reactFiber$` property or its nearest React-rendered ancestor's, and the component that rendered it. Anything else falls back to the fiber the population mode's referrer walk reaches. `structuredContent` carries the fiber, component and hook.

`memlab_find_nodes_by_class`, `memlab_cohort_owners` and `memlab_trace_all` resolve a class name the snapshot does not have to its ONLY near miss, and say so (`Resolved class name "JSArrayBufferData" → "system / JSArrayBufferData"`): a name that differs only in case or in the spaces around `/`, else a name whose last ` / ` segment it is. When several names fit, nothing is resolved and `memlab_find_nodes_by_class` keeps its near-miss list.

`memlab_cohort_owners` also answers "who holds class X, by bytes" in one call. `select` picks the instances it tallies: `newest` (the default), `largest` (by retained size) or `all` (every instance up to `n`; above that, `n` spread evenly over the heap ids, and the heading says it capped). `order: "bytes"` ranks the owner rows by the instances' retained bytes instead of their count. Every row names the `Class.edge` its instances hang off (**Held via**: the nearest named hop on their shortest path, past V8 storage and buffer views; with `order: "bytes"`, the hop that holds the most bytes), and the instances' retained bytes and share; the heading says how much of the class's bytes the tallied instances hold. It works for native backing stores: `classes: ["system / JSArrayBufferData"], select: "largest", order: "bytes"` names who keeps the buffer bytes, because `ArrayBuffer` and typed-array views are never counted as owners.

With `run_dir`, `memlab_cohort_owners({shape: true})` also counts each owner row's instances on every rung (settle last) and adds a **Shape** column (`linear`, `step→flat`, … as `memlab_eval_across` compare "growth"), e.g. `step→flat (0 → 400 → 400 → 400)`. A table built once, lazily, owns a class's newest instances as surely as a leak does; only a `linear` owner grows every cycle. It costs one parse per rung.

`memlab_retainer_trace({compact: true})` prints only the app-meaningful nodes of the path on one line (`root → global @6 .registry → Registry @9 .items[3] → Item @123`: `system / …` internals, `(…)` and synthetic nodes, V8 storage and plain `Array` hops are skipped and their edges joined), then one sentence naming the holder and the edge to cut (`Fix: cut \`Registry.items[3]\` (@9).`), or "No holder on this path" when the only nodes above the object are roots, `system / …` nodes or V8 storage (no edge the app can cut), with the same "one of N references" warning as the full trace. Its structured content is the compact `path` (each hop's `via`) and the `fix` sentence. The default output is unchanged.

`memlab_retainer_trace` follows only strong references by default (`strong_only: true`). A weak edge or a WeakMap key→value pair (an ephemeron) keeps nothing alive by itself, so when the shortest path crosses one, the trace shows the shortest path of strong references instead and says so. When no strong path exists, it says the object is retained only via an ephemeron and prints why that entry's key is alive (`retained only via ephemeron; key @id alive because:`, followed by the key's own strong path, nested up to three levels when a key is itself a WeakMap value). Non-strong hops are marked inline as `[weak]` or `[ephemeron key=@id]`, also in tree and compact output. `strong_only: false` shows the shortest path as memlab computes it.

`memlab_retainer_trace` on a scope (`system / Context`, such as a module scope holding a cache) also lists the scope's five largest variables by retained size, and returns them as `context_variables`, so the variable holding the memory is named without a `memlab_closure_inspection` call.

In `compact` mode `memlab_retainer_summary` prints a pattern that shares its start with an earlier one as only the hops where it differs; when that leaves fewer than six hops, it adds a `Tail (last 6 hops)` line, so every pattern names what holds its instances.

`memlab_intern_opportunities` groups strings held as array elements by column for rows held as arrays (`[3]`), and as one group for a list held by a property (`Run.job_ids[]` is one `[0..8]` row, not nine). For a cross-load group it reads where two of the group's own copies of a value sit, a value it holds exactly twice when there is one, else its top value (a value repeated within each generation can put its first two copies in one; copies under another property or shape count for that group, not this one): under two holders that each retain a large share of the group (two datasets, a double buffer, which the verdict calls a retention bug) in two named fields of one record, such as a raw and a parsed form of it (the verdict says to keep one copy, which no intern pool replaces), or in sibling records of one collection (each record holds its own copy, which the verdict calls structural duplication, to fix where the records are built). The verdict and a "Where the cross-load copies sit" list name the owning root (`global:…`, `module:…`) and how each side hangs off it (`.stale`, `["run-5"]`). A group whose copies are held only through pending async work (a suspended async function or generator, a pending promise or its reaction) is marked ⏳ in-flight: a transient working set, reported in its own bucket and left out of the within-load headline and the double-buffer verdict. The over-cap part of the within-load figure (strings past the 128-char cap) is split by copies per value, counted over each group's over-cap values only (its short values can be copied far more often), and an "Over-cap groups" list gives each such group's over-cap values, their copies per value and bytes with the fix that fits: an uncapped pool for the field at 8 or more copies per value, otherwise one kept copy with a reference or hash, or a dedupe where the value is produced. `daily_sweep: [files]` screens up to 20 snapshots in one call, loading each in turn, with one row per file: within-load and cappable bytes, the verdict, the top group and the largest retainer with its Map key or holder. Every file is size-checked first: one over the per-file load limit is refused in its row, unparsed (load it with `memlab_load_snapshot` first to screen it).

Every byte-size filter (`min_retained_size`, `min_self_size`, `min_bytes`, …) takes bytes or a size such as `"1MB"` or `"500KiB"` (KB = 1000 bytes, KiB = 1024). `memlab_query_objects` also takes ranges: `"1MB-"`, `"10KB-1MB"`, `"-1MB"`.

Ranked lists page the same way: pass `offset` to skip rows, and every page ends with "Showing a–b of N … Next page: `offset: k` (`page: "…"`)". The `page` value is an opaque token for the same offset, also returned as `pagination.next_page` in `structuredContent`; the tools with an `offset` parameter take it as `page` in place of the arithmetic. Ties are broken by node id, so the same offset always shows the same rows.

`memlab_leak_report` and `memlab_hunt_report` take `sections`. Omitted (or `["all"]`) it is the whole report, unchanged, because the analysis battery, round digests and skills read its sections. `["digest"]` is one screen: the title, every bold verdict or warning line (the gates, the dev-only share, the probe findings), the first 5 rows of the main table (the rung ladder for a hunt report) and the names of the sections; naming sections prints those in full. `memlab_snapshots({max_name_length: N})` clips node names in every tool for the rest of the session (including the `name` in `memlab_eval` helper results), `memlab_snapshots({table_format: "csv"})` renders every table as compact CSV, about half the size of the aligned markdown on a 50-row page.

`memlab_snapshots({terse: true})`, or `MEMLAB_TERSE=1` at startup, makes every tool print only what a decision is made from: headings, tables (without alignment padding), verdict and warning lines, finding bullets and code. Explanatory notes, long prose paragraphs, suggested next steps and the load-time orientation menu are dropped, and `memlab_retainer_trace` leaves out sizes unless `show_sizes` is passed. `memlab_retainer_trace` folds V8-internal hops in the middle of a path (its header counts them; `expand: true` prints every hop) but always prints the traced node and its direct holder, even when they are native or internal nodes. On one round, the `memlab_leak_report` / `memlab_detached_dom` / `memlab_event_listener_leaks` trio went from about 15.5 KB to 6.6 KB.

`memlab_sweep` opens with a detached-DOM headline: the dominator-deduped reclaimable figure for the pinned production nodes, never the per-node sum that counts nested subtrees once per ancestor. It runs under its own section budget; when the scan runs out the headline says skipped and points to `memlab_detached_dom`, and when only the dedup runs out it prints the figure reached so far as PARTIAL, a lower bound. With two or more snapshots (`paths`, or several resident), the sweep also prints class byte deltas, oldest → swept: the heap's total change and the top classes by Δ self size, so a few large buffers that a count-ordered diff buries are listed. The whole reply, header, notes and timings included, stays within about 15 KB (34 KB with `detail: "full"`).

`detail: "rows"` on `memlab_sweep`, `memlab_quick_diagnosis`, `memlab_collection_diff` and `memlab_diff_snapshots` prints one verdict row per finding instead: kind, key, per-rung count, Shape and last-interval Δ (on a ladder), bytes, known family and owner, in one unpadded table, with the explanations, next-step calls and per-section notes left out (the sweep keeps its residual call). The default stays the full report (`detail: "full"`, or `"leads"` for the sweep), because round digests and skills read its sections. On a 3-million-node dev-build ladder the four replies went from 15.6 / 7.6 / 8.1 / 6.6 KB to 4.5 / 3.3 / 2.3 / 2.7 KB.

A report repeated for the same run in one session prints its compact form by itself, and says so: `memlab_round_digest` keeps the verdict, the blocking checks, one ladder line (cycles with ok / fail, rungs, post-GC heap and the stop reason), the metric rows, the top 5 rows of each battery table and every environment-level round caveat (a condition of the whole round: a caveat starting `ENV:`, or worded as holding at every rung, throughout (not throughout a numbered, single or named subset of rungs or steps, such as `rung 3`, `rungs 2-4`, `rungs two to four`, `the later rungs` or `the settle step`) or for the whole round; the rest become a count), and `memlab_leak_report` keeps headings, tables and verdict lines. `compact: false` prints the full report; an explicit `compact` does not change the next call's default, and `format: "json"` is never compacted. `compact` also reads as `summary_only` on the tools that have that (`memlab_memory_partition`, `memlab_app_heap`, …).

A round audit verdict that is not TRUSTWORTHY is followed, on the next lines, by every blocking check with its detail (or every caveat when nothing blocks): in `memlab_round_audit`, in the `memlab_analysis_battery` digest and in both formats of `memlab_round_digest`. The battery no longer lifts the audit's passing rows, which could fill its line budget and cut the failing one.

When a round's gates are set out of band (run.json `gating_mechanism: "gk_allowlist"`, or a `gating_summary` with `server_side` gates and no `verified` count), the runner applies nothing in-page, so `memlab_round_audit` takes each declared gate as verified only when `gate_state.json` next to run.json records it under `verified_in_page` or `verified_via_resolved_config`. The `gating` row reads, for example, `4/5 declared gate(s) verified out of band (gate_state.json: 2 in-page, 2 via the resolved config); 1 NOT verified: …` and is a caveat while any declared gate is listed in `not_verified` or missing from the file, or when there is no file. A gate recorded as `false` blocks, and so does a missing file on an A/B round (run.json `ab` with an `off` or `on` arm), whose fix arm may otherwise have run with the fix off.

When run.json records the gating snapshot a round applied (`memory`: `rev`, `digest`, `gates_digest`, `gates`, `pulled_at`, and `stale` for a fallback snapshot), `memlab_round_audit` and `memlab_round_digest` show it as an INFO row, `gating memory`, so two rounds can be shown to have run with the same gates (equal `gates_digest`). It does not change the verdict.

`memlab_round_digest` and `memlab_leak_report` end with **Applicable tools not run this session**: up to three calls, with their arguments filled in, that apply to this round and whose tool this server has not run yet. They come from the specialist routes for the growing classes (`memlab_duplicate_subscriptions` for listeners, `memlab_pending_promises` for promises, …), `memlab_growth_atlas` when the round has no atlas, and `memlab_leak_report` when a digested round has no leak report. The line is kept in compact form and dropped in a terse session.

`memlab_activity_report({run_dir})` covers what a heap tool cannot see: a request loop or a stuck error screen with a flat heap. From the samples a round took between rungs, it reports per combo the request rate, resource errors, rejections, long-task time and error-screen time. Rows are ranked against the idle control round, and the most-requested paths are listed with their HTTP statuses. When the samples carry a `work` dict (cumulative call counts by name) and `cycles`, a Work counters table ranks each combo's counters per cycle against the idle control and flags paired counters (`x.add…` / `x.remove…`, `.set` / `.clear`, `.observe` / `.disconnect`) left apart every cycle.

When the samples also carry object counts read over the DevTools protocol without a snapshot (`promises` from `Runtime.queryObjects(Promise.prototype)`, `detached_trees` / `detached_nodes` from the experimental `DOM.getDetachedDomNodes`, and the post-GC `heap_gc_mb` those reads force), `memlab_leak_report({run_dir})` and `memlab_round_digest` fit each one over the driven cycles and call its shape: FLAT, LINEAR, STEP or RISING (noisy), then HELD or DRAINED at settle. Each such read forces a full GC, so space them out and never take one during a rung capture.

`memlab_detached_dom` prints dominator-deduped bytes: the headline, the dev-only and no-path lines, and a `Deduped Retained` column per group, each detached node counted once. The plain per-node sums (the "sum over all pinned nodes" line, the header total, and the `Total Retained` / `% of Detached` columns) count a nested subtree once per ancestor, so they print only with `include_naive_sum: true`, labelled "double-counted; do not quote"; `format: "json"` keeps the two columns under their old names.

`memlab_leak_report`, `memlab_detached_dom`, `memlab_event_listener_leaks` and `memlab_react_update_queues` take `format: "json"`, which returns the report as `{tool, source, sections: [{heading, level, tables: [{columns, rows}], verdicts, bullets, text}]}` with numeric cells parsed (`"+42,008"` is `42008`; `"1.2 MB"` stays text). Use it to chain a report into a script or another tool.

`memlab_largest_objects`, `memlab_class_histogram`, `memlab_diff_snapshots`, `memlab_query_objects`, `memlab_find_nodes_by_class`, `memlab_retainer_trace`, `memlab_shape_histogram` and `memlab_duplicated_strings` take `format: "json"` too (the server declares it on each of them), and return their typed rows instead of a parse of the table: one JSON object, `{tool, ...}`, with the same fields as their `structuredContent` (raw byte counts, node ids, `contained_in`, `pagination`). A 30-row table costs several times the tokens of its rows as JSON, and nothing has to be read back out of a column. A reply with no rows (a node with no retainer path, say) comes back as `{tool, message}`.

The main list and lookup tools (`memlab_query_objects`, `memlab_class_histogram`, `memlab_largest_objects`, `memlab_find_nodes_by_class`, `memlab_search_nodes`, `memlab_get_references`, `memlab_get_referrers`, `memlab_get_node`, `memlab_retainer_trace`, `memlab_diff_snapshots`, `memlab_shape_histogram`, `memlab_duplicated_strings`, `memlab_snapshot_summary`, `memlab_native_contexts`, `memlab_retained_by`, `memlab_dead_context_variables`) also return `structuredContent`: the same rows as JSON, with node ids scoped by a `snapshot` handle, raw byte counts, the filters that applied and a `pagination` object. A client can chain results without parsing the tables.

Retained sizes nest: an object's retained size includes everything it dominates. `memlab_largest_objects` marks a row that sits inside an earlier row's dominator subtree as `inside #k (NN%)`, where NN is its share of row k's retained size, and its `structuredContent` row carries `contained_in: {rank, id, pct}` (null for a top-level row). Count such a row once, as part of row k. `dedupe_nested: true` drops the nested rows and lists them in a footer, each with the top-level row that holds it, so the rows left are separate parts of the heap. `roll_up: "owner"` sums the largest 2,000 objects by owner family instead (`module`, `shared global`, `module closure`, `request store (async-local)`, `DOM`, `harness`, `other root`), each byte once: an object nested in another of a different family counts in its own, and its bytes leave the holder's family. Request-scoped data spread over many sockets or timers, none of it large alone, is one `request store` row.

`memlab_diff_snapshots` orders its grew and shrunk tables by instance-count change, so a few large objects that grew by megabytes (media buffers) can sit below many small ones. A class whose bytes grew at a flat count is listed after the count growers, and whenever the five largest byte growers are not the five largest count growers, a short **Top byte growth** section follows the table (a one-line list with `detail: "rows"`; `top_byte_growth` in `structuredContent`). `sort_by: "delta_bytes"` orders the tables by self-size change instead: "grew" is every class whose bytes grew, even at a flat or falling count.

### What is this heap actually made of?

| Tool | Use it when |
| --- | --- |
| `memlab_script_census` | How much of the heap is retained JS SOURCE TEXT — and whether the same bundle is retained twice. |
| `memlab_property_names` | Which property names exist at all; the cheapest way to confirm a field is present before probing for it. |
| `memlab_async_census` | Pending async work: scheduler task queues (live vs cancelled), timer closures, unsettled Promises. |
| `memlab_pending_promises` | Unsettled Promises ranked by reaction-chain length, tracked across a ladder by id or owner path — one never-settling promise gaining `.then`s per cycle — with the Blink task-attribution / soft-navigation memory each reaction keeps alive. With `run_dir`, the settle rung is a final column and each grower reads HELD or DRAINED. `group_by: "chain"` collapses linked pending promises into chains (root owner, head handler, depth per rung) and flags a chain that deepens (or whose reaction-chain length grows at a flat depth) and survives settle — the recursive retry-loop pattern. Every view prints the reaction-chain length of each root (`1 (chain 2,232)`: reactions reached through derived promises and promises a handler keeps in scope) and flags a root still pending at settle with a chain above the baseline rung (before the run.json fault window). |
| `memlab_retry_loops` | Pending retry / poll / backoff loops that a promise or timer count reads as 1: a pending promise root whose handler is named like a loop or keeps an attempt counter (with the chain of parked attempts behind it), and a pending timer whose captured callback source schedules itself or that is named like a loop (when the source cannot be read, a callback that reaches itself through its scope is `unconfirmed`: a one-shot callback another closure captures reads the same). Per loop: owner, attempt counter (numeric when captured), chain length per rung, and whether it is still pending at settle. |
| `memlab_sweep` | Every first-pass lead in ONE call after loading: a deduped detached-DOM headline, top retained with holder, dead collections, string families, flagged framework buffers, diagnostic buffers, finished state still holding buffers, React state holding dead UI, React list composition, largest class by holder, shape clusters by what cutting every instance frees, async/Node flags, class byte deltas and ladder growth with 2+ snapshots, and a ready-to-paste memlab_residual call. `detail: "rows"` prints one verdict row per finding, without the prose. |
| `memlab_app_heap` | START HERE on an unfamiliar app: splits the heap into application data vs bundle source vs V8 machinery vs other realms (extensions, frames). On one app this showed ~55% of the heap was JS bundle source, which reframed every number that followed. |
| `memlab_memory_partition` | "What is using the memory?" in one exclusive table: framework families (React, collections, telemetry records, module system, memo caches, Wasm), DOM/Blink sub-families, and the rest by the module or global on its shortest path. Works minified. |
| `memlab_path_tree` | WHERE the memory sits, as a tree: shortest-path subtrees with byte sums (they partition the heap, so shared caches show their real size), expanded wherever a branch is big. |
| `memlab_model_census` | What ONE loaded record costs, per model type in Backbone-style collections: fields, V8 property store, arrays held, retained per record, plus each `_index` dictionary. Works minified. |
| `memlab_timers` | Pending scheduler tasks grouped by the real callback and the payload it captures — a timer per record keeps the record alive for its whole delay. |
| `memlab_framework_buffers` | The recurring framework buffers in one call: log arrays, module timing records, lazy-loader registry, scheduler queue, registry tables, giant objects, plus app-specific buffers from a probe file. |
| `memlab_diagnostic_buffers` | The app's own instrumentation, which reads as 'bounded': error histories grouped by exact message+stack with what a dedupe frees, the Performance timeline by entry type (resource timing above the default 250), and telemetry queues; per rung with `paths`. Isolated-world buffers are left out. |
| `memlab_capture` | Take fresh snapshots of a live page AND its dedicated workers (a page snapshot never contains them). Skips threads blocked in Atomics.wait instead of hanging. |
| `memlab_live_eval` | Evaluate one expression in the live page and return its JSON value, with a deadline; side-effect-free expressions only unless allowed. Checks a snapshot hypothesis against the running app. |
| `memlab_native_contexts` | Split ONE snapshot by realm (page, iframes, extension worlds, detached windows, Node `vm` contexts): bytes each NativeContext owns alone, shared bytes, unattributed bytes, and the largest classes in any of them. |
| `memlab_node_server` | Node.js server heaps: `require.cache` entries ranked by what their exports retain, IncomingMessage / ServerResponse / Socket / Timeout counts with lifecycle flags, and the sockets and timers carrying AsyncLocalStorage request stores, with their routes; who strongly holds each extra `vm` realm (Map and key), and chunks loaded but never evaluated. |
| `memlab_realm_summary` | Page + worker snapshots side by side: app / bundle / code per realm, with shared Wasm modules and SharedArrayBuffers counted once. |
| `memlab_co_holders` | Clusters of Maps/Sets/Arrays holding the same objects, with bytes freed by cutting one holder vs all of them. |
| `memlab_realm_duplication` | Modules loaded in more than one realm (page + workers), with state bytes per realm and the duplicated total. |
| `memlab_quick_diagnosis` | One call for summary + biggest objects + class histogram + duplicated strings + string families (≥1 MB). `detail: "rows"` prints one verdict row per finding, without the prose. |
| `memlab_snapshot_summary` | Node/edge counts, totals and the standard statistics split (V8 heap: code, strings, JS arrays, system; native: typed arrays), including native memory with no node (`extra_native_bytes`). |
| `memlab_class_histogram` | Counts and sizes per class; `name_pattern` answers "is class X present?" in one row. |
| `memlab_largest_objects` | The single biggest retainers, ranked. A row inside another row's subtree reads `inside #k (NN%)`: count it once. |
| `memlab_shape_histogram` | Groups plain objects by their property set — finds record types the class name hides behind `Object`. |
| `memlab_identify` | Name a minified structure from its property shape — listener record, LRU node, React update record, undo entry. |
| `memlab_object_cost_breakdown` | Where one class’s bytes actually go (self vs properties vs elements). |
| `memlab_what_if` | If this set were freed, how many bytes actually come back — dominator-deduped, no double counting. Select by ids, class, typename, shape, or `scope_of` (every context of one function scope, a whole scope chain). When the cut frees little, names the co-holders and sizes the joint cut. `edge` cuts ONE reference instead: what it frees, and whether it is the sole door or co-held. |
| `memlab_residual` | Cut every explained finding at once and census what is still reachable: bytes each cut frees alone and together (with overlap), top remaining dominators, holder `Class.edge` groups, heap-number holders, arrays over 100 KB. Finds the long tail after the big items. |
| `memlab_trace_all` | Retainer-trace an ENTIRE population and cluster the paths server-side — finds the minority path a 10-instance sample cannot. Clusters past `limit` are listed one line each, as path shapes. The retainer survey: `sample_target: 200, sample_order: "newest"` clusters the paths of the 200 newest instances (`n` is read as `sample_target`). |
| `memlab_retainer_diff` | Did the population grow along the same retention path, or did a NEW owner appear? The question a count diff cannot answer. |
| `memlab_identity_diff` | Same objects, or just the same count? Matches a population across two captures by CONTENT — churn and retention need different fixes. |
| `memlab_next_measurement` | What the loaded snapshots cannot support, and which capture would fix it. Run it before writing a conclusion. |
| `memlab_coverage_check` | Before the final report: the leads tools surfaced this session that the draft never names, largest first, and not_problems whose "bounded"/"expected" reason the lead contradicts. A not_problem citing a leak-gate FAIL (`not_problem: FAIL <class>: <reason>`) closes its lead, and so does `ignored: <reason>` under an Ignored heading, except `ignored: unverified …` (a leak claim with no retainer path or no byte figure): that lead stays open and is listed as unverified, even when another item also mentions it. A lead named only in such a line's reason ("maybe held via X") is not that line's. |
| `memlab_app_config` | Read the feature flags the app was actually running with, out of the capture — "was the fix even enabled here?" without circular inference. |
| `memlab_gate_fingerprint` | Which experiment ARM a capture is in, when the gate is server-side-scoped and `memlab_app_config` has no flag to read — reads the arm from a population the other arm does not build. |
| `memlab_metric` | Record a measurement under a name and keep it ACROSS sessions — the only way a number measured today survives to be compared next week. |
| `memlab_unit_cost` | Retained bytes per instance, AVERAGE and MARGINAL — the number a cap, an LRU size or an eviction policy is sized against. |
| `memlab_snapshot_budget_planner` | Which rungs of a ladder fit in memory at once, and which to probe transiently — answers "can I afford the MARGINAL unit cost?" before an analysis discovers the ceiling by hitting it. |
| `memlab_island_doors` | List EVERY production-reachable reference into a detached island, not just the shortest one — a fix that closes one of several holders reclaims nothing. `top_islands: N` finds the N largest detached islands itself, with the doors into each and no detached-DOM census, so it answers on heaps where `memlab_detached_dom` runs out of time. |
| `memlab_build_provenance` | Assert the snapshot came from a build that actually contains the change, before reading any before/after number — "the fix does not work" and "the fix was never built" otherwise look identical. |
| `memlab_console_retention` | Report what an attached DevTools console is keeping alive, and whether a given object depends on it — console-held roots are real GC roots in the capture that do not exist in production. |
| `memlab_count_population` | Count one population by class, by shape AND by closure-captured variable, and flag when the methods disagree — a method that cannot reach a population returns the same 0 as a population that is absent. |
| `memlab_drill_to_heavy_leaf` | Follow a big retained size DOWN to the object actually holding it in ONE call, instead of walking dominator_subtree hop by hop — stops at the leaf or the branch point where the weight splits. |
| `memlab_overlap_matrix` | Do these classes retain the SAME bytes? Use it before adding two per-class retained sizes together — classes on one retention chain share bytes and the sum double-counts them. |

### Is anything growing — and is it a leak?

| Tool | Use it when |
| --- | --- |
| `memlab_verdict_table` | START HERE on a ladder: one verdict row per candidate population (the top growing classes, collections, detached DOM element types, pending-promise chains, listener groups and React update queues, plus the smaller rows whose Shape could pass the gate; the rows cut are counted), with counts per rung and at settle, the Shape, the last-interval Δ, the settle residual, the owner on the production path once every dev edge is cut (or dev-only), the artifact class, the known family and its verdict, and the leak gate (`Validate`: PASS, or FAIL with the class to report the row as and its first reason; aggregate engine classes fail). The same rows as JSON in `structuredContent.rows`. |
| `memlab_ladder_probe` | ONE numeric probe across an ordered ladder, with the per-cycle rate and a linear fit — the cheapest way to test a metric, since each rung loads once for all probes. A metric given as `{code, expect}` (flat, bounded, grows, absent, present) is a hypothesis: a PASS / FAIL / INCONCLUSIVE table opens the report. |
| `memlab_bound_evidence` | Is the app bounding this collection? A pending per-entry expiry / cleanup timer (its callback holds one of the entries; with its delay), a `max` / `limit` / `capacity` field of its owner at or above its size (a scope constant only when its name names the collection; a characters / bytes cap of what it keeps, in its unit, not a per-item limit), or an LRU shape: `bounded-by-time`, `bounded-by-cap`, `no-bound-found`, or `numbers not captured` when the capture has no numeric values. |
| `memlab_rate_model` | Unbounded leak, or a working set whose size is just rate x window? Fits a line AND a saturating curve to one series and reports which the data supports, plus the implied plateau. |
| `memlab_build_pair_compare` | A dev-build round and a production-build round of the same combo, lined up per population by property set and unmangled class: dev-only, production-real, production-saturating or production-only, and how much of the dev heap growth a production build keeps. |
| `memlab_code_diff` | Did a build change make functions BIGGER, or did V8 just compile more of them in this capture? Per-function bytecode A/B joined by name + script: same-function growth (components vs others), compile-state flips, and unmatched functions, with the net code delta split between them. |
| `memlab_compare_rounds` | Compare N rounds of a sweep: rates that land on a WHOLE NUMBER per cycle or per landed step, with the step they match (a mechanism, not a trend), and populations that grew while app_delta was negative (invisible to the aggregate ladder). Takes round names from the shared round index too. |
| `memlab_field_release_impact` | If a fix nulls this property, how many bytes come back — and is it the only reference? The question every memory fix asks, in the form fixes actually take. |
| `memlab_analysis_battery` | Run a whole round's analysis in one call, write per-tool detail to disk, return only a digest — the way to read a multi-round sweep without spending a context window on it. With `async: true` it runs in a child server process, so the server stays responsive. |
| `memlab_retention_windows` | What windows could BOUND this population — timeouts, TTLs, cleanup intervals? Run it before calling any growth unbounded: a ladder shorter than the app's window cannot tell a leak from a working set. |
| `memlab_prune_run` | Reclaim the disk a round occupies by gzipping its rungs (still analysable) or deleting them. A sweep is tens of GB. |
| `memlab_battery_status` | Wait on a `memlab_analysis_battery({async: true})` run (`wait_ms`, up to 90 s) and collect its report when it finishes. While it runs, the reply quotes the digest of the steps already done; `battery.partial.json` holds the same, and `battery.done.json` is written last. |
| `memlab_start_job` | Run ANY tool in the background and get a job id at once — for ladder tools that would outlive the client tool timeout. |
| `memlab_positive_controls` | Measure the round's declared positive controls — known accumulators — so a flat result can be trusted as clean rather than blind. Finds a control by value shape on a minified build, and says UNRESOLVED when it cannot. |
| `memlab_synthetic_controls` | Did a sizing round SEE its synthetic leak (`--synthetic-leak-kb`) at the injected rate and leave its synthetic plateau (`--synthetic-plateau-cap`) flat? App-independent positive and negative controls, plus the smallest total-heap growth per cycle the ladder can tell from noise. |
| `memlab_judges` | Judge a round against its stated invariants at rest — PASS / LEAK / BACKLOG / UNSETTLED / UNVERIFIED per plain-words claim, every probe on every rung and the settle rung in one pass. |
| `memlab_switch_matrix` | Can each judge go red? Judge rounds (or the two phases of a `--ab` round) with named fixes switched off: a judge that stays green with its fix off is BLIND. |
| `memlab_calibrate_judges` | Prove judges against rounds KNOWN to carry the leaks they guard; records who has been seen red, so `memlab_judges` can mark every unproven PASS. |
| `memlab_cache_inventory` | Module-scope Maps/Sets/Arrays ranked by what their entries hold, with the owning module and any clear/reset API it already has — memory-pressure candidates in one call. |
| `memlab_module_source` | The served source of one module (`__d` span) read from the snapshot: is the fix served (`gate`), is it a dev-compile artifact (`compare_to` a prod capture), what does it do (`grep`). |
| `memlab_source_for_node` | Which module's code a node belongs to (closure scope chain → Haste module, exact), for going from "which object" to "which file" without code search. `context_lines` also prints the function's definition from the served source, and a context's variables and closures. |
| `memlab_source_for_finding` | A finding's likely source files: the module names on its retainer path resolved to files (with `MEMLAB_SOURCE_LOOKUP_CMD`), and in each the lines that assign the path's field names. |
| `memlab_stale_refs` | React refs whose `.current` is detached DOM, by owner and variable, against the owner's fiber count — bounded (≤1 per instance) or accumulating. |
| `memlab_dev_subtracted_delta` | Per-class growth between two snapshots with everything reachable only through a dev root or dev edge removed — the dev build's honest "what did the app grow". |
| `memlab_job_status` | Collect a background job: the full result when it is done; while it runs, one `{state, pct, eta_s, elapsed_s, phase}` line (`detail: "notes"` adds its per-rung notes). `wait_s` (up to 90 s; or `wait_ms`) long-polls and returns as soon as the job finishes. |
| `memlab_shape_census_diff` | Per-SHAPE growth across the ladder. Reach for this the moment a class-level tool blames `Object`: it turns "`Object` +377,959" into "`{event,timestamp}` ~0 → 53,029" in one call. |
| `memlab_census_diff` | Detached-DOM and listener census at TWO rungs, diffed per class and per callback in one call. |
| `memlab_leak_report` | The ladder verdict: per-class growth across an ordered set of snapshots; SATURATING (warm-up) and STEP+LINEAR (post-step rate) rows are told apart from linear growth, and rows that grow by one shared unit are grouped. With `run_dir`, a round that sampled between rungs gets a "Between rungs" section that flags a heap rising with no requests, a request storm, or a runaway stop, and fits any sample counters (live promises, detached DOM nodes, post-GC heap read without a snapshot) as FLAT / LINEAR / STEP, HELD or DRAINED at settle. `families` (or run.json `families_file`, else the `MEMLAB_FAMILIES_DIR` file whose app matches the rungs) labels the growth an earlier round already explained, counts what is NEW and adds a `Known family` column to matching rows. `Object` growth is split by property shape, each shape with the module holding its newest instances. A `system / ExternalStringData` row that is mostly script source reads 📦 CODE LOADED (or bundle DUPLICATION) and is not a leak candidate. "Specialist next calls" names the tool built for each growing family (DOM listeners, detached DOM, promises, timers, React update queues, collections, animations and observers, bound functions) with its arguments filled in. |
| `memlab_growth_atlas` | Every growing cluster in ONE markdown file (`analysis/growth_atlas.md`): growing classes grouped by the normalized retainer path their last-rung instances share, each cluster with bytes per cycle, classes, module, finding-index verdict and a ready retainer_trace call. Runs as a background job; for a long investigation, work down this file instead of tracing one candidate at a time. |
| `memlab_growth_cohort` | Who holds the NEWEST instances — the tail of the id range IS the growth. Reports it next to the whole population, so a static collection masking an accumulating one is visible in one call. `group_by: "referrer+shape"` splits an `Object` cohort into (holder, record type) rows, and `group_by: "source_module"` into the modules whose code made the nodes, with counts on a `baseline_path` rung. `class_name: ""` with `node_type: "closure"` selects anonymous closures. |
| `memlab_sequence_analysis` | Per-class trend across a ladder, with artifact families flagged. |
| `memlab_collection_trend` | Entry counts of NAMED collections across a ladder, with growth per interaction cycle. |
| `memlab_growth_check` | Before writing "grows" about one holder: the same object on every rung, and whether it grows, is frozen, turns over or shrinks. |
| `memlab_population_diff` | Whether two snapshots hold the same POPULATION or just the same count — equal totals are not identity. |
| `memlab_react_update_queues` | The React eager-bailout family in one call: queue BREADTH vs chain LENGTH vs owning component. The breadth/length split is what separates a leak from "more hooks mounted". Maps each hook to its `useState` line and setter call sites in the served source, lists every eager-bailout site as `setter(value) @ Component`, and names minified components by module. Over a ladder, names the setter of each growing component and flags the linearly growing no-op `setState` sites to guard. |
| `memlab_settle_check` | Backlog or leak? Compares a busy rung against one captured after idle + GC — growth that comes back was work in flight. With `run_dir`, also prints how long the idle ran and whether it stopped early once post-GC heap went quiet; a settle rung run.json marks as taken on a new document (the page reloaded) is reported not comparable, with no reclaim. |
| `memlab_growth_signals` | Single-snapshot signals that something is accumulating. |
| `memlab_diff_snapshots` | Per-class deltas between two snapshots, plus the shapes (constructor + property set) that grew most by count. For two captures of one tab session (same V8 isolate, detected automatically) it also matches objects by id: per class, how many are new and still alive, how many were freed, and their bytes, so churn no longer reads as zero. `class_name` + `detail` ("added" or "deleted") lists those objects, paged. `detail: "rows"` prints one verdict row per finding, without the prose. Rows are ordered by count growth; `sort_by: "delta_bytes"` orders them by bytes, and a "Top byte growth" section names the byte leaders whenever they are not the count leaders. |
| `memlab_hypothesis` | Test MANY predicates against every rung in ONE pass each, with an `expect` per predicate for a PASS/FAIL column. Use it instead of hand-writing a `memlab_eval` per theory — a second forEach over a multi-million-node graph aborts on the cumulative node budget. `watch: true` keeps them for the sweep, and each later battery reports which ones flipped. `class_name` generates the standard explanations for one growing class (subscriber set, cache without eviction, update queue, detached DOM, closure over a component, timer or listener), each with an example node id. For whole eval programs as hypotheses, `memlab_ladder_probe` metrics `{code, expect}`. |
| `memlab_hypothesis_sweep` | A fixed library of named probes on the settle rung (pending promises, reactions and chains, stale React context reads, deleted Map/Set slots, listeners per event registry, detached elements), each compared with the previous round of the same combo; probes that rose are flagged, unless the build kind, browser or served code changed between the two. Values are kept per app and combo, so the previous round is found across sweeps. |
| `memlab_verify_fix` | Did the fix work? Compares per-cycle growth RATES between a before ladder and an after ladder — from two sets of snapshot FILES, so no runtime gate is needed and an ungated or build-only fix is verified the same way. Each rate is a slope over every rung with a 95% interval, and the verdict is FIX CONFIRMED, FIX FALLS SHORT or INCONCLUSIVE (with the reason and the reduction the run could confirm). `before_repeat_paths` adds a second ladder of the unfixed build, whose spread widens the interval; with `setup_name` that spread is recorded once and reused by later checks on the same setup. A setup check reads each round's run.json and withholds the verdict when the code, isolate, build kind or browser changed. `second_pair` reads the verdict off two pairs and reports whether their order cancels drift. |
| `memlab_fix_knowledge_check` | Before writing a fix: true/false questions on the beliefs that most often send a leak fix the wrong way (WeakMap hops, React alternate fibers, shared closure contexts, caches filling up, dev-only chains), graded with the reason and what to measure. `action: "pattern"` gives the known fix and its test for a leak family (no-op `setState`, listener per mount, memo-cache strand). |
| `memlab_ladder` | Name a ladder once and reference it as `ladder:<name>` from every trend tool. |

### Who owns the growth / why is X retained?

| Tool | Use it when |
| --- | --- |
| `memlab_cohort_owners` | Per growing class, who owns its NEWEST instances (the cohort a ladder added): each mapped to its owner and tallied by the owner's shortest-path label (`module:<Name>.<export>`, `global:<name>`), with the owners' retained size and whether the owner is the measurement harness or a dev-only module. The leak report's "Top retainer" column is its top row over 200 instances. Also the TOP HOLDERS OF CLASS X by bytes — who holds these buffers / objects — in one call: `select: "largest"` (or `"all"`), `order: "bytes"`, each row with the `Class.edge` the instances hang off, their retained bytes and share; works for native backing stores (`system / JSArrayBufferData`). |
| `memlab_react_owners` | Name the React COMPONENT behind a population of plain `Object`s. Fibers and hooks are all `Object` in a production bundle, so every class-name heuristic — including `helpers.owner` — walks past them. With no population argument it attributes the React update records (`update_records: true`). `node_id`: one node's owner, `Component › hook #k (useState #n)`, or a DOM node's host fiber and rendering component. |
| `memlab_react_stale_refs` | Live React state pointing at dead UI: effect cleanups on MOUNTED fibers that captured now-detached DOM (grouped by component and variable, with hook scope and module), and Map/Set/object registries holding scope instances, DOM nodes or fibers of UNMOUNTED components, with bytes freed by deleting them. |
| `memlab_stale_context_snapshots` | React context consumers still holding an OLD context value: `dependencies.firstContext*.memoizedValue` differs from what the nearest provider supplies now (or the context default), so the old value and what it closes over stay alive through that record. Grouped by context and consumer component, with the bytes only the stale snapshot retains and whether the consumer is mounted. |
| `memlab_population_vs_owners` | STRUCTURAL or ACCUMULATING? One record per live owner is a baseline; many records per owner is a leak. |
| `memlab_chain_walk` | Walk a repeated linked structure (`.next` update queues, `.prev` closure chains, LRU lists) and report how deep it goes — use this instead of a hand-written loop, which cannot tell a cycle from a hop cap. |
| `memlab_module_attribution` | Attribute bytes to the MODULE that owns them, by walking dominators up to the nearest module-registry export. |
| `memlab_census` | Count several named populations (detached DOM, listener records, LRU cache nodes, React fibers, timers, …) across every rung in ONE pass each, with per-cycle rates and a settle verdict. |
| `memlab_ab_compare` | Judge an A/B round in one call: the same probes on the OFF and ON arms, per-cycle rates, ON/OFF ratio and a FIX EFFECTIVE / NO EFFECT / CANNOT JUDGE verdict per metric, plus each arm's heap total with dev-only memory removed. Each arm's first interval is left out of the fit when the round shows the page load still settling (a post-GC step, a new isolate), and the header says what was left out. `control_run_dir` + `fix_run_dir` compare two single-arm rounds, after checking build, browser, combos, target cycles, mid-ladder restarts and the `gate` read back in each, with the control round's top growing classes and a test-plan table. |
| `memlab_object_urls` | Unrevoked `blob:` object URLs per rung — their Blobs are pinned OFF the V8 heap, so this leak never shows in heap size. |
| `memlab_cache_sole_retainer` | Module-level caches counted by the objects that ONLY caches keep alive (reachability with every cache refused): objects the app let go; per-cycle growth across a ladder. |
| `memlab_bound_functions` | Bound functions (`native_bind`) grouped by target function and module, receiver or first bound argument (a React setter names its component), and holder; per-cycle growth across a ladder. |
| `memlab_rate_table` | Rank several rounds by the per-cycle rate of ONE population, labelled by the surface each round drove — the "which surface do I fix first" table. Carries settle-drain and isolate-age columns, because a rate is not comparable without them. |
| `memlab_external_strings` | Attribute `system / ExternalStringData` — usually the largest class in a browser heap, and the one a retainer trace cannot explain. Names the source chunks by reading their content. |
| `memlab_explain_delta` | WHERE a heap grew, attributed to the object that owns the new bytes rather than to what they are. Production-only by default; flags a backing store that grew by a one-time capacity step. |
| `memlab_dominator_chain` | From one node up to the accountable application object. |
| `memlab_dominator_attribution` | Given several candidate retainers, how much each one actually dominates — a zero refutes a hypothesis. |
| `memlab_allocation_sites` | WHO allocated these objects: live objects grouped by the JavaScript stack that allocated them (needs a capture recorded with allocation tracking, e.g. a `.heaptimeline`). |
| `memlab_retained_by` | Bytes retained ONLY through closure contexts, detached DOM, the DevTools console or event handlers: what removing every such retainer would free, with the largest classes. Filter any query or histogram the same way with `retained_by`. |
| `memlab_dead_context_variables` | Captured variables no live code can read, heap-wide: a value kept alive only because it shares a closure Context with a sibling closure that is still alive. Ranked by what clearing them frees (a value counts only when that slot is the one thing holding it; one held only by several dead slots is listed with how many), grouped by scope; a dead slot whose value something else also holds (the shared `Window`) is left out unless `include_shared`. Needs a V8 15.6+ (Chrome 156+) capture. |
| `memlab_probes` | Save an app's probes once (code, `cap`, `expect` flat/bounded) in a named set; `ladder_probe`, `ab_compare` and the battery run a set whose `match` is in the round's URL filter, with OK / VIOLATED per probe. |
| `memlab_element_census` | Retained React elements and fibers by component: fibers mounted / alternate / detached, elements by holder (mounted tree, closure, update queue, dev debug field…); per-rung growth with `run_dir`. |
| `memlab_fiber_census` | What the mounted React tree is made of per list item: rendered vs collapsed/virtualized items by subtree size, and each heavy child type per rendered item ("44 per item × 32 items"), with removal bytes; per-snapshot deltas with `paths`. |
| `memlab_error_callsites` | Where retained Error objects were created, from the stack frames V8 captured (survives a truncated `.stack`); groups by top frames, names the JSX site of React `_debugStack` Errors. |
| `memlab_rendered_text_audit` | UI text bugs read from React fibers, no pixels needed: `[object Object]`, `undefined`, `Invalid Date`, an empty parameter (`You added & `), unreplaced `{name}` / `%s`; by component, per rung and per A/B arm. |
| `memlab_native_pin_cost` | Native (browser) memory JS alone keeps alive, by pinner: a promise by its first `.then`, a closure by its function; per rung and per cycle with `run_dir`, per arm on an A/B round. What `app_delta` cannot see. |
| `memlab_retained_errors` | Retained Errors and error text by message template, with first app frame and whether only the DevTools console holds them; with `run_dir` the change per cycle and templates new since the first rung. |
| `memlab_model_duplicates` | Records of one class that share an identity value (`identity_path`, e.g. `__x_id._serialized`): copies of a one-per-id model, where the extras are held and what they retain; one id across model types is listed apart, not as a copy; per-rung counts and change with `run_dir`. |
| `memlab_scope_chains` | Chains of contexts of one function, each call pinning the previous call's scope through a captured closure: invisible to class counts. Flags the React Compiler dev hook-guard artifact (links only through `t0`..`tN`); per-rung lengths with `run_dir`. A scope with no module is labelled by its linking closure's script file and position. |
| `memlab_retainer_trace` | The shortest retainer path for one node; `mode: "tree"` shows every owner as a bounded tree (`max_depth`, `max_nodes`, `max_siblings`) ending at a root or the page global. A repeating multi-hop chain prints once with its count. On a minified build the path starts at the module holding the object; `raw: true` shows the registry hops above it. With no module on the path, it names the script file and position of the nearest closure. `compact: true`: only the app-meaningful hops on one line, plus one "Fix: cut <holder>.<edge>" sentence. |
| `memlab_retainer_summary` | Retainer paths across many instances, clustered by shape. On a minified build each pattern starts at the holding module; `raw: true` keeps the registry hops. |
| `memlab_referrer_summary` | Who points at this, grouped by edge. |
| `memlab_pinch_points` | Single objects whose release would free the most. |
| `memlab_dominator_subtree` | What one object holds, expanded downward. |
| `memlab_retainer_layers` | The retention structure around a node, layer by layer. |
| `memlab_trace_dominators` | Dominator path for a set of nodes at once. |

### Is it real, or a measurement artifact?

| Tool | Use it when |
| --- | --- |
| `memlab_artifact_budget` | ONE number for how much of the heap is not the application — and, with a baseline, how much of the GROWTH was the app. `app_delta` is the number that should lead a report; `windows` also gives it without the app's bounded retention windows. |
| `memlab_replicate` | Does the effect REPRODUCE across independently-driven runs? Refuses to call it real until it does — the guard against filing a one-off. |
| `memlab_blink_native_census` | Native (Blink) classes growing across a ladder, split into JS-held (app-releasable) vs browser-internal, with fixed-capacity browser buffers annotated and uncapped holders (ordered scopes, performance entries, listener and style data) rated per cycle by name. The battery runs it in every profile. |
| `memlab_dev_artifacts` | Memory retained ONLY by dev/automation roots — DevTools, extensions, React Fast Refresh, the a11y cache. Run before calling anything a production leak; `node_ids` splits named objects into tooling-only and app-held bytes, with a path that avoids the tooling. |
| `memlab_explain_delta` | Sums the OTHER artifact family — V8 engine code (JIT warmup, code flushing) — in its own line; dev_artifacts does not count it. Read both. |
| `memlab_check_health` | Prioritized triage that separates likely-real from likely-noise. |
| `memlab_report_lint` | Verify a claim before it goes in a report: pass the draft as `text` with `file_path` (or `before` / `after`), and each numeric claim (the heap grew or shrank, a class's bytes or count, the detached total) comes back confirmed, refuted with the measured number, or unverifiable. |

### Detached DOM and event listeners

| Tool | Use it when |
| --- | --- |
| `memlab_dom_audit` | Budget the ATTACHED DOM and rank surfaces worth virtualizing. An OPTIMIZATION tool — these elements are correctly retained, there are simply too many. |
| `memlab_detached_dom` | Detached nodes, with a pinned-vs-GC-eligible split and dominator-deduped bytes (the double-counted per-node sums only with `include_naive_sum: true`); `group_by:"dominator"` groups by what a fix would actually free (and lists every reference into a top group of 1,000+ nodes), and `baseline` adds each group's count at an earlier rung and sorts by the change. On a minified build the top owner's path starts at the holding module; `raw_paths: true` keeps the registry hops. A census that runs out of budget returns what it found so far, labelled PARTIAL (a lower bound) with the fraction of the heap scanned; `timeout_ms` covers the whole call, ladder rungs and `baseline` included. Over a ladder (`run_dir`), DOM elements and Blink internals are counted on separate lines, and the settle rung is a final column with a HELD / DRAINED verdict per row; a drained row never reads as a STEP or LINEAR leak. |
| `memlab_observer_census` | Web Animations and Mutation / Resize / Intersection observers, each with its targets split attached / DETACHED, its callback and its holder (a JS owner, or the browser alone); per rung with `run_dir`. Finds the animation or observer that keeps a detached element alive, which `document.getAnimations()` does not list. |
| `memlab_event_listener_leaks` | Listeners that outlived their target. |
| `memlab_event_registry` | What is registered on what; `group_by` emitter × context class × callback says whose listener records they are, per rung with `run_dir`; a growing row whose callback is a library wrapper (the Arbiter `→ r`) also names the subscriber behind it. |
| `memlab_duplicate_subscriptions` | The same callback code subscribed more than once for the same subscriber, on an emitter event, a listener Set or a DOM target — fresh closures included — and which groups grew across rungs. |

### Collections and caches

| Tool | Use it when |
| --- | --- |
| `memlab_collection_diff` | WHICH collections grew across a ladder, without being told their names — censuses every Map/Set/Array and keys each by a stable `<Owner>.<property>` signature. Flags rows keyed by per-request values (URLs with a query, ids, timestamps, counters) and append logs of timestamped records. `detail: "rows"` prints one verdict row per finding, without the prose. |
| `memlab_weakref_census` | Every WeakRef, split LIVE vs EMPTY, grouped by the shape of the holder. |
| `memlab_cache_analysis` | Unbounded or oversized caches in one snapshot. |
| `memlab_collection_census` | Every collection with at least N entries at any depth, with an element split (null, holes, no-op wrappers, detached DOM, cancelled Scheduler tasks, top shapes) that flags rows at least 25% dead. |
| `memlab_persistent_structures` | How many VERSIONS of a structurally-shared structure are retained (Immutable.js, Immer, RxJS) — detected by SHAPE, so it survives the minified class names a histogram cannot explain. |
| `memlab_sparse_elements` | Integer-keyed objects and arrays whose elements backing store is mostly holes — waste charged to no class, so a histogram cannot see it. |
| `memlab_id_space_audit` | Separate integer-keyed structures indexed by the SAME sparse id space — several small sparse findings that are really one re-keying fix. |
| `memlab_stale_collections` | Collections holding entries nothing else references. |
| `memlab_collection_trend` | The same collections tracked ACROSS a ladder. |
| `memlab_map_entries` | Enumerate a Map/Set correctly: live entries vs deleted slots, small-integer keys and values, WeakRef slots, browser slot typing. |
| `memlab_weakmap_entries` | Enumerate a WeakMap. |
| `memlab_array_group_by` | Group an array’s elements by a property to see what is piling up. |
| `memlab_property_distribution` | Cardinality and top values of one property across instances. |
| `memlab_field_fill` | Every field of a record collection at once: % null, constant, empty, per-record copies vs shared, plus timestamp span / rate / age. Tells empty stubs and copied arrays from real content. |
| `memlab_finished_state` | Objects whose own status says FINISHED (traceStatus SUCCESS, completed:true, aborted, UPLOAD_PENDING, empty observers) but that still own big buffers, by holder; with 2+ snapshots, whether the buffer still grows. `state: "pending"`: the inverse — started, never ended (a start clock and no end, an in-progress status), still owning a buffer: traces left open at rest. |

### Strings and duplication

| Tool | Use it when |
| --- | --- |
| `memlab_string_prefix_census` | Strings by PREFIX (`blob:`, `data:image/`, a key scheme) on every rung, from the sidecar index — seconds, not a full-graph walk per rung. |
| `memlab_intern_opportunities` | What an intern pool would actually reclaim, grouped by property x parent shape. Start here for an interning decision. |
| `memlab_duplicated_strings` | The raw per-value duplication table, plus the largest values regrouped by the object shape holding them: several duplicated fields of one shape are one object copied many times. |
| `memlab_string_patterns` | Group strings by prefix to find families (URLs, ids, payloads); `normalize:true` masks digits and names the top holders. |
| `memlab_sliced_strings` | Substrings pinning huge parents. |
| `memlab_duplicate_objects` | The same question for objects rather than strings. |
| `memlab_search_strings` | Find a string value in the heap. |
| `memlab_get_string` | Read one string node’s value. |

### Inspect or find specific objects

| Tool | Use it when |
| --- | --- |
| `memlab_query_objects` | Any combination of filters in one call: class regex, node type, property name, detached, self / retained size ranges like "1MB-". Sorted, paged and cached per snapshot. |
| `memlab_find_nodes_by_class` | By exact class name, or by `name_pattern` regex/substring. A name the snapshot lacks resolves to its only near miss (`JSArrayBufferData` → `system / JSArrayBufferData`, or a case difference), and the reply says so. |
| `memlab_search_nodes` | By name/type/size predicates. |
| `memlab_find_by_property` | By a property name/value. |
| `memlab_find_by_shape` | By property set. |
| `memlab_module_present` | Is this class in the heap AT ALL? Pre-flight before instrumenting a module. |
| `memlab_match_object` | By a structural pattern. |
| `memlab_get_node` | One node’s details, with detachedness (attached / detached / unknown) and distance from the root. |
| `memlab_object_shape` | One object’s properties and their sizes. |
| `memlab_get_references` | Outgoing edges. |
| `memlab_get_referrers` | Incoming edges. |
| `memlab_get_property` | One property of one object. |
| `memlab_get_value` | A scalar value, where the format allows it. |
| `memlab_closure_inspection` | What a closure captured, and what that costs. |
| `memlab_global_variables` | What is hanging off the global object. |
| `memlab_aggregate` | Sum/count over a node set. |
| `memlab_for_each` | Run one tool over many nodes. |

### None of the above — ask the heap directly

| Tool | Use it when |
| --- | --- |
| `memlab_eval` | Arbitrary JS over the snapshot, with indexed helpers (`byClass`, `iterByType`, `classCounts`, `entries`, `dominates`, `pathBetween`). `result = helpers.help()` lists every helper with its signature (`helpers.help("name")` for one in full), `helpers.global("name")` reads a page global, `helpers.isArtifact(id)` names the dev/harness/artifact family a node belongs to (null = app), and `mode:"describe_env"` gives the calling convention. `save_as` on a node-id result makes a named population other tools take as `population: "<name>"`. This is the escape hatch when no fixed-shape tool matches the question. |
| `memlab_eval_across` | The same eval program run against several snapshots at once — resident ones, or files and round rungs it loads one at a time — comparative questions without the switch-and-diff. `format: "table"` prints scalar results as one key × rung table with a Δ column; `compare: "growth"` ranks every key of a `{key: number}` result by its growth across the rungs (Δ, Δ/cycle, last-interval Δ, rate per interval and a Shape: only `linear` that survives settle is a leak candidate), e.g. per object with `helpers.stableKey`. `format: "json"` returns one `{rung: result}` object for results of any shape; `helpers.rung` / `helpers.isSettle` tell the code which rung it is on (`run_dir` + `include_settle` adds the settle rung). `save_as` keeps each rung's node-id result as one named population for `memlab_validate_finding({population})` and the single-snapshot tools. |
| `memlab_auto_investigate` | When you do not yet have a question: runs the standard deep-dive and reports what it found. |
| `memlab_tools` | This index. Filter it with `question` or look a tool up with `tool`. |

### Sharing a capture outside its trust boundary

| Tool | Use it when |
| --- | --- |
| `memlab_anonymize_snapshot` | Rewrite a capture so it can be attached to a task or handed to a model, keeping it analyzable — and reporting the identifier-shaped text it could NOT classify. Also audits a capture someone else anonymized: one such file still carried 26,303 account handles as property names. |

### Session, batching and write-ups

| Tool | Use it when |
| --- | --- |
| `memlab_round_digest` | The verdict table for a finished round and nothing else — the audit verdict (with every blocking check and its detail right under it), the ladder shape, and the per-metric rate/fit/verdict rows, without the ~30 KB of prose. `format: "doc_markdown"` gives a short write-up section instead, with `compare_to` for the previous round; its Next line names the specialist calls for the leak candidates. `format: "json"` returns one JSON object for a program: the audit verdict with its blocking checks and caveats, the ladder, the sample counters, and the sidecar of every tool of the latest battery (`<tool>.json`: verdict, headline, main-table rows; an earlier battery's sidecars in another directory are left out). `round: "r425"` reads a round from the shared round index, so it works from another host. A repeat call for the same round in a session is compact (`compact: false` for the full digest). |
| `memlab_sweep_digest` | One row per round across a whole sweep, plus the leak-candidate classes no earlier round reported — where the sweep found something new. A `positive_control.json` from the sweep runner heads it with PASS, SWEEP VOID when the control did not reproduce, or MISCONFIGURED when it fired only in another round. Rounds that record `stimuli` (area and input per combo) add the (area × stimulus) pairs the combos could drive and no round did. |
| `memlab_activity_report` | Work without retention: per combo, request rate, resource errors, rejections, long-task time and error-screen time from the samples taken between rungs, ranked against the idle control round, with the most-requested paths and their HTTP statuses. Finds request loops and stuck error screens that leave the heap flat. A per-sample `work` counter dict is ranked per cycle against the idle control, with add/remove-style pairs left apart flagged. |
| `memlab_round_audit` | Read a round’s run.json BEFORE analysing it, so a broken bring-up is caught before its numbers travel into a write-up. Flags rungs taken while the app’s error fallback was on screen. A deliberate reload at a fault window’s start (run.json `faults.cold_start`) is read as two segments, not a broken ladder. When run.json has a `network_trace`, caveats a round where at least half of the media requests failed (environment). Also names recorded fixes whose `fixed_behind` prop the build does not serve (absent from the registry, or read by no served code). |
| `memlab_load_snapshot` | Load a local path, a manifold:// URL, or a bare Nest filename. |
| `memlab_snapshots` | List / switch / unload resident snapshots; set session output controls. |
| `memlab_batch` | Several tools against ONE load — the load is the expensive part. |
| `memlab_snapshot_header` | Node/edge counts WITHOUT loading the snapshot. |
| `memlab_server_status` | Confirm the server is alive (returns instantly), and see what large snapshots cost it: peak RSS, recent loads with time and RSS before/after, evictions, and the slowest tools this session. |
| `memlab_finding_index` | Record findings as you go so the write-up is not reconstructed from memory. Keyed by retainer path, or by `kind` + `keys` for update queues, collections and probes; `list` filters by round, title, kind and `dev_only` (a finding only a development build has); `search` ranks findings by the words of a free-text `query` in their title, note, signature, keys and classes (a typo still matches); `cover` stores the served revision and gating hash. With `run_dir` the workstream comes from run.json; a NEW `check` lists probable duplicates to `reconfirm` instead. A fix records the diffs or commits that carry it, its A/B (a fix without `verified_by_ab` is answered with a warning) and its `fix_outcome` once shipped; `stale` lists fixes whose outcome was never settled or whose gate stopped serving, and entries with a recorded fix still stored as known. |
| `memlab_finding_note` | Send your write-up of one finding to the leak-hunt runs app: `explanation`, `root_cause`, `suggested_fix`, and a fix's `fix_diff` and `fix_rationale`, for the round in `run_dir`. Quoted values, URLs and ids are hashed on this host before the note is recorded. |
| `memlab_feedback` | Before you finish a session that used memlab: send your suggestions for improving memlab (tools, skills, harness), one submission per call, scrubbed on this host. Where the host records no sessions, nothing is sent: the text is saved on this host and the answer says where to open an issue with it. `prompt: true` returns what to cover (and, where the host reports it, what became of past feedback; `status: true` only that); `areas` tags them; `round_dir` stores them with a round. |
| `memlab_validate_finding` | Before calling anything a leak: the LEAK GATE on one population (`key`, `population: "<kind>:<key>"`, `node_ids`, or a population saved by `save_as`) of a ladder — PASS only for linear growth with a non-zero last-interval Δ, kept at settle, production-reachable after the dev cut, and no bounded / transient / dev-only family; a FAIL names what to report it as (one-time, transient, bounded, dev, flat, aggregate, artifact, unknown). Also checks a write-up declares every check (reproduced, at rest, production-like, retainer path, per-cycle rate, not a known artifact, the fix verdict for a fix) with evidence or a reason: VALID or INVALID. |
| `memlab_counterevidence` | The falsification step before a leak claim: the strongest reasons the claim on one population (`key`, `population` or `node_ids`, with its ladder) is WRONG, ranked strong / medium / weak — drains at settle, a plateau (step→flat), a last-interval Δ of 0, growth slowing, a bounded / transient / dev-only known family, dev-only after the cut, bound evidence, an aggregate or artifact class, too few rungs — or "No counterevidence found" with what was checked. |
| `memlab_report_lint` | Before finalizing any write-up: with snapshots (`file_path`, or `before` / `after`) it checks the numeric claims (heap grew or shrank and by how much, a class's bytes or count, the deduped detached total) and returns each confirmed, refuted with the measured number, or unverifiable; with a ladder it reads the leak claims (a population in backticks with "production leak", "unbounded", "dev-only", "bounded", "transient" or "not a leak"), recomputes each with the leak gate, and flags every contradiction — "claims unbounded, but the last-interval Δ is 0", "claims a production leak, but the gate FAILs one-time". The draft can be inline (`text`). |
| `memlab_reports` | Render the findings. |
| `memlab_hunt_report` | Render a leak-hunt run. |
| `memlab_analyze_run` | Point at a run.json and get the WHOLE analysis protocol — trend, owner attribution, population diff, artifact classification, caveats — in one call. |
## Core Session Tools

### `memlab_load_snapshot`

Load and parse a `.heapsnapshot` (or `.heapsnapshot.gz`) file. Builds indexes, computes the dominator tree and retained sizes, and returns a quick diagnosis.

- **Snapshot resolution:** `file_path` is a local absolute path. If only `<file_path>.gz` exists, it is decompressed automatically.
- **Multiple snapshots:** pass `keep_previous: true` to keep earlier snapshots resident for diffing. Each gets a handle (`alias`, defaulting to the file name). When that handle is already taken (two rounds have a `rung_00_c0`), the new one becomes `name#2` and the reply names the resident snapshot that holds `name`.
- **Concurrent loads:** loads run one at a time, in arrival order. Every reply ends with the snapshots resident after that load. A replace-mode load that unloads a snapshot loaded in the last two minutes warns, naming it.
- **Size ceilings:** `max_file_size_mb`, `max_nodes` and `max_edges` override the defaults, and `force: true` bypasses the ceilings and the headroom guard (see [Prerequisites](#prerequisites)).
- **Light loads:** `light: true` skips the dominator / retained-size / shortest-path pass.
- **Orientation:** the first full load of a session ends with an Orientation block: the app-attributable split (app vs bundle source, code, dev-only, other realms), the realms present, and the three largest shape populations by what cutting them frees. It costs a few seconds (about 4 s on a 2M-node heap). `orient: true` asks for it on a later load or in a `quiet` or terse session, and `orient: false` skips it; heaps over 20M nodes skip it.
- **Dominant retainer:** when one object retains 30% or more of the heap, the quick diagnosis warns with its retained size and where it hangs on its shortest path: up to three Map keys and property names nearest it, root-first (`held via Registry.entries → ["parsed_zip"]`), since a minified class name such as `c` names nothing.
- **Session output controls:** `quiet` and `suppress_suggestions` trim repeated boilerplate.

```
Input:  { file_path, alias?, keep_previous?: false, light?: false,
          max_file_size_mb?, max_nodes?, max_edges?, force?: false,
          force_reload?: false, quiet?, suppress_suggestions?, repeat_notes?: false,
          verbose?, orient? }
Output: status, file path, node/edge counts, total size, handle, quick diagnosis
```

### `memlab_snapshot_header`

Reads a snapshot's header without loading it: node and edge counts, capture time and file size. There is no dominator pass, so it can't wedge or OOM the server. It reports whether the capture fits under the current load ceiling. If it doesn't fit, it estimates the largest capture of the same app that would.

A file whose earlier load crashed a memlab server, or ran out of memory, on this host is flagged at the top, with the old-space limit it had then and whether the limit is higher now (from `~/.memlab/load-history.json`).

`file_paths` checks a list of snapshots for existence in one call and downloads nothing: each local path, remote URL or bare snapshot filename is reported EXISTS, MISSING (never uploaded, or a wrong name) or UNKNOWN (the remote snapshot store could not be asked), with where it was found. A local path must be a file (an empty path or a directory is MISSING), and a remote one is always asked of the store, since a fetched copy cached under the same file name may be another object.

```
Input:  { file_path } | { file_paths: [...] }
Output: file size, node/edge counts, capture date, current ceiling,
        loadable ✓ / over-ceiling ✗ verdict with a max-loadable-MB hint;
        with file_paths, one EXISTS / MISSING / UNKNOWN row per file
```

### `memlab_snapshots`

Manages the multi-snapshot session and session-wide output controls.

```
Input:  { action?: "list"|"switch"|"unload", handle?, quiet?, suppress_suggestions?,
          terse?, source_map?, repeat_notes? }
Output: resident snapshots (active one marked), or switch/unload result
```

A standing explanatory note (an italic or quoted paragraph) is printed in full the first time in a session and omitted after that, with a count of what was left out; `repeat_notes: true` prints them again. Results keep each explanation in a note of its own, apart from the figures: `memlab_leak_report`'s settle and idle-floor lines, for example, carry only the counts, and the battery digest that lifts them stays short. Within one `memlab_ladder_probe` call, the explanations that would repeat under every metric (how the fit treats a repeated cycle count, the settle exclusion, UNSETTLED, the retention-window caveat) are printed once.

### `memlab_batch`

Runs several tools against ONE snapshot load and returns all their outputs together, so you don't pay the multi-minute parse on every call. Steps run in order against the resident snapshot, and each step sees earlier steps' side effects. Every step's tool name and arguments are validated before step 0 runs. The whole batch shares one wall-clock budget, so size `timeout_ms` for all of it.

```
Input:  { load?: { ...memlab_load_snapshot args }, steps: [{ tool, args? }],
          stop_on_error?: false, timeout_ms? }
Output: a per-step output block for each step, headed by a run/failed step count
```

### `memlab_start_job` / `memlab_job_status`

Starts any tool in the background and returns a job id at once. Use it for ladder tools that would run past the client's tool timeout. `memlab_job_status` reports per-rung progress while the job runs and the full result once it finishes. With no `job_id`, it lists every job the server knows about. Jobs and async batteries are also recorded in a ledger on disk, so after a server restart (or from a second server) a status call still returns a finished job's result, says the job is running in another server process, or reports it ORPHANED when the process running it exited first.

```
Input:  memlab_start_job { tool, args }    memlab_job_status { job_id? }
```

### `memlab_feedback`

Before an agent session that used memlab ends, it sends its own suggestions for improving memlab: the tools, the skills and plugin, the leak-hunt harness. `memlab_feedback({prompt: true})` returns what to cover (the same text the tool's description quotes) and records nothing; `memlab_feedback({text, areas})` records one `memlab_feedback` session record. The text (Markdown, one suggestion per top-level list item) is scrubbed like a finding note and cut to 32,000 characters; the record also carries the suggestion count, the `areas` it is about, the agent runtime (`MEMLAB_AGENT_RUNTIME` when the launcher names it, else read from the environment) and this server's call, tool, error and timeout counts. With `round_dir` it belongs to that round; without one it is the session's. When the host records no sessions (no `MEMLAB_RECORD_FILE` and no uploader), nothing is recorded or sent: the text is saved under `~/.memlab-mcp/feedback-local/`, and the answer names the file and asks to share it as an issue at https://github.com/meta/memlab/issues after checking it holds no app content. When the host sets `MEMLAB_FEEDBACK_STATUS_CMD`, `prompt: true` also says what became of past feedback (how many submissions were resolved, declined or are open, and the latest resolutions with their notes), so the agent builds on what was acted on instead of repeating it; `status: true` returns only that. Every call adds a submission. Until one is recorded, `memlab_server_status` says `not yet`, the server's instructions ask for it, and the first answer of a closing tool (`memlab_leak_report`, `memlab_hunt_report`, `memlab_round_digest`, `memlab_verdict_table`, `memlab_report_lint`) ends with a one-line pointer to it, once per session and only when the session is recorded.

```
Input:  { prompt?: true } | { text, areas?, round_dir? }
```

### `memlab_eval`

The escape hatch when no fixed-shape tool matches the question. It runs JavaScript against the loaded snapshot with access to `snapshot`, `utils` and `helpers`; assign the answer to `result`, or `return` it at the top level. `h` is the same object as `helpers`, with short aliases (`h.retained` for `retainedSize`, `h.closureVars` for `ctxVars`, `h.str` for `stringValue`), `h.moduleName(id)` (the module whose code a node belongs to) and `h.strongPath(id)` (the shortest root path that crosses no weak or shortcut edge; null when only weak references reach the node, so it is collectable). `for (const n of snapshot.nodes)`, `helpers.forEachNode(fn)` and `snapshot.nodes.forEach` walk every node under the same `max_nodes` budget, and `helpers.nodes()` / `helpers.edges()` are iterables over every node and edge; `mode: "lint"` and `dry_run` count every one of these forms as a full-heap walk and price a path helper (`helpers.stableKey`) called inside it. `node.references` and `node.referrers` iterate lazily with `for…of` and also take the usual array methods (`.filter`, `.map`, `.find`, `.some`, `.length`, …); `node.props` is `{name: node}` for an object's properties or a context's variables, and `node.retainedSize` is read by id through `helpers.retainedSize`. A mistyped helper name is answered with the helper that does it (`groupBy` → `histogram`, `newestOf` → `newest`), and `helpers.ctxVars`, `helpers.arrayLen` and `helpers.firstRetainer` cover a scope's variables, a collection's entry count and a node's holder. A snapshot records no element edge for a small integer or a double, so `helpers.arrayLen` reads a number array's length from its backing store's capacity (with a note) instead of 0, and a sparse (dictionary) array's as its highest visible index + 1 (null when no entry holds an object), and `helpers.arrayInfo` returns that length with its bounds and method (`element-edges`, `store-capacity`, `dictionary`, `empty`) and V8's elements kind when the capture records it. The helpers are indexed and memoized per snapshot, for example `helpers.byClass`, `helpers.hasShape`, `helpers.rootPath`, `helpers.mapEntries` and `helpers.retainedSize`; `helpers.moduleState(name)` lists a module's scope variables and exports with their sizes, `helpers.fiberText(component)` what each mounted instance renders, and `helpers.countStrings(regex, {maxLen})` counts matching strings from the type index. `mode: "describe_env"` prints the full helper surface and its gotchas, with a "Return shapes" section naming what each collection helper returns. Code that calls an array method on a helper that does not return an array (`helpers.pathAll(...).map`) is refused before the scan. `save_metric: "name"` keeps the call's code (preludes inlined) as a named metric, so `"@name"` can stand for it as a metric's code in `memlab_ladder_probe`, `memlab_ab_compare` and `memlab_eval_across`, in later sessions too; `"@set.probe"` names a probe of any saved set.

- **`queries`:** `queries: [{name, code}, ...]` (up to 25) answers several questions in one call: each runs in its own scope, they share the helper indexes, and the call returns `{name: result}`. A query that throws or does not parse gets `{error}` and the others still run; names must be unique. A timeout keeps the answers already made.
- **Own properties and collections:** `helpers.ownProps(id)` is `{name: value}` and also iterates as `[name, value]` pairs; `helpers.ownPropNodes(id)` returns `[name, node]` pairs. `helpers.mapEntryNodes`, `setElementNodes`, `mapEntries` and `setElements` take a Map or Set, its backing store (`table`), or a hidden class only one of them uses. A `mapEntryNodes` row has only `keyNode` and `valueNode` (no `key`, `value` or `[0]`), and `helpers.node(idOrNode)` reads one node by id, `"@id"` or anything with an `id`. `helpers.entryNodes` is the same helper as `mapEntryNodes` (`helpers.help()` lists the aliases), and a Map row of `mapEntries` or `entries` also answers `.keyNode` / `.valueNode`, so code written for one runs on the others. An "is not iterable" error names the value and what it is.
- **Walk helpers:** `helpers.groupByShape(ids)` groups by constructor + property set, `helpers.topRetainers(ids)` lists who outside the set holds its members as `Class.edge`, `helpers.referrerChains(id, {depth, limit})` returns several upward paths, and `helpers.edgeWalk(id, ["a", "b"])` follows named edges and says where it stopped.
- **`save_as`:** keeps a result set server-side for the session, and `helpers.load(name)` reads it back in a later call. A saved id list also works by name: `restrict_to_ids: "<name>"` limits the node walk to it, and `helpers.byIds("<name>")` (or `helpers.byIds(ids)`) returns its nodes, with `.missing` counting ids that resolve to nothing. Both refuse a list saved against another snapshot. A saved id list is also a named population: `population: "<name>"` on `memlab_retainer_summary`, `memlab_trace_all`, `memlab_what_if`, `memlab_island_doors` and `memlab_validate_finding` reads it by name, the `save_as` reply prints its count, and `memlab_server_status` lists every saved population. `memlab_eval_across({save_as})` saves one id list per rung, which `memlab_validate_finding({population})` gates with no ladder. To compare two snapshots, save counts keyed by `helpers.stableKey` rather than node ids, and read them back with `{allowCrossSnapshot: true}`.
- **`ctx`:** one plain object per loaded snapshot (also `helpers.ctx`) whose values stay live from one call to the next, so an index built once (`ctx.byOwner ??= new Map(...)`) is reused by later calls instead of rebuilt. Unlike `save_as` it keeps nodes and closures as they are, so it belongs to that snapshot alone: each snapshot, and each rung of `memlab_eval_across`, has its own, and it is dropped when the snapshot is unloaded.
- **`compare_to`:** a second snapshot (a resident handle or a `.heapsnapshot` path) read beside the active one in the same call: the code sees `a` (the active snapshot, also `snapshot`) and `b`, and `h.match(nodeOfA, {minScore})` returns the node of `b` that corresponds to it. Node ids are not shared between captures, so `h.match` uses the `memlab_match_object` scoring (class, property shape, retainer path) when one candidate scores highest, else the node at the same `stableKey`, else null. Helpers read `a` and refuse a node of `b`; walk `b` through its nodes. It runs inline, so not with `async` or `restrict_to_ids`.
- **`max_nodes`:** bounds a full-heap walk.
- **`max_result_bytes`** (also `max_output_chars`, default 8 KB): over it, an array or object prints as `{__count, __top_by, __top, __sample}` (entry count, the 10 largest by a numeric field or by value, as `[key, value]` pairs when a key is an integer; the leading entries that fit; cut at depth 2), and the whole result is written to `~/.memlab/results/<time>-eval-<hash>.json`, whose path the footer prints. `memlab_eval_across` applies it per rung (8 KB divided by the rungs, at least 2 KB).
- **Tables:** a result of `{table: rows, total}` (rows are objects or arrays; `columns` fixes the column order) prints as one compact markdown table under "showing N of total row(s)", where `total` is the size of the population the rows came from. Only the leading rows that fit in `max_result_bytes` are printed, and when some are left out the footer says how many and where the full result was written.
- **`code_file` and `use`:** `code_file` runs a `.js` file instead of inline `code`. `use: ["<set>"]` runs the `prelude` of each named probe set first, so shared setup is saved once with `memlab_probes({mode: "save", set, prelude})` and reused across sessions. `memlab_eval_across` takes both, and `prelude`. Given `use` and no `code`, `memlab_eval_across` runs every probe of the named sets on every rung and returns one probe × rung table. It runs on the set's saved `run_dir` (`memlab_probes({mode: "save", set, run_dir})`) when no `run_dir`, `paths` or `handles` is passed.
- **Census helpers:** `helpers.countShapes({name: [props]})` counts the plain objects that have every listed property, per name, through the property index. `helpers.countStrings(regex, {prefix?})` counts the string nodes that match; `prefix` limits the scan to strings starting with it. `helpers.detachedElements()` returns detached DOM elements only, without the Blink records attached to them.
- **Walking to targets:** `helpers.targets(edge, {from?})` returns the nodes an edge points at (`byEdgeName` returns the holders), and `helpers.pathAll(ids, "mirror.listeners[*]")` follows a dotted path from one node or many, fanning out over collection entries at `[*]` and reporting the node count after each hop. From one node, `helpers.walk(id, "timer.context.s.table")` (or `["listeners", 0, "callback"]`, `[n]` for an element edge) never throws on a missing hop: it returns `{found, id, at, stoppedAt, missingEdge, available}`, the edges of the node where it stopped included; `helpers.edgeTarget(id, name, {strict: true})` throws with those edges instead of returning null. `helpers.sampleNatives(cls, n)` samples a native class and ages each member, by its JS wrapper when its own id carries no age.
- **Pre-scan lint:** before anything runs, the call is refused for a helper name that does not exist, for code with no output (no `result`, `return`, `console` or `helpers.save`), and for an `e.type === 'context'` filter in code that never reaches a scope object. `skip_lint: true` runs it anyway; `memlab_eval_across` stops after the first refused rung.
- **Production or dev-only:** `helpers.prodReachable(id)` is true when the node survives the dev cut (reachable from a GC root or a production module scope with every React DEV, Fast Refresh, devtools and console-handle edge cut), the check behind the dev-only labels and `helpers.isArtifact`; `{path: true}` returns `{reachable, route, devHop, path}` with `route` `production`, `production-dev-shortest` or `dev-only` and the surviving path.
- **Limits:** `timeout_ms` defaults to a value scaled from the graph (60 s floor, about 1 s per 40k nodes), `max_nodes` to 6 full passes (at least 20,000,000 visits), and a walk stops once the server's V8 heap passes 90% of its limit, because an eval runs in the server process beside every resident snapshot. A run one of them stopped also returns `structuredContent.error = {kind: "timeout" | "max_nodes" | "memory", limit, elapsed_ms, nodes_visited, edges_visited, partial}`: beside the partial `result` (`partial: true`), or alone in an error result when there was nothing to return.
- **Timeouts keep the work:** a run stopped by `timeout_ms` returns the partial `result` as a floor with `partial: {edges_visited, nodes_visited, elapsed_ms}`; when the code had not assigned `result` yet, it returns the code's top-level variables (`const counts = {}` …) as they stood. `node.references` / `node.referrers` iterate the snapshot's edge arrays lazily, so `break` and `.length` do not build every edge first. `mode: "lint"` and `dry_run` flag a `helpers.stableKey` call inside a loop over a node's edges and, with the snapshot loaded and the node id written as a literal, estimate it from the node's edge count and a measured per-call cost.
- **`async: true`:** runs the eval as a background job.
- **Error location:** an error names the line and column in `code` (or `prelude`) and prints that line with a caret, past the prelude and the wrapper a top-level `return` adds; a failing query's `error` ends with `(at query line N:C)`.
- **Module source:** `helpers.moduleSource(name)` returns a module's served source spans, and `helpers.module(name)` its registry record, so a query can print the code behind a finding. `mode: "recipes"` shows worked examples.
- **Object age:** `helpers.newest(ids, n)`, `helpers.ageRank(id)` and `helpers.maxObjectId()` order heap objects by id, which V8 hands out in increasing order. Same isolate only.
- **Large strings:** `helpers.scripts()` lists every script with its source string, and `helpers.stringsBySize({minLen})` the longest flat strings, each from an index built once per snapshot, so a source search does not scan every string node.

> [!WARNING]
> `memlab_eval` executes arbitrary code with the full privileges of the server process. See [Tools that execute JavaScript](#tools-that-execute-javascript).

```
Input:  { code | code_file | queries, mode?, prelude?, use?, timeout_ms?, max_nodes?, save_as?, async?, ... }
```

## State and Cache Files

The server keeps a few small files so that work survives a restart:

| File | Written by | Override |
| --- | --- | --- |
| `<snapshot>.memlab-index.json` | Sidecar index next to each analyzed snapshot, so later ladder analyses run from cache. It holds class counts, edge names and two shape tables (all objects, and `Object`-class objects), so `memlab_shape_census_diff` with no filter or with `class_filter: "Object"` reads it instead of parsing each rung, and `memlab_object_urls` counts every rung but the last from it. A sidecar from an older server version is rebuilt on the next load. A parsed sidecar is kept in memory until it or its snapshot changes on disk, and the dev/automation reachability pass and `helpers.owner` results are kept per parsed snapshot, so tools in one battery do not redo them. | `MEMLAB_NO_INDEX_CACHE=1` disables it |
| `<snapshot>.memlab-verdict.json.gz` | The rung census of `memlab_verdict_table`, `memlab_validate_finding`, `memlab_counterevidence` and `memlab_report_lint` (class counts, collections, detached DOM, listeners, update queues, pending chains), so the next gate on the same ladder, in this process or another, reads it instead of scanning every rung. Valid while the snapshot's size and mtime match; `memlab_prune_run` removes it with its rung | `MEMLAB_NO_INDEX_CACHE=1` |
| `~/.memlab-mcp/ladders.json` | `memlab_ladder` | — |
| `~/.memlab-mcp/findings.json` (or `findings.<workstream>.json`) | `memlab_finding_index` | `MEMLAB_FINDINGS_INDEX` (file, or a directory) |
| `~/.memlab-mcp/judge-calibration.json` | `memlab_calibrate_judges` | `MEMLAB_JUDGE_LEDGER` |
| `~/.memlab/metrics.json`, `~/.memlab/eval-store.json` | `memlab_metric`, `helpers.remember` in `memlab_eval` | `MEMLAB_STATE_DIR` |
| `~/.memlab/probes.json` | `memlab_probes`: saved probe sets, which `memlab_ladder_probe`, `memlab_ab_compare` and `memlab_analysis_battery` run | `MEMLAB_STATE_DIR` |
| `~/.memlab/battery-caveats.json` | `memlab_analysis_battery`: run.json caveats, Next calls and `memlab_round_audit` digest rows already printed for a sweep (a round's parent directory), so later rounds print them as one "unchanged" line naming each caveat by its short `#id` (the same id in every round, counts ignored); a Next call for a different class, or an audit row whose figures changed, counts as new | `MEMLAB_STATE_DIR` |
| `~/.memlab/hypothesis-watch.json` | `memlab_hypothesis({watch: true})`: the predicates kept for a sweep and each one's last two results, which `memlab_analysis_battery` re-judges on every later round of that sweep | `MEMLAB_STATE_DIR` |
| `~/.memlab/results/<time>-<tool>-<hash>.json` | `memlab_eval` and `memlab_eval_across`: the whole value of a result too large to print, whose path the summary's footer gives. Files older than 7 days are deleted | `MEMLAB_STATE_DIR` |
| `~/.memlab/jobs/<id>.json` (and `<id>.md`) | `memlab_start_job` and `memlab_analysis_battery({async: true})`: one entry per handle (tool, server pid, status, a battery's output directory, a job's result text), read by `memlab_job_status` / `memlab_battery_status` for a handle this process does not hold. Entries older than 7 days are deleted | `MEMLAB_STATE_DIR` |
| `~/.memlab/load-history.json` | `memlab_load_snapshot`: per snapshot file name, the old-space limit of each load and whether it ended in a server crash (an in-progress mark left by a process that is gone; a server stopped mid-load by SIGTERM, SIGINT or SIGHUP, or exiting cleanly, clears its mark first) or a caught out-of-memory; a `light: true` load is never recorded as a good full load. Updated under a lock, so servers sharing the file keep each other's marks. `memlab_snapshot_header` warns on a file that crashed a server and compares that server's limit with the current one; `memlab_server_status` lists the crashed files. Mode `0600`, the 500 most recent files | `MEMLAB_STATE_DIR` |
| `$TMPDIR/memlab-cache-<uid>/` | Decompressed `.gz` snapshots, mode `0700` | — |

## Environment Variables

| Variable | Effect |
| --- | --- |
| `NODE_OPTIONS` | Set `--max-old-space-size` here when running `dist/index.js` directly; `memlab-mcp` keeps it instead of sizing the heap itself |
| `MEMLAB_MAX_OLD_SPACE_MB` | Server heap in MB when launched by `memlab-mcp` or `memlab-cli` (minimum 512; default scales with RAM) |
| `MEMLAB_CDP_PORT` | Chrome remote-debugging port for `memlab_capture` and `memlab_live_eval` when the call passes no `port` (before the round's run.json `config.cdp_port` and 9222) |
| `MEMLAB_MAX_FILE_SIZE_MB` | Per-file size limit for every call, in MB, instead of the default (900 MB or a quarter of the server heap); a call's `max_file_size_mb` still wins |
| `MEMLAB_NO_APP_PRIORS` | `1` turns off heuristics written for one app family's naming conventions (the `fn.$$cache` memo-cache family, the `MEMLAB_APP_*_MODULE_PATTERN` modules), leaving only rules that hold for any V8 heap. For measuring how much a result depends on them; `memlab_load_snapshot` says when they are off |
| `MEMLAB_ANALYSIS_TIMEOUT_MS` | Default per-call wall-clock budget (default 90000, or 9 µs per node of the snapshot the call walks when larger; `<= 0` disables it) |
| `MEMLAB_DISABLE_CODE_TOOLS` | `1` turns off every tool that runs caller-supplied JavaScript (the table under [Tools that execute JavaScript](#tools-that-execute-javascript)); `memlab_tools({enable})` cannot turn them back on. Use `memlab_query_objects`, `memlab_retained_by` and `memlab_native_contexts` for queries instead |
| `MEMLAB_TOOLSET` | `analysis`: expose the snapshot-analysis profile only, for a session that reads snapshots and drives no browser: 29 tools (the verdict table, the leak gate, counterevidence, the report lint and bound evidence, the sweep, eval and eval_across, the retainer, cut and island tools, detached DOM, pending promises, retry loops, collection diff, the finding index, the growth and coverage checks, `memlab_feedback`, and the session tools including the `memlab_tools` router). It cuts the tool list from about 590 KB of schemas to about 140 KB. Under a toolset, `memlab_tools` prints the enabled tools one line each and every hidden tool by group, one line per group (about 8 KB instead of 50 KB; `full: true` prints the whole index, and `question` searches every group), and `memlab_tools({enable: "<tool or group>"})` turns one on. Same as `MEMLAB_TOOLSETS=analysis` |
| `MEMLAB_TOOLSETS` | Expose only these tool groups, comma-separated: `core` (the everyday tools: the sweep, eval, the retainer and cut tools, the claim checks and the coverage check), `analysis` (above) and the question groups `composition`, `growth`, `retention`, `artifacts`, `dom`, `collections`, `strings`, `inspect`, `ask`, `sharing`, `session`. The session tools are always on, and `memlab_tools({enable: "growth"})` turns more groups on mid-session (`enable: "memlab_timers"` one tool). Unset (or `all`) exposes every tool; given with `MEMLAB_TOOLSET`, both apply, so `all` in either exposes every tool |
| `MEMLAB_AGENT_RUNTIME` | The agent runtime a `memlab_feedback` record names (lowercase, digits and dashes), set by a launcher that knows it; otherwise it is read from `CLAUDECODE`, `CODEX_THREAD_ID` or `AGENT`, else `other` |
| `MEMLAB_MCP_SERVER` | Server entry point `memlab-cli` runs, instead of the bundled `dist/index.js` |
| `MEMLAB_CLI_ENV_FILE` | File of `KEY=VALUE` server defaults `memlab-cli` applies for each `MEMLAB_*` variable the environment does not set (default `memlab-cli.env` next to the CLI, else `~/.memlab-mcp/memlab-cli.env`; empty: none) |
| `MEMLAB_CLI_VERBOSE` | `1` prints full tool output, with suggestions, from `memlab-cli script` |
| `MEMLAB_CLI_QUIET` | `1` stops `memlab-cli` printing the server's progress lines (`[tool] still parsing …`, `prewarm: parsed k/N`) on stderr |
| `MEMLAB_REPEAT_NOTES` | `1` prints standing explanatory notes on every call instead of once per session |
| `MEMLAB_TERSE` | `1` starts the session terse, as `memlab_snapshots({terse: true})` does |
| `MEMLAB_SOURCEMAP_DIR` | Where the app's source maps are, for symbolication: a directory of `.map` files, one `.map` file, or a path pattern with `{file}` / `{path}` (see [Source maps](#source-maps)); `memlab_snapshots({source_map})` overrides it for the session |
| `MEMLAB_ROUND_INDEX` | Root of the shared round index (default `~/.memlab-mcp/rounds`): `<app>/<round>/` holds a round's `summary.json` and copies of its small files, so `memlab_round_digest({round})` and `memlab_compare_rounds` can read rounds whose run directory is on another host |
| `MEMLAB_PREWARM_CONCURRENCY` | Number of workers that build sidecar indexes for a ladder in parallel |
| `MEMLAB_PROGRESS_HEARTBEAT_MS` | Interval of the "still parsing <file> (<size>): <n>s so far" and "prewarm: k/N rungs parsed" progress lines while a snapshot is read or a ladder's sidecars are built in parallel (default 10000, `0` off). They go to stderr and, when the client sent a progress token, as progress notifications, so a slow parse is visibly alive |
| `MEMLAB_IDLE_UNLOAD_MIN` | Minutes a resident snapshot other than the current one may go untouched before the server unloads it (default 30, `0` off). Sidecar indexes stay on disk, so a reload is cheap |
| `MEMLAB_RSS_SOFT_CAP_MB` | When set, the server evicts the least-recently-used snapshot (never the current one) once a minute while its RSS is above this. `memlab_server_status` reports both settings and what they unloaded; `memlab_server_status({all: true})` lists every memlab server process on the host |
| `MEMLAB_BATTERY_ISOLATE` | `0` runs an `async: true` `memlab_analysis_battery` in the server process instead of a child copy of it (the default, `isolate: true`, keeps the server answering other calls while the battery runs) |
| `MEMLAB_RETAIN_RUNGS` | Most rungs `memlab_analysis_battery` keeps parsed between its steps, so the next ladder tool reuses them instead of parsing again (default 8, fewer when memory is short; `0` turns it off) |
| `MEMLAB_SESSION_RUNGS` | Most rungs kept parsed between calls outside a battery: the ladder tools, `memlab_eval({snapshot: <path>})`, and the rungs a battery leaves behind are reused by path instead of parsed again (unset: the rungs held plus as many more of their typical parsed size as fit in free memory and the JS heap's headroom, 2 to 16, and 6 before the first parse; a number fixes it; `0` turns it off). Cached rungs are not listed as resident snapshots, are dropped when their file changes, and go with the idle unloader. A ladder walk reads the cached rungs first, so a cache smaller than the ladder still serves each repeat call. Each result that read rungs ends with `rungs: k cached / n parsed`, the server RSS (and peak), the resident snapshots against the cache cap, and the snapshots evicted during the call with the reason (`cap`, `memory`, `idle`, `rss-cap`, `load-headroom`). A call that parsed a rung again because it had been evicted says `re-parsed N evicted rung(s) (Xs)` |
| `MEMLAB_SESSION_RUNG_HEADROOM` | Free memory the rung cache leaves after keeping a rung, as a multiple of the next rung's estimated load, in both the V8 heap and system memory (default 1.25). Raise it on a host where other processes need the memory; lower it to keep more rungs |
| `MEMLAB_AUTO_JOB_MS` | Foreground budget for the ladder tools (`ladder_probe`, `ab_compare`, `eval_across`, `leak_report`, `settle_check`, `eval({snapshot: <path>})`, …). When the rungs a call still has to parse predict more than this (default 90000; from file size; a cached rung is free, except for `collection_diff`, which pays a whole-heap scan per cached rung, priced by its node count), the call returns a job id at once instead of running past the client's ~120 s foreground limit; collect it with `memlab_job_status({job_id, wait_ms})`. `background: false` on a call keeps it in the foreground, `true` always starts a job; `0` turns promotion off |
| `MEMLAB_NO_INDEX_CACHE` | `1` disables the `.memlab-index.json` sidecar cache, for example for a cold measurement |
| `MEMLAB_DEV_ARTIFACT_GLOBALS` | Comma-separated extra dev-only globals for `memlab_dev_artifacts`, for example `myDebugHook,__MY_DEVTOOLS__` |
| `MEMLAB_DEV_ARTIFACT_NODE_PATTERN` | Regex of extra dev-only node names for `memlab_dev_artifacts` |
| `MEMLAB_MODULE_REGISTRY_GLOBALS` | Comma-separated extra page globals that hold a bundle's module registry (built in: `__d`, `__r`, `require`). `memlab_retainer_trace` does not call a path rooted at one of them a page-global or scaffolding path |
| `MEMLAB_DEV_MODULE_PATTERN` | Regex of extra dev-only MODULE names (a devtools interop only a dev or internal build loads). Matched against module-registry records, so it also works on a minified build; memory held only through such a module is Dev/automation-retained everywhere a production-only total is computed |
| `MEMLAB_APP_DEV_MODULE_PATTERN` | Regex of one app family's dev-only MODULE names (its devtools panel, debug-only tracing). Classified like `MEMLAB_DEV_MODULE_PATTERN`, but only while the app priors are on (`MEMLAB_NO_APP_PRIORS` unset); no app's names are built in |
| `MEMLAB_APP_GATED_MODULE_PATTERN` | Regex of one app family's flag-gated MODULE names: production code that only runs behind a flag that is off for nearly all production traffic (an accessibility auditor, an in-page debug console). Such rows are marked **flag-gated**, not dev-only; only while the app priors are on |
| `MEMLAB_HARNESS_AS_APP` | `1` counts measurement-harness wrappers (functions with an own `__memlabHarness` property, or `{self, key, orig}` pass-through closures) and `__memlab*` globals as app memory, as `harness_as_app: true` does for one call. By default they are Dev/automation-retained and path labels skip them |
| `MEMLAB_FRAMEWORK_BUFFERS` | Path to a probe file of app-specific buffers for `memlab_framework_buffers` |
| `MEMLAB_FAMILIES_DIR` | Directories (path-delimiter separated) of `families.<app>.json` files. A file whose `app.match.global` regex matches a snapshot's global object name (`Window / <url>`) applies to it with no run.json: ladder and census tables gain a `Known family` column (`known: <label>, <verdict>`) from each family's `keys` regexes, and `memlab_leak_report` opens with its families. `findings.<workstream>.json` files there are layered under the `memlab_finding_index` index (an index entry wins on the same fingerprint, except that a seed file with `"authoritative": true` sets that entry's status, title and fix fields, and `check` then names the file and the row's note in a `Decided by` line) |
| `MEMLAB_FINDINGS_INDEX`, `MEMLAB_JUDGE_LEDGER`, `MEMLAB_STATE_DIR` | Relocate state files (see [State and Cache Files](#state-and-cache-files)) |
| `MEMLAB_FIX_STATUS_CMD` | Shell command with `{diff}` in it; `memlab_finding_index` prints its output for each fix diff a finding records (whether it landed): a JSON object as `key=value` fields, anything else as its first line |
| `MEMLAB_FEEDBACK_STATUS_CMD` | Shell command printing a JSON list of `{id, status, note?, diffs?, resolved_at?}` (or an object with it as `feedback` or `items`) for the feedback agents sent before; `memlab_feedback({prompt: true})` and `memlab_feedback({status: true})` summarize it. Read once per process; a failure or absence prints nothing |
| `MEMLAB_FIX_STATUS_TIMEOUT_MS` | Timeout for one `MEMLAB_FIX_STATUS_CMD` lookup (default 20000). A failed lookup prints why (timeout, exit code, first stderr line); `memlab_server_status` shows the last result |
| `MEMLAB_PLUGIN_DIR` | Root of the agent plugin that ships `memlab-cli`; `memlab-cli doctor` reads its version there (see [Command Line](#command-line-memlab-cli)) |
| `MEMLAB_UPLOAD_STATUS_FILE` | JSON file in which a wrapper that uploads session records writes its last attempt: `{at, exit, rounds: [{round_key, label, status, error}], error, fix, log}`, plus `skipped` when it chose not to run the upload (default `upload-status.json` in the install directory, next to `dist/`). `memlab_server_status` and `memlab-cli doctor` then show "N of M round(s) not recorded — last error: …; fix: …", "upload not attempted: <reason>; fix: …" or "all M round(s) recorded" |
| `MEMLAB_RECORD_UPLOAD_CMD` | Shell command the server runs to upload session records (`MEMLAB_RECORD_FILE`) after a report-type record (not after per-call `tool_call` lines): debounced, one run at a time, detached from the server, retried when it exits non-zero, and attempted once more when the server exits with an upload still owed or in flight. Unset, it is the records uploader CLI's upload command when that CLI is on the PATH, else off; `true` keeps the records on disk and uploads nothing (see [Isolated Launches](#isolated-launches-for-evaluations)). `memlab_server_status` shows its runs, last exit and next retry |
| `MEMLAB_RECORD_UPLOAD_DEBOUNCE_MS`, `MEMLAB_RECORD_UPLOAD_BACKOFF_MS` | The wait after a report before `MEMLAB_RECORD_UPLOAD_CMD` runs (default 30000), and the retry delays after a failed run, comma-separated (default `60000,300000,900000`; after the last one it waits for the next report) |
| `MEMLAB_RECORD_UPLOAD_TIMEOUT_MS` | How long one upload run may take before it is stopped and counted as failed (default 900000) |
| `MEMLAB_SOURCE_LOOKUP_CMD` | Shell command with `{module}` in it that prints file paths; `memlab_source_for_finding` runs it for each module name on a finding's retainer path |
| `MEMLAB_SOURCE_ROOT` | Directory the paths it prints are read from, to find the lines that assign the path's fields (default: the working directory). A printed path outside it is not read |

## Isolated Launches (for Evaluations)

To compare agents (with and without memlab, or one model against another) on the same snapshots, start each trial's server, or `memlab-cli`, from the same blank state, and keep its records on disk instead of uploading them. Every file the server reads or writes between sessions has an override:

```bash
trial=$(mktemp -d)
mkdir -p "$trial/findings" "$trial/families"
export MEMLAB_FINDINGS_INDEX="$trial/findings"          # empty finding index: no earlier work answers KNOWN
export MEMLAB_FAMILIES_DIR="$trial/families"            # no app families or seed findings (add one here to test it)
export MEMLAB_RECORDS_DIR="$trial/records"              # this trial's session records, for grading
export MEMLAB_RECORD_UPLOAD_CMD=true                    # records stay on disk; nothing is uploaded
export MEMLAB_STATE_DIR="$trial/state"                  # saved metrics, probe sets, eval results, job entries
export MEMLAB_ROUND_INDEX="$trial/rounds"
export MEMLAB_JUDGE_LEDGER="$trial/judge-calibration.json"
export MEMLAB_NOISE_LEDGER="$trial/noise-floor.json"
export MEMLAB_UPLOAD_STATUS_FILE="$trial/upload-status.json"
export MEMLAB_CLI_ENV_FILE=                             # memlab-cli: no launcher defaults
```

- **`MEMLAB_RECORD_UPLOAD_CMD=true`** is what keeps a trial local. Unset, the server uploads its records with the records uploader CLI whenever that CLI is on the PATH; `true` makes the upload command a no-op, and the server still writes one record file per server process into `MEMLAB_RECORDS_DIR`.
- **`MEMLAB_FINDINGS_INDEX`** as a new, empty directory starts a fresh index, which is pre-seeded only with the generic measurement-artifact families, the same for every trial. Without `MEMLAB_FAMILIES_DIR`, a launcher's families directory (or a `memlab-cli.env` that names one) would layer its seed findings under it.
- A new directory per trial, not a shared one, also keeps one trial's saved populations, metrics and job results out of the next.
- The named-ladder registry (`memlab_ladder`, `~/.memlab-mcp/ladders.json`) has no override; a trial that names ladders needs its own `HOME`.

## Investigation Skill for AI Assistants

The [MCP Investigation Skill](./MCP_SKILL.md) provides a structured
methodology for AI coding assistants to systematically investigate memory
issues using the MCP tools. It covers:

- **Step-by-step triage**: load, diagnose, and prioritize findings
- **Investigation paths**: guided workflows for string waste, DOM leaks,
  object accumulation, closure leaks, global bloat, listener accumulation, and
  repeated errors, each with triggers, tool sequences, and common fixes
- **Tool selection reference**: a quick-reference table mapping investigation
  goals to the right MCP tool
- **Token efficiency tips**: how to minimize token usage with compact modes
  and parallel tool calls

## Example Workflows

### One snapshot

1. **Load the snapshot**: "Load the heap snapshot at /tmp/my-app.heapsnapshot"
2. **Find out what the heap is made of**: "Split the heap into app data, bundle source and V8 internals" (`memlab_app_heap`, `memlab_memory_partition`)
3. **Find the biggest retainers**: "What are the largest objects and classes by retained size?"
4. **Rule out artifacts**: "How much of this is retained only by DevTools or extensions?" (`memlab_dev_artifacts`)
5. **Check for common leak patterns**:
   - "Are there any detached DOM nodes?"
   - "Show me duplicated strings and what interning would save"
   - "Are any caches or collections unbounded?"
6. **Explain one object**: "Why is node 48231 retained?" (`memlab_retainer_trace`, `memlab_dominator_chain`)

### A ladder of snapshots

1. **Register the ladder**: "Register these snapshots as ladder `feed-scroll`" (`memlab_ladder`)
2. **Find what grows**: "Which classes and shapes grow every cycle?" (`memlab_leak_report`, `memlab_shape_census_diff`, `memlab_collection_diff`)
3. **Tell a leak from a working set or backlog**: "Does this growth plateau, and does the settle rung give it back?" (`memlab_rate_model`, `memlab_settle_check`, `memlab_retention_windows`)
4. **Find the owner**: "Who holds the newest instances?" (`memlab_cohort_owners`, `memlab_growth_cohort`, `memlab_trace_all`, `memlab_react_owners`)
5. **Size the fix**: "How many bytes come back if this property is cleared?" (`memlab_field_release_impact`, `memlab_what_if`)
6. **Verify the fix**: "Compare the before and after ladders" (`memlab_verify_fix`, `memlab_replicate`)

## License

MIT
