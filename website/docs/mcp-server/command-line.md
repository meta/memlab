---
title: Command Line
---

The `@memlab/mcp-server` package also installs `memlab-cli`, which runs the
same tools without an MCP client. Use it in a shell script or a CI job, or to
check the server when your assistant can't connect to it.

## Commands

```bash
memlab-cli doctor                      # check Node.js, the server, and a live connection
memlab-cli list                        # every tool, with a short description
memlab-cli schema memlab_load_snapshot # a tool's parameters, as JSON
memlab-cli describe memlab_load_snapshot # its description, then its parameters
```

`list` cuts each description to about 320 characters; `list --full` prints
them whole. Its first line points at `memlab_tools`, which finds tools by the
question they answer, such as
`memlab-cli call memlab_tools '{"question":"retained"}'`.

`call` runs one or more tools in a single server session, each followed by
its arguments as JSON:

```bash
memlab-cli call memlab_load_snapshot '{"file_path":"/tmp/a.heapsnapshot"}' \
                memlab_app_heap '{}'
```

Every tool the server offers can be called this way. The
[MCP skill guide](https://github.com/meta/memlab/blob/main/packages/mcp-server/MCP_SKILL.md#cli-equivalents-no-mcp-client)
has a table of each tool's `memlab-cli call` with its required arguments.

`script` runs the calls in a file, one `{"tool": ..., "args": {...}}` per
line:

```bash
memlab-cli script steps.jsonl
```

When the server answers a call with a background job (a slow ladder tool, or
`async: true`), `call` and `script` wait for the job and print its result
before the next call runs, so no result is left behind when the command ends.
Against a `serve` socket (below), a job the call asked for (`memlab_start_job`,
`background: true`, `async: true`) is left running there, to collect later.

For a program that reads the output, `--json` right after the command prints
one JSON array, one `{"tool", "is_error", "text", "structured_content"}`
entry per call. `structured_content` is the tool's machine-readable result
(typed rows, raw byte counts, node ids), left out when it has none. With
`--json` the exit status is 1 when any call reports an error.

A call that names a `run_dir` notes in `<run_dir>/analysis_backend.json`
that the round was analyzed with `memlab-cli` (`backend: "cli"`), with the
tools it called. A server an MCP client started notes `mcp` there, and a
round analyzed both ways reads `both`.

## Keep Snapshots Loaded Between Commands

Loading a large snapshot can take minutes, and each `call` or `script` starts
a new server. To keep snapshots loaded across commands, start one server
that stays up:

```bash
memlab-cli serve --socket /tmp/memlab.sock
```

Then pass `--socket /tmp/memlab.sock` to `call`, `script` and `stop`. The
server answers one call at a time; a call that has to wait prints a line to
stderr naming the call that is running and since when. For independent
analyses in parallel, run separate `memlab-cli` processes.

## Memory

`memlab-cli` starts the server with its own `--max-old-space-size`, which
overrides any `NODE_OPTIONS`. To change it, set `MEMLAB_MAX_OLD_SPACE_MB`. By
default it uses 60% of the machine's memory (at least 8 GB), or 60% of the
container's memory limit inside a container.
