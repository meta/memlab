# MCP Server for AI Assistants

import TerminalOutput from '@site/src/components/TerminalOutput';
import mcp_server_output from '!!raw-loader!./_cli/output/mcp-server.txt';
import mcp_server_replay from './_cli/replay/mcp-server.json';

The [`@memlab/mcp-server`](https://www.npmjs.com/package/@memlab/mcp-server)
package lets an AI coding assistant investigate JavaScript memory for you. It
is an [MCP (Model Context Protocol)](https://modelcontextprotocol.io/) server:
it gives assistants such as Claude Code, Codex, Cursor, Windsurf and opencode
about 150 tools built on memlab's heap analysis.

Instead of clicking through the Chrome DevTools **Memory** panel, you give the
assistant a `.heapsnapshot` file and ask questions in plain language:

> Load `/tmp/my-app.heapsnapshot`, tell me what is growing, and show me the
> retainer trace for the biggest offender.

The assistant picks the tools, runs them, and explains what it finds.

## What You Can Ask

- **What is this heap made of?** How much is your app's data, how much is
  bundle source, and how much is the JavaScript engine itself.
- **Is anything growing, and is it a leak?** Given a series of snapshots
  taken while an interaction repeats, which objects grow every time, whether
  the growth stops or keeps going, and whether it is still there once the app
  has gone idle. Every ladder table names the shape of each row's growth
  (`linear`, `step→flat`, `drains-at-settle`, …) beside the change in the
  last interval, and only steady growth that survives idle is a leak
  candidate. Small objects are not lost behind large ones: besides the
  classes that grew most in bytes, the report lists every class whose count
  rises on a straight line, however small each instance is.
- **Why is this object still in memory?** The chain of references that keeps
  it alive, and which reference to break; in compact form, one line of the
  app's own objects and one sentence naming the reference to cut. Only
  strong references count: a path through a weak reference or a WeakMap
  entry is marked as such, and when only a WeakMap entry holds the object,
  the reply says so and shows what keeps the entry's key alive. For a whole
  class, the paths of its newest instances, grouped, with how many follow
  each; in compact form, one line per group, with a head shared with an
  earlier group named rather than repeated.
- **Would cutting this one reference free it?** The bytes that come back
  if a single reference were removed, and whether that reference is the
  only way to the object or other references would keep it alive (named).
- **Which React component owns this object?** For one object, the component
  and the hook that holds it (`Component › hook #2 (useState #1)`), or for a
  DOM element, the component that rendered it.
- **Which line of code allocates the class that grows?** From a snapshot
  taken with allocation tracking on, live objects grouped by the stack that
  allocated them, with function, script, line and column. A hunt round that
  captured its final snapshot that way records it in `run.json`, and passing
  the round's directory with a class name reads that snapshot directly.
  On a minified build, point the server at the app's source maps and the
  frames, and the closures in retainer paths, show their original names and
  lines.
- **Who holds the bytes of this class?** One call tallies a class's
  largest (or newest, or all) instances by owner, ranked by bytes, with the
  property each hangs off and its share. It works for raw buffer memory too.
  The class name can be loose: one that differs only in case, or lacks a
  prefix such as `system / `, is resolved when exactly one name fits.
- **Is the number real?** Whether memory is held only by DevTools, a browser
  extension, a development build or the test harness driving the page, rather
  than by your app. Memory counts as development-only only when nothing
  reaches it once every development-only reference is removed, and an object
  whose shortest path merely runs through one is shown with the path it keeps
  without it. A custom query can ask the same of any single object. Every
  leak report, hunt report and round digest opens with the share of the
  growth that only development tooling holds, so a development build's
  growth is not mistaken for a large leak.
- **Did anything move since the last time this ran?** A fixed set of checks
  (pending promises, stale React context, Map and Set slots, listeners per
  event, detached elements) run on the idle snapshot and compared with the
  previous run of the same interaction.
- **Which of these is a leak?** One table with a row per growing class,
  collection, detached element type, pending promise chain and listener
  group, each with its growth shape, what is left after idle, the
  production code that holds it, and whether it passes the leak gate: a
  population is called a leak only when it grows at one rate up to the last
  snapshot, survives the idle snapshot, is held by production code, and
  nothing known bounds it. Every other row says what to report it as
  instead (one-time, transient, bounded, development-only).
- **What usually holds a class like this?** Name a growing class and the
  server tests the common explanations together across the series — a set
  of subscriber callbacks, a cache that never evicts, a queue of pending
  updates, a detached element, a closure over a component, a timer or
  listener — and says which one grows, with an example object to trace.
- **What argues against calling it a leak?** For one population, the
  reasons the claim would be wrong, strongest first: it drains once the app is
  idle, it stepped once and went flat, its growth is slowing, a known family
  bounds it, only development tooling holds it, or a cap or timer bounds it.
  When nothing does, the reply says so and lists what it checked.
- **What does a growing collection hold?** For the collections that grow
  most, the server samples the newest entries and names the class most of
  them are. A list of callbacks is named by what the callbacks keep alive, so
  a module-level set of subscribers reads as the data source it pins, with
  one example chain of references.
- **Does the app cap or expire it?** For a collection, the server looks for a
  pending cleanup timer that holds its entries (with the delay), a size cap
  next to it, or an LRU shape, and says when the snapshot holds no numbers to
  tell.
- **Has this growth been seen before?** A families file per app describes
  the populations earlier investigations already explained, with how to
  recognise the app from a snapshot's page address. When a snapshot matches,
  each ladder and census table marks a matching row with its family and
  verdict (time-bounded, development-only, a known leak), even when only the
  snapshots were handed over.
- **Is it the app, or a development tool the app runs?** Some apps run their
  own tool only in a development build, such as an auditor that remembers
  every element it checked. It sits on an ordinary object, so it counts as
  app memory and a development build looks like a leak. Name its class in
  `dev_roots` (for example `["^MyDevAuditor$"]`) on `memlab_artifact_budget`
  or `memlab_dev_artifacts`, or list it as `dev_roots` in the run's
  `run.json`. Memory that only it keeps alive then counts as development
  tooling, and the app's growth leaves it out.
- **Is a leak that no class names still a finding?** A population a probe
  counts, such as the pending updates one React component piles up, is
  shared with every other component's and never ranks in a class table. When
  it grows steadily across the series, the probe and the leak report list it
  as a finding with its own id, so it can be looked up in the finding index
  and a fix can be registered against it.
- **Which tool explains this growth?** For each class that grows, the leak
  report names the dedicated tool to run next (listener duplicates, detached
  DOM, pending promises, timers, React update queues), with its arguments
  filled in.
- **Can I read the summary first?** The leak report and the hunt report
  can return one screen — the verdicts, the warnings and the top rows — that
  ends with the names of their sections, so the rest is read only when it is
  needed.
- **What grows across the whole series?** One background job lists every
  growing cluster with its bytes per cycle, its source module and whether it
  is already a known finding, and writes them to one markdown file.
- **Did the report account for every lead?** Before the final report, the
  server lists each lead its tools surfaced that the draft never names,
  largest first, with the call that checks it. A lead is accounted for only
  by a finding, by a not-problem with evidence, or by an ignored item with a
  reason. One marked `ignored: unverified` (a leak claim without a retainer
  path or a byte figure) stays open, and is listed as unverified; a lead
  named only in that line's reason is not that line's.

## See It in Action

Below, Claude Code answers a question about the snapshots of a small demo
app, taken while a settings dialog opened and closed four times. Its only
tools are memlab's. It checks the snapshots, finds what grows, follows the
references that keep the closed dialogs alive, and measures how much memory
a fix would free, before it writes its answer.

The session was recorded from a real run. As in Claude Code, each tool
result shows only its first lines. When the replay ends, scroll up in it to
read the whole session.

<TerminalOutput output={mcp_server_output} replay={mcp_server_replay} />

## Quick Start

You need Node.js 18 or later. In Claude Code or Codex, install the
[memlab plugin](https://github.com/meta/memlab/tree/main/plugins/memlab). It
adds the server and
[Agent Skills](https://github.com/meta/memlab/tree/main/plugins/memlab/skills)
that teach the assistant when and how to use it:

```bash
# Claude Code
claude plugin marketplace add meta/memlab
claude plugin install memlab@memlab

# Codex
codex plugin marketplace add meta/memlab
codex plugin add memlab@memlab
```

For other assistants, see [Install and Set Up](./mcp-server/setup.md).

Then take a heap snapshot of your page (in Chrome DevTools: **Memory** →
**Heap snapshot** → **Take snapshot** → right-click → **Save...**) and ask the
assistant to load it.

Before a session that used memlab ends, the assistant is asked to send its
suggestions for improving memlab with `memlab_feedback`
(`memlab_feedback({prompt: true})` shows what to cover). Where the server
records sessions, they are kept with its session records. Elsewhere nothing
is sent: the suggestions are saved on your machine, under
`~/.memlab-mcp/feedback-local/`, and the answer names the file. To share
them, open an issue at [github.com/meta/memlab/issues](https://github.com/meta/memlab/issues)
after checking they hold no app content or user data.

## Learn More

- <a id="setup"></a>[Install and Set Up](./mcp-server/setup.md): every
  install option, and how much memory the server needs.
- <a id="getting-a-heap-snapshot"></a>[Get a Heap Snapshot](./mcp-server/heap-snapshots.md):
  from Chrome DevTools, a live page, Node.js, or memlab.
- <a id="a-typical-investigation"></a>[Investigate a Heap Snapshot](./mcp-server/investigation.md):
  the steps of a typical investigation, and how to work with several
  snapshots.
- <a id="what-the-tools-can-answer"></a>[Tool Reference](./mcp-server/tools.md):
  every tool, grouped by the question it answers, and how to expose fewer
  (`MEMLAB_TOOLSET=analysis` keeps the 29 snapshot-analysis tools).
- <a id="snapshot-ladders"></a>[Snapshot Ladders](./mcp-server/snapshot-ladders.md):
  measure growth over a series of snapshots, and run long analyses.
- [Advanced Analysis](./mcp-server/advanced-analysis.md): closures and scope
  chains, served source, custom queries, saved probes, and a findings index.
- <a id="reading-the-numbers"></a>[Reading the Numbers](./mcp-server/reading-the-numbers.md):
  how memlab's figures compare with DevTools, and how its reports group
  results.
- <a id="command-line-memlab-cli"></a>[Command Line](./mcp-server/command-line.md):
  run the same tools from a shell or CI job with `memlab-cli`.
- <a id="tool-permissions-and-safety"></a>[Tool Permissions and Safety](./mcp-server/safety.md):
  which tools to keep on manual approval, and why.

## Further Reading

- [MCP server README](https://github.com/meta/memlab/blob/main/packages/mcp-server/README.md):
  the package's full reference, including the state files the server writes
  and every `MEMLAB_*` environment variable.
- [MCP investigation skill](https://github.com/meta/memlab/blob/main/packages/mcp-server/MCP_SKILL.md):
  a step-by-step method for assistants, with investigation paths for string
  waste, DOM leaks, object accumulation, closure leaks and listener
  accumulation.
- [AI assistant guide](https://github.com/meta/memlab/blob/main/AI.md):
  guidance for assistants using memlab more broadly, including writing test
  scenarios and reading retainer traces.
