# MemLab MCP Investigation Skill

This document provides a structured investigation methodology for AI coding
assistants using the MemLab MCP server to analyze JavaScript heap snapshots.
It teaches assistants how to systematically identify memory leaks, diagnose
retention patterns, and suggest fixes.

For MCP server setup and tool reference, see the
[MCP server README](./README.md). For general MemLab usage (test scenarios,
CLI, programmatic API), see the [AI Assistant Guide](../../AI.md).

This method is also packaged as the
[`memlab-analyze-heap-snapshot` Agent Skill](https://github.com/meta/memlab/tree/main/plugins/memlab/skills/memlab-analyze-heap-snapshot),
which Claude Code and Codex users get with the
[memlab plugin](https://github.com/meta/memlab/tree/main/plugins/memlab).

## Step 0: Obtain the Snapshot

`memlab_load_snapshot` takes a **local absolute path** to a `.heapsnapshot`
file (e.g. `/tmp/snapshot.heapsnapshot`). If only a gzipped copy exists
(`/tmp/snapshot.heapsnapshot.gz`), pass the path without `.gz` and the server
decompresses it. If the snapshot is on a remote server, download it first:

```bash
curl -o /tmp/snapshot.heapsnapshot <URL>
```

Then proceed to Step 1.

### Working with multiple snapshots

Pass `keep_previous: true` to `memlab_load_snapshot` to keep earlier snapshots
resident (for before/after diffing or app-to-app comparison). Each loaded
snapshot gets a **handle**; use `memlab_snapshots` to list them, switch the
active one (`action: "switch", handle: "..."`), or unload one to free memory
(`action: "unload"`). Node ids are only valid within the snapshot they came
from — switch to the right handle before reusing an id. Each resident snapshot
holds its full graph in memory, so watch the server's RSS for multi-GB heaps;
unload snapshots you're done with.

## Step 1: Load and Triage (topology first)

1. Call `memlab_load_snapshot` with the file path.
2. Read the quick diagnosis output carefully — it flags the highest-severity
   issues immediately.
3. Work through this checklist in order. Do not state a root cause ("X is the
   leak") until every box is ticked; until then you have leads.
   - [ ] **Shape:** `memlab_sweep` (with `paths` oldest first for a series),
     or `memlab_snapshot_summary` → `memlab_largest_objects` →
     `memlab_class_histogram`. `memlab_quick_diagnosis` returns the summary,
     largest objects, class histogram and duplicated strings in one call.
     Pass `exact_retained_size:true` only if the user explicitly wants exact
     per-class retained sizes; it can stall on very large heaps.
   - [ ] **Detached DOM** (browser): `memlab_detached_dom`, quoting its
     dominator-deduped figure.
   - [ ] **Duplicated strings:** `memlab_duplicated_strings`.
   - [ ] **Diff**, with two or more snapshots: `memlab_diff_snapshots`, read
     by bytes; note the measured heap delta.
4. Call `memlab_auto_investigate` for deep analysis — it finds the top retained
   objects, traces retainer chains with severity scoring
   (CRITICAL/HIGH/MEDIUM/LOW), identifies pinch points, detects unbounded
   caches, scans for pending Promises, summarizes object shape clusters, and
   extracts source file hints from retainer paths. It also **merges multi-path
   retention** (one subtree reached via several retainers is reported once, with
   correct — never >100% — combined retained size) and runs **framework
   detectors**: OpenTelemetry metric cardinality explosion, Relay store growth,
   suspended async-function frames, undici pool buffering, and
   AsyncLocalStorage/TCP context retention.
5. If you need more detail, call `memlab_check_health` for comprehensive
   prioritized triage.
6. Note the environment (Browser vs Node.js) from the output — this determines
   which tools are relevant.

**Three traps** when reading the triage output:
- **Nested largest objects.** Retained sizes include everything an object
  dominates, so a `memlab_largest_objects` row can sit inside another (marked
  `inside #k (NN%)`). Never add the rows up; size a group with one
  `memlab_what_if`.
- **Naive detached sum.** Summing retained sizes over detached nodes counts
  nested subtrees again and again. Never quote it; quote the dominator-deduped
  figure.
- **Count-ordered diff.** `memlab_diff_snapshots` orders rows by count change
  by default. Always read the byte leaders (`sort_by: "delta_bytes"`, or the
  top-byte-growth section) before naming the biggest grower.

**Parallel-safe tools:** After `memlab_load_snapshot`, all analysis tools are
read-only and can be called concurrently. Batch independent calls in a single
message for parallel execution. For example, call `memlab_quick_diagnosis` and
`memlab_auto_investigate` together to cut analysis time in half.

## Step 2: Choose an Investigation Path

Based on the triage results, follow the most relevant path below. You may need
to follow multiple paths if several issues are flagged.

### Path A: String Waste (duplicated/large strings)

Triggered when: triage shows high string duplication or strings consuming >30%
of heap.

1. `memlab_duplicated_strings` — identify top duplicated strings by total
   retained size and per-entry savings. Use `include_node_ids: true` only when
   you plan to follow up with `retainer_summary` (omitting node IDs saves tokens
   per entry).
2. `memlab_intern_opportunities` — **start here for interning**: groups
   duplicated strings by the property name and parent object shape that holds
   them, showing total savings per (property × shape) combination, split into
   within-load / co-retained / cross-load buckets with a **Dup ×** column
   (copies ÷ unique). Pass `summary_only: true` for a compact triage view
   (headline split + one-line verdict + ranked table only) when screening many
   snapshots. This replaces the manual workflow of duplicated_strings →
   retainer_summary → codebase grep.
3. `memlab_string_patterns` — group strings by prefix to find families (API
   responses, IDs, URLs)
4. `memlab_sliced_strings` — check if small substrings keep massive parent
   strings alive
5. For the top duplicated string: `memlab_retainer_summary` with
   `class_name: "string"` or use `node_ids` from the duplicated_strings output
   (with `include_node_ids: true`) to cluster retainer patterns. Use
   `compact: true` and `framework_filter: true` to reduce token usage.
6. Follow the dominant retainer chain to identify the code path creating
   duplicates

**Common fixes:**
- Duplicated short strings from JSON.parse() or API responses → string
  interning with a `Map<string, string>` pool at ingestion time
- SlicedStrings keeping large parents alive → copy the substring:
  `str.slice(start, end)` doesn't free the parent; use
  `Buffer.from(str).toString()` or concatenation to create an independent copy
- Large serialized payloads held in closures → release references after parsing

### Path B: DOM Leaks (browser snapshots only)

Triggered when: triage shows detached DOM elements.

1. `memlab_detached_dom` — find detached DOM elements still retained
2. `memlab_detached_dom` with `group_by: "retainer"` — group detached nodes by
   what's retaining them (answers "which component is leaking the most DOM?")
3. `memlab_detached_dom` with `group_by: "element"` — group by HTML tag to see
   distribution
4. `memlab_detached_dom` with `group_by: "testid"` — group by `data-testid`
   attribute (most useful for React apps)
5. Pick the top entry by retained size → `memlab_retainer_trace` with its
   node ID
6. If a closure appears in the retainer chain → `memlab_closure_inspection` on
   the closure node to see captured variables
7. `memlab_stale_collections` — find Map/Set/Array holding detached DOM
   references. Use `min_stale_count: 5` or `min_stale_retained_size: 10240` to
   filter trivially small stale collections.
8. `memlab_find_by_property` with `__reactFiber$` to find React components
   still referencing detached nodes

**Common fixes:**
- Missing `removeEventListener` in cleanup / `useEffect` return
- React refs not cleared on unmount
- Global event handlers capturing component scope
- Stale entries in a cache Map — use `WeakRef` or clear on unmount

### Path C: Object Accumulation / Unbounded Growth

Triggered when: triage shows classes with >10,000 instances or a single object
retaining >5% of heap.

1. `memlab_class_histogram` — see per-class instance counts and self sizes. It
   runs with `include_retained_size: false` by default (fast single O(N) pass,
   sorted by self size) — the safe default on large heaps. Only pass
   `include_retained_size: true` if the user EXPLICITLY asks for dominator-aware
   retained sizes; that path walks the dominator tree and can be slow or time
   out on very large heaps (deep PromiseReaction/Context chains). Use
   `suppress_suggestions: true` on repeat calls to save tokens.
2. `memlab_shape_histogram` — group generic `Object` instances by property
   structure to identify distinct record types (often reveals 3-5 distinct
   shapes behind millions of "Object" instances). Retained size per shape is a
   lower/upper-bound range by default; pass `exact_retained_size:true` (slow on
   huge heaps) for the exact dominator-deduped value.
3. `memlab_cache_analysis` — scan for unbounded Map/Set/Array caches with high
   entry counts and no eviction. Also detects ad-hoc TTL caches, configured
   caches, warm-on-boot caches, and globalThis registries. Use
   `detect_identical_entries: true` to flag caches with structurally identical
   entries (suggests caching once instead of per-key).
3b. `memlab_object_cost_breakdown` — when a cache uses more memory than
   expected, this tool shows the V8 overhead breakdown (object headers, heap
   numbers vs SMIs, collection storage) and compares to theoretical minimum
4. `memlab_pinch_points` — find small objects retaining disproportionately
   large subtrees (best candidates to free)
5. For the top anomalous class: `memlab_retainer_summary` with its class
   name — this samples instances and groups retainer chains by shape. Use
   `compact: true` for abbreviated paths and `framework_filter: true` to hide
   V8/Node.js internals (system / Context, PromiseReaction, module cache
   patterns). The tool uses early termination — if the first 5 samples all
   share the same pattern, it stops and reports high confidence.
6. If a single large retainer: `memlab_trace_dominators` to auto-walk the
   dominator tree from the top retainer to the actual data in one call
   (replaces 10+ sequential `get_references` calls)
7. `memlab_object_shape` on representative instances to understand
   structure — use `node_ids` parameter to batch-inspect multiple nodes in
   one call
8. For growth detection: `memlab_diff_snapshots` comparing a before and after
   snapshot

**Common fixes:**
- Unbounded cache → add LRU eviction or use `WeakMap`/`WeakSet`
- Event listener accumulation → ensure symmetric add/remove
- Module-level arrays that grow per-request (Node.js) → scope to request
  lifecycle

### Path D: Closure Leaks

Triggered when: large closures appear in retainer traces, or
`class_histogram` shows many closures.

1. `memlab_find_nodes_by_class` with class name of the closure's function
   name (if known)
2. `memlab_closure_inspection` on the closure node — shows captured variables
   and their sizes
3. Identify which captured variable is unexpectedly large
4. `memlab_retainer_trace` on the large captured variable to understand why
   it's retained

**Common fixes:**
- Closure captures entire object when only one property is needed →
  destructure before creating closure
- Timer callbacks (`setInterval`) not cleared → clear in cleanup
- Promise chains holding references to resolved data → let data flow through,
  don't capture in outer scope

### Path E: Global Variable Bloat

Triggered when: triage shows significant global variable retained size.

1. `memlab_global_variables` — list non-built-in globals by retained size
2. For top entries: `memlab_get_references` to see what they point to
3. `memlab_dominator_subtree` to understand total memory impact

**Common fixes:**
- Module caches growing without bounds → add eviction
- Debug/dev globals left in production → gate behind `__DEV__`
- Polyfill-installed globals → evaluate if still needed

### Path F: Subscription/Listener Accumulation

Triggered when: `auto_investigate` or `check_health` reports shapes with
callback/handler/listener + context properties in high counts.

1. `memlab_event_listener_leaks` — dedicated detector for EventEmitter-style
   accumulation. Scans for `_events`/`_listeners`/`eventMap` objects, flags
   arrays with >N entries, zombie listeners (context objects with no other
   referrers), and duplicate callbacks (mount/unmount leak pattern)
2. `memlab_shape_histogram` — get the full list of object shapes, sorted by
   retained size
3. For shapes matching listener patterns (e.g., `{callback, context, ctx}`):
   `memlab_retainer_summary` with `node_ids` from example nodes to trace
   retention
4. `memlab_referrer_summary` — group all referrers of a suspect object by edge
   name and source class, answering "how many things reference this, and via
   which edges?"
5. `memlab_find_by_property` with `property_name: "callback"` to find all
   objects with callback properties
6. Over a ladder, `memlab_collection_diff` finds a module-level Set/Map/Array
   of subscriber callbacks that grows, and names the class its closures
   capture (the data source each subscription pins) with a sample chain.

**Common fixes:**
- Signal/event subscriptions not unsubscribed on unmount → add cleanup in
  `useEffect` return or `componentWillUnmount`
- Observer pattern accumulating registrations → implement symmetric
  subscribe/unsubscribe
- EventEmitter `on()` without matching `off()` → ensure symmetric add/remove
  in lifecycle methods

### Path G: Repeated Error Accumulation

Triggered when: `auto_investigate` or `check_health` reports many identical
Error instances.

1. `memlab_get_node` on the example error node to see the full error object
2. `memlab_retainer_trace` to find where the errors are being created and
   retained
3. `memlab_find_by_property` with `property_name: "message"` and
   `property_value: "/ErrorMessageHere/"` (regex) to find all instances

**Common fixes:**
- Module being evaluated repeatedly and failing → fix the module or prevent
  re-evaluation
- Retry loops that never succeed → add max retry limits and exponential backoff
- Error objects stored in arrays/maps without bounds → add eviction or limit
  collection size

### Path H: Cardinality Explosion (metrics / cache keys / per-record fields)

Triggered when: `auto_investigate` reports an OpenTelemetry metric cardinality
pattern, or a shape's property has very high distinct-value count, or memory is
dominated by many small per-key entries.

1. `memlab_auto_investigate` — its "Known Leak Patterns" section flags OTel
   metric storage (`SyncMetricStorage` / `TemporalMetricProcessor` /
   `AttributeHashMap` with large `_valueMap`).
2. `memlab_property_distribution` — **the key tool**: for a class/shape and a
   property, reports value cardinality plus the top-K most frequent values.
   Use it on the offending metric attribute, cache key, or record field to
   confirm the explosion and see the offending values.
3. `memlab_search_strings` — regex over string nodes to find the serialized
   attribute keys (e.g. `/\[\["http.route","\/x\/[0-9a-f-]+"\]\]/`).

**Common fixes:**
- High-cardinality attribute used as a metric dimension → template/bucket it
  (`/artifact/:id` instead of `/artifact/<uuid>`), or add an allowed-attributes
  view so unbounded dimensions never enter the metric.
- Cache keyed by a unique-per-request value → key by the stable part, or add an
  LRU bound.

### Path I: Single-Snapshot Growth Guess (no baseline available)

Triggered when: you only have one snapshot and want to guess what is
accumulating before a second capture is available.

1. `memlab_growth_signals` — flags Maps/Sets keyed by timestamps or sequential
   integers (time-series / append-only logs) and large ever-growing Arrays.
   This is a heuristic; confirm with a later snapshot + `memlab_diff_snapshots`.

### Path J: Sequence / trend across 3+ snapshots

Triggered when: the question is "is anything growing unboundedly across N
captures?"

1. `memlab_sequence_analysis` with an ordered `paths` list — loads each snapshot
   transiently (does NOT change the active snapshot), reports each class's count
   at every step, and labels **"↑ every step" (leak signal)** vs **"grew net
   (noisy)"** (GC/navigation). Lists classes new since baseline. Prefer this over
   chaining `diff_snapshots` pairwise.
2. Load the last snapshot and localize with `cache_analysis` /
   `event_listener_leaks` / `event_registry` / `growth_signals`. Object ids
   match across captures only from the same isolate (one page or process, no
   reload or restart). For those, `memlab_diff_snapshots` matches objects by id
   and lists the ones allocated in between that are still alive; captures from
   different isolates can only be compared by class counts and sizes.
3. For a class that grows, `memlab_hypothesis({run_dir, class_name})` tests
   the usual holders at once (subscriber set, cache, update queue, detached
   DOM, closure over a component, timer/listener) and gives an example node
   id for the one that holds.
4. A leak no class row names (pending React updates are the usual one) shows
   under "Probe findings" in `memlab_react_update_queues` and in the leak
   report on the same rungs. Each row's fingerprint is its finding id: pass
   the printed `kind` + `keys` to `memlab_finding_index`, not a generic class.

### Path K: Browser — real leaks vs dev/extension artifacts

Triggered when: a browser snapshot shows a huge detached-DOM tree / retainer and
you must decide if it is production-relevant.

1. `memlab_dev_artifacts` — classifies large retainers as **production** vs
   **dev-only** (retained solely via `__REACT_DEVTOOLS_GLOBAL_HOOK__`,
   `__REDUX_DEVTOOLS_EXTENSION__`, `window.Debug`, …) and totals the bytes to
   exclude from headline leak numbers. `detached_dom` reports the dev-only share
   inline.
   The leak report, hunt report and round digest open with a "Dev-only share
   of growth" line; quote growth net of it, and replicate on a production-like
   build when it is over half.
2. `memlab_event_registry` — Backbone/observer per-model registries
   (`{"change:name":[{callback,context}], …}`): top event names by listener
   count, listeners-per-host distribution, and a structural-vs-leak verdict.

## eval / for_each calling conventions

`memlab_eval` and `memlab_for_each` run in a sandbox with strict conventions —
violating them yields opaque errors:

- **Assign output to `result`** — never `return` at the top level ("Illegal
  return statement").
- **Iterate all nodes with `snapshot.nodes.forEach(node => { … })`**, not
  `for...of` (`snapshot.nodes` is not for-of iterable). `node.references` /
  `node.referrers` ARE for-of iterable.
- **`retained_size` is unreliable inside eval** — it can read back ~0 for every
  node on some loads. Counts, property/edge walks, and string values are
  trustworthy; for authoritative retained sizes use the dedicated tools
  (`largest_objects`, `class_histogram`, `pinch_points`, `object_shape`).
- **`h` is `helpers`**, shorter to type, plus `h.retained(id)`, `h.closureVars(fn)`,
  `h.str(id)`, `h.moduleName(id)` and `h.strongPath(id)` (root path with no weak
  edge; null = only weakly reachable). `mode:"recipes"` shows them in use.
- **`ctx` persists across calls** on the same loaded snapshot (live values,
  dropped on unload): build an index once with `ctx.idx ??= new Map(...)`.
- **Two snapshots in one eval:** `compare_to: <handle|path>` binds `a` (active)
  and `b`; `h.match(nodeOfA)` finds its counterpart in `b` (ids differ per capture).
- **Limits (defaults):** `timeout_ms` scaled (60 s floor, ~1 s per 40k nodes),
  `max_nodes` 6 full passes (>= 20M), the server heap at 90% of its limit,
  `max_result_bytes` 8 KB. A stopped run returns `structuredContent.error =
  {kind: "timeout"|"max_nodes"|"memory", limit, elapsed_ms, nodes_visited,
  edges_visited, partial}` with the partial `result`, or as an error when
  nothing was assigned.
- **Minified names:** with the app's source maps on disk, `memlab_snapshots({source_map:
  "<dir|file.map|pattern with {file}>"})` makes allocation frames, retainer-trace closures and
  `helpers.sourceOf(...).original` show original names and lines.
- **Return rows as `{table: rows, total}`** to get one compact markdown table
  ("showing N of total", bounded by `max_result_bytes`) instead of indented JSON.
- Run `memlab_eval({mode:"describe_env"})` to print the in-scope globals, the
  IHeapNode/IHeapEdge API, and a runnable example before writing code.

```
const counts = {};
snapshot.nodes.forEach(node => { counts[node.type] = (counts[node.type] || 0) + 1; });
result = counts;
```

## Reliability on large browser heaps

Full-heap scan tools (`search_nodes`, `find_by_property`, `global_variables`,
and `eval`/`for_each` walks) are slow on multi-million-node browser snapshots.
They now take a `timeout_ms` budget and **return partial results instead of
hanging** the server. Prefer index-backed tools first (`diff_snapshots`,
`detached_dom`, `event_listener_leaks`, `cache_analysis`). `memlab_server_status`
returns instantly to confirm the server is responsive and to watch RSS. If the
server is genuinely wedged by a prior long/interrupted call, a fresh server
instance fully recovers it (restart and reload the snapshot).

A large snapshot parses for minutes. The server prints `still parsing <file>
(<size>): <n>s so far` every 10 s while it reads the file, and `prewarm: parsed
k/N` as parallel rung parses finish; only the graph build after the read is
silent. A parse that printed one of these recently is alive: wait for it (or
check `memlab_server_status`) instead of killing it.

## Step 3: Deep Dive

When you've identified a suspicious node or pattern, use these tools for
detailed investigation:

- `memlab_trace_dominators` — **start here**: auto-walk the dominator tree from
  a large retainer to the actual data in one call (replaces 10+ sequential
  `get_references` calls)
- `memlab_get_node` — full details for a specific node
- `memlab_get_references` / `memlab_get_referrers` — traverse the object graph
- `memlab_get_property` — step into a specific property by name
- `memlab_object_shape` — see all properties of an object (supports batch via
  `node_ids`)
- `memlab_retainer_trace` — shortest path from GC root (why is this alive?)
  over strong references only; `[weak]` / `[ephemeron key=@id]` mark the
  hops that keep nothing alive by themselves, and "retained only via ephemeron;
  key @id alive because:" means fix what holds the key, not the WeakMap
- `memlab_retainer_layers` — the counterfactual: every INDEPENDENT retaining edge,
  so you know whether cutting one actually frees the object or leaves it held by
  the others. Run it before writing a fix — `retainer_trace` shows one path, which
  is why stacked retainers look like a single one
- `memlab_dominator_subtree` — what would be freed if this node were collected
- `memlab_react_owners({node_id})` — which component (and which hook:
  `Component › hook #k (useState #n)`) owns one object, or which component
  rendered a DOM node
- `memlab_what_if({edge: "Holder @123 .field"})` — validate a root cause: the
  bytes freed if that ONE reference were cut, and whether it is the sole door
  or co-held (and by whom)
- `memlab_closure_inspection` — captured variables in a closure, OR (for a
  suspended generator/async frame) the `parameters_and_registers` slots with
  source variable names resolved where the value is also context-allocated
- `memlab_property_distribution` — value cardinality + top-K values for a
  property (cardinality-explosion diagnosis)
- `memlab_retainer_trace` with `expand: true` — show every node on the path
  (don't collapse internal runs) when the library/app boundary is hidden in the
  elided middle; the trace also highlights the first source-located app frame
- `memlab_eval` / `memlab_for_each` — custom analysis when built-in tools
  don't cover the query

## Step 4: Report Findings

Summarize your findings with:
1. **Root cause** — what is leaking/accumulating and why
2. **Impact** — how much memory is wasted (retained size)
3. **Retainer chain** — the path from GC root to the leaked objects
4. **Suggested fix** — specific code changes with rationale
5. **Verification** — how to confirm the fix works (re-take snapshot,
   `diff_snapshots`)

Every "X is the leak" claim needs a retainer path from a GC root and a byte
figure in the report; a claim without both stays an open, unverified lead:
list it under an Ignored heading as `ignored: unverified (no retainer path or
no bytes)`, which `memlab_coverage_check` keeps open. It never goes under "not
problems", which needs evidence that rules it out. The findings must agree
with the measured heap delta. Before
finalizing, run `memlab_report_lint` with the draft and the snapshot(s) to
confirm or refute each claim.

### Presenting retainer chains (analysis output AND diff summaries)

A retainer chain is the single most-quoted piece of a memory investigation, so
render it so a human can read it at a glance. **Always present it as a top-down
indented tree inside a fenced code block:** the GC root on top, and **each node
retained by the one directly above it** (one indent level = one hop further from
the GC root). `memlab_retainer_trace` (with `show_sizes`, the default) and
`memlab_auto_investigate` already emit exactly this shape — copy it straight
through into your report, PR description or commit message instead of
re-rendering it.

**Never mix `←` (retained-by) and `→` (references) arrows on the same line.**
That ambiguity — e.g. `<- defaultExport -> $3 (closure) -> system / Context` —
is the #1 reason traces become unreadable. Pick one direction and stick to it:
top→down means "retains".

```
@1 Window (native)  — 605 MB   ← GC root
  └─ .uploadManager → @5 UploadManager (object)  — 605 MB
     └─ .pending → @9 Map (object)  — 605 MB   (in-flight upload registry)
        └─ [entry] → @14 Promise (object)  — 602 MB
           └─ … 2 internal node(s) …
           └─ .n → @42 ArrayBuffer (object)  — 605 MB   ← retained object (upload payload)
```

The edge the parent holds each node through is embedded in the connector
(`└─ .prop →`, `└─ [2] →` for an array index). Annotate, don't re-flow: keep those
edge labels and the `— <bytes>` sizes from the tool output, and add a short
plain-English note in parentheses when a node's role isn't obvious
(`(in-flight upload registry)`). For very long chains, lean on the tool's own
elision (`… N internal node(s) …` / `max_depth` / `framework_filter: true`)
rather than inventing your own.

**Deep chains:** nested indentation gets too wide for a narrow terminal once a
trace is more than ~8 hops, so the tools automatically switch to a flat `↓`
ladder (constant left margin, `↓` connector = "retains") for long traces. Keep
that flat form when you quote it — don't re-indent a deep chain back into a tree.

```
@1 Window (native)  — 605 MB   ← GC root
  ↓ .uploadManager
@5 UploadManager (object)  — 605 MB
  ↓ .pending
@9 Map (object)  — 605 MB
  ↓ … 2 internal node(s) … .n
@42 ArrayBuffer (object)  — 605 MB   ← retained object
```

## Token Efficiency Tips

When analyzing large snapshots, use these options to reduce token usage:

- **`memlab_leak_report` / `memlab_hunt_report` with `sections: ["digest"]`**
  — one screen (verdicts, gates, dev-only share, probe findings, top 5 rows)
  that ends with the section names; ask for a section by name when it matters
- **Paged lists** — pass back the `page` token a page ends with instead of
  computing the next `offset`

- **`memlab_quick_diagnosis`** — replaces 4 separate tool calls (summary +
  objects + histogram + strings) with one combined call, saving ~2,000 tokens
  of repeated headers
- **`memlab_retainer_summary` with `compact: true`** (or `format: "compact"`) — abbreviates retainer
  paths using → arrows and short names, reducing path tokens by 50-70%
- **`memlab_trace_all` with `format: "compact"`** — one line per path cluster
  with its count and share, a shared head named (`= #1 for N hops`), no table
- **`memlab_retainer_summary` with `framework_filter: true`** — excludes
  V8/Node.js internals (system / Context, PromiseReaction, module cache chains)
  from paths, surfacing only application-level retention
- **`memlab_duplicated_strings`** — omits example node IDs by default. Pass
  `include_node_ids: true` only when you need IDs for follow-up with
  `retainer_summary`
- **`memlab_class_histogram` with `suppress_suggestions: true`** — omits
  "Suggested next steps" boilerplate on repeat calls. With retained sizes on,
  `% of heap` is each row's own share; rows overlap, so never add them up
- **Session output controls** — pass `quiet: true` to `memlab_load_snapshot`
  (or `memlab_snapshots`) to print the `> Snapshot: …` header once per snapshot
  instead of on every result, and `suppress_suggestions: true` to drop the
  "Suggested next steps" trailers across all tools. Both add up over a long
  (40+ call) investigation
- **Parallel calls** — after `memlab_load_snapshot`, all tools are read-only.
  Batch independent calls (e.g., `quick_diagnosis` + `auto_investigate`) in a
  single message for parallel execution

## Tool Selection Quick Reference

| I want to... | Use this tool |
|---|---|
| Start analysis | `memlab_load_snapshot` → `memlab_quick_diagnosis` + `memlab_auto_investigate` (call both in parallel) |
| Get combined overview in one call | `memlab_quick_diagnosis` (summary + objects + histogram + strings) |
| Trace from retainer to data (one call) | `memlab_trace_dominators` |
| Identify distinct record types | `memlab_shape_histogram` |
| Get detailed triage | `memlab_check_health` |
| Get overview | `memlab_snapshot_summary` (retained per type shown as a range by default; `exact_retained_size:true` for exact — may stall on huge heaps) or `memlab_reports` with `full_analysis` |
| Find what to free for max impact | `memlab_pinch_points` |
| Detect unbounded caches | `memlab_cache_analysis` |
| Find leaking DOM | `memlab_detached_dom` |
| Find duplicated strings | `memlab_duplicated_strings` → `memlab_string_patterns` |
| Find large objects | `memlab_largest_objects` |
| See per-class breakdown (counts + self size) | `memlab_class_histogram` (defaults to `include_retained_size:false`; set `true` only on explicit request — may be slow/time out on huge heaps) |
| Understand why object is alive | `memlab_retainer_trace` |
| See retention patterns across instances | `memlab_retainer_summary` (use `compact: true`, `framework_filter: true` for token savings) |
| Inspect multiple objects at once | `memlab_object_shape` with `node_ids` array |
| Inspect closure captures | `memlab_closure_inspection` |
| Find React component refs | `memlab_find_by_property` with `__reactFiber$` |
| Compare two snapshots | `memlab_diff_snapshots` |
| Find stale Map/Set entries | `memlab_stale_collections` (use `min_stale_count: 5` to filter noise) |
| Group detached DOM by component | `memlab_detached_dom` with `group_by: "retainer"` or `"testid"` |
| Find objects by property value | `memlab_find_by_property` with `property_value` (exact string or `/regex/`) |
| Find listener accumulation | `memlab_event_listener_leaks` (now with context distribution analysis) |
| Group array elements by property | `memlab_array_group_by` with `element_property` — eliminates common `eval` boilerplate |
| Find objects by shape and see property distribution | `memlab_find_by_shape` with `follow_property` |
| Trace retention by object shape (not class name) | `memlab_retainer_summary` with `shape: ["prop1", "prop2"]` |
| Find listener-orphaned objects | `memlab_stale_collections` with `detect_modes: ["listener_orphaned"]` |
| Filter closure variables by size | `memlab_closure_inspection` with `min_retained_size` and `max_variables` |
| Group referrers by edge/class | `memlab_referrer_summary` |
| Find repeated errors | `memlab_auto_investigate` or `memlab_check_health` |
| Detect AsyncLocalStorage/TCP leaks | `memlab_auto_investigate` (auto-detects TCP context retention patterns) |
| Detect OTel metric cardinality / Relay / suspended-async | `memlab_auto_investigate` (framework detectors in "Known Leak Patterns") |
| See a property's value cardinality + top values | `memlab_property_distribution` |
| Guess what's growing from one snapshot | `memlab_growth_signals` |
| Check if a snapshot will load before loading it | `memlab_snapshot_header` — reads node/edge counts without the dominator pass; when over the ceiling it reports the max-loadable file size for that app so you pick a smaller capture in one step |
| Keep multiple snapshots / switch between them | `memlab_load_snapshot` with `keep_previous: true`, then `memlab_snapshots` |
| Decode a numeric property by name | `memlab_get_value` with `node_id` + `property_name` |
| Expand a truncated retainer trace | `memlab_retainer_trace` with `expand: true` |
| Inspect a suspended generator/async frame | `memlab_closure_inspection` on the Generator node |
| Trim repeated header/suggestion tokens | `memlab_snapshots` (or `memlab_load_snapshot`) with `quiet: true` / `suppress_suggestions: true` |
| Trend across 3+ ordered snapshots | `memlab_sequence_analysis` with `paths: [...]` |
| Real leak vs DevTools artifact (browser) | `memlab_dev_artifacts` (also inline in `memlab_detached_dom`) |
| Per-model event registry breakdown | `memlab_event_registry` |
| Confirm server is responsive / check RSS | `memlab_server_status` |
| Learn the eval sandbox API | `memlab_eval` with `mode: "describe_env"` |
| Bound a slow full-heap scan | `search_nodes`/`find_by_property`/`global_variables` `timeout_ms` |
| Diff with friendly names / keep active snapshot | `memlab_diff_snapshots` `before`/`after`/`baseline`/`target`, `set_active:false` |
| See string interning savings | `memlab_duplicated_strings` (shows per-entry savings and total, plus app/framework actionability) |
| Detect ad-hoc object caches | `memlab_cache_analysis` with `detect_object_caches: true` (scans for {data, timestamp} shaped objects) |
| See memory fan-out at branches | `memlab_trace_dominators` with `show_siblings: true` |
| Compare shapes across nodes | `memlab_object_shape` with `node_ids` array (batch mode shows property overlap summary) |
| Check global pollution | `memlab_global_variables` |
| Custom query | `memlab_eval` (includes helpers: `groupReferrersByEdge`, `groupArrayElementsByProperty`, `isOrphaned`, `countUniqueTargets`) or `memlab_for_each` |

## CLI Equivalents (no MCP client)

Every tool has a command-line entry point: `memlab-cli call <tool> '<json>'`
runs the same tool in a fresh server, with the same arguments as JSON
(`memlab-cli schema <tool>` prints a tool's whole schema). Use it when the
host failed to attach the server, and say so in the report: a call with a
`run_dir` notes `backend: "cli"` in `<run_dir>/analysis_backend.json`. Each
row below shows a tool's required arguments; `memlab-cli serve --socket
<path>` keeps snapshots loaded between calls.

<!-- cli parity: generated by `npm run sync-catalog` in packages/mcp-server -->

| MCP tool | CLI equivalent |
| --- | --- |
| `memlab_ab_compare` | `memlab-cli call memlab_ab_compare '{}'` |
| `memlab_activity_report` | `memlab-cli call memlab_activity_report '{"run_dir":"<string>"}'` |
| `memlab_aggregate` | `memlab-cli call memlab_aggregate '{"group_by":"<string>"}'` |
| `memlab_allocation_sites` | `memlab-cli call memlab_allocation_sites '{}'` |
| `memlab_analysis_battery` | `memlab-cli call memlab_analysis_battery '{"run_dir":"<string>"}'` |
| `memlab_analyze_run` | `memlab-cli call memlab_analyze_run '{"run_json":"<string>"}'` |
| `memlab_anonymize_snapshot` | `memlab-cli call memlab_anonymize_snapshot '{"file_path":"<string>"}'` |
| `memlab_app_config` | `memlab-cli call memlab_app_config '{}'` |
| `memlab_app_heap` | `memlab-cli call memlab_app_heap '{}'` |
| `memlab_array_group_by` | `memlab-cli call memlab_array_group_by '{"node_id":<number>,"element_property":"<string>"}'` |
| `memlab_artifact_budget` | `memlab-cli call memlab_artifact_budget '{"target":"<string>"}'` |
| `memlab_async_census` | `memlab-cli call memlab_async_census '{}'` |
| `memlab_auto_investigate` | `memlab-cli call memlab_auto_investigate '{}'` |
| `memlab_batch` | `memlab-cli call memlab_batch '{}'` |
| `memlab_battery_status` | `memlab-cli call memlab_battery_status '{}'` |
| `memlab_blink_native_census` | `memlab-cli call memlab_blink_native_census '{}'` |
| `memlab_bound_evidence` | `memlab-cli call memlab_bound_evidence '{}'` |
| `memlab_bound_functions` | `memlab-cli call memlab_bound_functions '{}'` |
| `memlab_build_pair_compare` | `memlab-cli call memlab_build_pair_compare '{"dev_run_dir":"<string>","prod_run_dir":"<string>"}'` |
| `memlab_build_provenance` | `memlab-cli call memlab_build_provenance '{}'` |
| `memlab_cache_analysis` | `memlab-cli call memlab_cache_analysis '{}'` |
| `memlab_cache_inventory` | `memlab-cli call memlab_cache_inventory '{}'` |
| `memlab_cache_sole_retainer` | `memlab-cli call memlab_cache_sole_retainer '{}'` |
| `memlab_calibrate_judges` | `memlab-cli call memlab_calibrate_judges '{}'` |
| `memlab_capture` | `memlab-cli call memlab_capture '{}'` |
| `memlab_census` | `memlab-cli call memlab_census '{}'` |
| `memlab_census_diff` | `memlab-cli call memlab_census_diff '{}'` |
| `memlab_chain_walk` | `memlab-cli call memlab_chain_walk '{"start_id":<number>,"next_edges":[...]}'` |
| `memlab_check_health` | `memlab-cli call memlab_check_health '{}'` |
| `memlab_class_histogram` | `memlab-cli call memlab_class_histogram '{}'` |
| `memlab_closure_inspection` | `memlab-cli call memlab_closure_inspection '{"node_id":<number>}'` |
| `memlab_co_holders` | `memlab-cli call memlab_co_holders '{}'` |
| `memlab_code_diff` | `memlab-cli call memlab_code_diff '{"paths":[...]}'` |
| `memlab_cohort_owners` | `memlab-cli call memlab_cohort_owners '{}'` |
| `memlab_collection_census` | `memlab-cli call memlab_collection_census '{}'` |
| `memlab_collection_diff` | `memlab-cli call memlab_collection_diff '{}'` |
| `memlab_collection_trend` | `memlab-cli call memlab_collection_trend '{"locators":[...]}'` |
| `memlab_compare_rounds` | `memlab-cli call memlab_compare_rounds '{"run_dirs":[...]}'` |
| `memlab_console_retention` | `memlab-cli call memlab_console_retention '{}'` |
| `memlab_count_population` | `memlab-cli call memlab_count_population '{}'` |
| `memlab_counterevidence` | `memlab-cli call memlab_counterevidence '{}'` |
| `memlab_coverage_check` | `memlab-cli call memlab_coverage_check '{}'` |
| `memlab_dead_context_variables` | `memlab-cli call memlab_dead_context_variables '{}'` |
| `memlab_detached_dom` | `memlab-cli call memlab_detached_dom '{}'` |
| `memlab_dev_artifacts` | `memlab-cli call memlab_dev_artifacts '{}'` |
| `memlab_dev_subtracted_delta` | `memlab-cli call memlab_dev_subtracted_delta '{"baseline":"<string>","target":"<string>"}'` |
| `memlab_diagnostic_buffers` | `memlab-cli call memlab_diagnostic_buffers '{}'` |
| `memlab_diff_snapshots` | `memlab-cli call memlab_diff_snapshots '{}'` |
| `memlab_dom_audit` | `memlab-cli call memlab_dom_audit '{}'` |
| `memlab_dominator_attribution` | `memlab-cli call memlab_dominator_attribution '{"node_ids":[...]}'` |
| `memlab_dominator_chain` | `memlab-cli call memlab_dominator_chain '{"node_id":<number>}'` |
| `memlab_dominator_subtree` | `memlab-cli call memlab_dominator_subtree '{"node_id":<number>}'` |
| `memlab_drill_to_heavy_leaf` | `memlab-cli call memlab_drill_to_heavy_leaf '{"node_id":<number>}'` |
| `memlab_duplicate_objects` | `memlab-cli call memlab_duplicate_objects '{}'` |
| `memlab_duplicate_subscriptions` | `memlab-cli call memlab_duplicate_subscriptions '{}'` |
| `memlab_duplicated_strings` | `memlab-cli call memlab_duplicated_strings '{}'` |
| `memlab_element_census` | `memlab-cli call memlab_element_census '{}'` |
| `memlab_error_callsites` | `memlab-cli call memlab_error_callsites '{}'` |
| `memlab_eval` | `memlab-cli call memlab_eval '{}'` |
| `memlab_eval_across` | `memlab-cli call memlab_eval_across '{}'` |
| `memlab_event_listener_leaks` | `memlab-cli call memlab_event_listener_leaks '{}'` |
| `memlab_event_registry` | `memlab-cli call memlab_event_registry '{}'` |
| `memlab_explain_delta` | `memlab-cli call memlab_explain_delta '{}'` |
| `memlab_external_strings` | `memlab-cli call memlab_external_strings '{}'` |
| `memlab_feedback` | `memlab-cli call memlab_feedback '{}'` |
| `memlab_fiber_census` | `memlab-cli call memlab_fiber_census '{}'` |
| `memlab_field_fill` | `memlab-cli call memlab_field_fill '{}'` |
| `memlab_field_release_impact` | `memlab-cli call memlab_field_release_impact '{"property":"<string>"}'` |
| `memlab_find_by_property` | `memlab-cli call memlab_find_by_property '{"property_name":"<string>"}'` |
| `memlab_find_by_shape` | `memlab-cli call memlab_find_by_shape '{}'` |
| `memlab_find_nodes_by_class` | `memlab-cli call memlab_find_nodes_by_class '{}'` |
| `memlab_finding_index` | `memlab-cli call memlab_finding_index '{"action":"<string>"}'` |
| `memlab_finding_note` | `memlab-cli call memlab_finding_note '{"run_dir":"<string>","fingerprint":"<string>"}'` |
| `memlab_finished_state` | `memlab-cli call memlab_finished_state '{}'` |
| `memlab_fix_knowledge_check` | `memlab-cli call memlab_fix_knowledge_check '{"action":"<string>"}'` |
| `memlab_for_each` | `memlab-cli call memlab_for_each '{"filter_code":"<string>"}'` |
| `memlab_framework_buffers` | `memlab-cli call memlab_framework_buffers '{}'` |
| `memlab_gate_fingerprint` | `memlab-cli call memlab_gate_fingerprint '{"compare":"<string>"}'` |
| `memlab_get_node` | `memlab-cli call memlab_get_node '{"node_id":<number>}'` |
| `memlab_get_property` | `memlab-cli call memlab_get_property '{"node_id":<number>,"property_name":"<string>"}'` |
| `memlab_get_references` | `memlab-cli call memlab_get_references '{"node_id":<number>}'` |
| `memlab_get_referrers` | `memlab-cli call memlab_get_referrers '{"node_id":<number>}'` |
| `memlab_get_string` | `memlab-cli call memlab_get_string '{"node_id":<number>}'` |
| `memlab_get_value` | `memlab-cli call memlab_get_value '{"node_id":<number>}'` |
| `memlab_global_variables` | `memlab-cli call memlab_global_variables '{}'` |
| `memlab_growth_atlas` | `memlab-cli call memlab_growth_atlas '{}'` |
| `memlab_growth_check` | `memlab-cli call memlab_growth_check '{"node_id":<number>}'` |
| `memlab_growth_cohort` | `memlab-cli call memlab_growth_cohort '{}'` |
| `memlab_growth_signals` | `memlab-cli call memlab_growth_signals '{}'` |
| `memlab_hunt_report` | `memlab-cli call memlab_hunt_report '{"run_json":"<string>"}'` |
| `memlab_hypothesis` | `memlab-cli call memlab_hypothesis '{}'` |
| `memlab_hypothesis_sweep` | `memlab-cli call memlab_hypothesis_sweep '{"run_dir":"<string>"}'` |
| `memlab_id_space_audit` | `memlab-cli call memlab_id_space_audit '{}'` |
| `memlab_identify` | `memlab-cli call memlab_identify '{}'` |
| `memlab_identity_diff` | `memlab-cli call memlab_identity_diff '{"before_handle":"<string>","after_handle":"<string>"}'` |
| `memlab_intern_opportunities` | `memlab-cli call memlab_intern_opportunities '{}'` |
| `memlab_island_doors` | `memlab-cli call memlab_island_doors '{}'` |
| `memlab_job_status` | `memlab-cli call memlab_job_status '{}'` |
| `memlab_judges` | `memlab-cli call memlab_judges '{"run_dir":"<string>"}'` |
| `memlab_ladder` | `memlab-cli call memlab_ladder '{"action":"<string>"}'` |
| `memlab_ladder_probe` | `memlab-cli call memlab_ladder_probe '{}'` |
| `memlab_largest_objects` | `memlab-cli call memlab_largest_objects '{}'` |
| `memlab_leak_report` | `memlab-cli call memlab_leak_report '{}'` |
| `memlab_live_eval` | `memlab-cli call memlab_live_eval '{"code":"<string>"}'` |
| `memlab_load_snapshot` | `memlab-cli call memlab_load_snapshot '{"file_path":"<string>"}'` |
| `memlab_map_entries` | `memlab-cli call memlab_map_entries '{"node_id":<number>}'` |
| `memlab_match_object` | `memlab-cli call memlab_match_object '{"node_id":<number>,"target_handle":"<string>"}'` |
| `memlab_memory_partition` | `memlab-cli call memlab_memory_partition '{}'` |
| `memlab_metric` | `memlab-cli call memlab_metric '{}'` |
| `memlab_model_census` | `memlab-cli call memlab_model_census '{}'` |
| `memlab_model_duplicates` | `memlab-cli call memlab_model_duplicates '{"identity_path":"<string>"}'` |
| `memlab_module_attribution` | `memlab-cli call memlab_module_attribution '{}'` |
| `memlab_module_present` | `memlab-cli call memlab_module_present '{"names":[...]}'` |
| `memlab_module_source` | `memlab-cli call memlab_module_source '{"module":"<string>"}'` |
| `memlab_native_contexts` | `memlab-cli call memlab_native_contexts '{}'` |
| `memlab_native_pin_cost` | `memlab-cli call memlab_native_pin_cost '{}'` |
| `memlab_next_measurement` | `memlab-cli call memlab_next_measurement '{}'` |
| `memlab_node_server` | `memlab-cli call memlab_node_server '{}'` |
| `memlab_object_cost_breakdown` | `memlab-cli call memlab_object_cost_breakdown '{}'` |
| `memlab_object_shape` | `memlab-cli call memlab_object_shape '{}'` |
| `memlab_object_urls` | `memlab-cli call memlab_object_urls '{}'` |
| `memlab_observer_census` | `memlab-cli call memlab_observer_census '{}'` |
| `memlab_overlap_matrix` | `memlab-cli call memlab_overlap_matrix '{"classes":[...]}'` |
| `memlab_path_tree` | `memlab-cli call memlab_path_tree '{}'` |
| `memlab_pending_promises` | `memlab-cli call memlab_pending_promises '{}'` |
| `memlab_persistent_structures` | `memlab-cli call memlab_persistent_structures '{}'` |
| `memlab_pinch_points` | `memlab-cli call memlab_pinch_points '{}'` |
| `memlab_population_diff` | `memlab-cli call memlab_population_diff '{"baseline_handle":"<string>","population":"<string>"}'` |
| `memlab_population_vs_owners` | `memlab-cli call memlab_population_vs_owners '{}'` |
| `memlab_positive_controls` | `memlab-cli call memlab_positive_controls '{"run_dir":"<string>"}'` |
| `memlab_probes` | `memlab-cli call memlab_probes '{}'` |
| `memlab_property_distribution` | `memlab-cli call memlab_property_distribution '{"property":"<string>"}'` |
| `memlab_property_names` | `memlab-cli call memlab_property_names '{}'` |
| `memlab_prune_run` | `memlab-cli call memlab_prune_run '{"run_dir":"<string>"}'` |
| `memlab_query_objects` | `memlab-cli call memlab_query_objects '{}'` |
| `memlab_quick_diagnosis` | `memlab-cli call memlab_quick_diagnosis '{}'` |
| `memlab_rate_model` | `memlab-cli call memlab_rate_model '{"values":[...]}'` |
| `memlab_rate_table` | `memlab-cli call memlab_rate_table '{"run_dirs":[...],"metric":"<string>"}'` |
| `memlab_react_owners` | `memlab-cli call memlab_react_owners '{}'` |
| `memlab_react_stale_refs` | `memlab-cli call memlab_react_stale_refs '{}'` |
| `memlab_react_update_queues` | `memlab-cli call memlab_react_update_queues '{}'` |
| `memlab_realm_duplication` | `memlab-cli call memlab_realm_duplication '{"paths":[...]}'` |
| `memlab_realm_summary` | `memlab-cli call memlab_realm_summary '{"paths":[...]}'` |
| `memlab_referrer_summary` | `memlab-cli call memlab_referrer_summary '{"node_id":<number>}'` |
| `memlab_rendered_text_audit` | `memlab-cli call memlab_rendered_text_audit '{}'` |
| `memlab_replicate` | `memlab-cli call memlab_replicate '{"runs":[...]}'` |
| `memlab_report_lint` | `memlab-cli call memlab_report_lint '{}'` |
| `memlab_reports` | `memlab-cli call memlab_reports '{}'` |
| `memlab_residual` | `memlab-cli call memlab_residual '{"explained":[...]}'` |
| `memlab_retained_by` | `memlab-cli call memlab_retained_by '{}'` |
| `memlab_retained_errors` | `memlab-cli call memlab_retained_errors '{}'` |
| `memlab_retainer_diff` | `memlab-cli call memlab_retainer_diff '{"before_handle":"<string>","after_handle":"<string>"}'` |
| `memlab_retainer_layers` | `memlab-cli call memlab_retainer_layers '{"node_id":<number>}'` |
| `memlab_retainer_summary` | `memlab-cli call memlab_retainer_summary '{}'` |
| `memlab_retainer_trace` | `memlab-cli call memlab_retainer_trace '{"node_id":<number>}'` |
| `memlab_retention_windows` | `memlab-cli call memlab_retention_windows '{}'` |
| `memlab_retry_loops` | `memlab-cli call memlab_retry_loops '{}'` |
| `memlab_round_audit` | `memlab-cli call memlab_round_audit '{"run_dir":"<string>"}'` |
| `memlab_round_digest` | `memlab-cli call memlab_round_digest '{}'` |
| `memlab_scope_chains` | `memlab-cli call memlab_scope_chains '{}'` |
| `memlab_script_census` | `memlab-cli call memlab_script_census '{}'` |
| `memlab_search_nodes` | `memlab-cli call memlab_search_nodes '{}'` |
| `memlab_search_strings` | `memlab-cli call memlab_search_strings '{"pattern":"<string>"}'` |
| `memlab_sequence_analysis` | `memlab-cli call memlab_sequence_analysis '{}'` |
| `memlab_server_status` | `memlab-cli call memlab_server_status '{}'` |
| `memlab_settle_check` | `memlab-cli call memlab_settle_check '{}'` |
| `memlab_shape_census_diff` | `memlab-cli call memlab_shape_census_diff '{}'` |
| `memlab_shape_histogram` | `memlab-cli call memlab_shape_histogram '{}'` |
| `memlab_sliced_strings` | `memlab-cli call memlab_sliced_strings '{}'` |
| `memlab_snapshot_budget_planner` | `memlab-cli call memlab_snapshot_budget_planner '{"paths":[...]}'` |
| `memlab_snapshot_header` | `memlab-cli call memlab_snapshot_header '{}'` |
| `memlab_snapshot_summary` | `memlab-cli call memlab_snapshot_summary '{}'` |
| `memlab_snapshots` | `memlab-cli call memlab_snapshots '{}'` |
| `memlab_source_for_finding` | `memlab-cli call memlab_source_for_finding '{}'` |
| `memlab_source_for_node` | `memlab-cli call memlab_source_for_node '{"node_ids":[...]}'` |
| `memlab_sparse_elements` | `memlab-cli call memlab_sparse_elements '{}'` |
| `memlab_stale_collections` | `memlab-cli call memlab_stale_collections '{}'` |
| `memlab_stale_context_snapshots` | `memlab-cli call memlab_stale_context_snapshots '{}'` |
| `memlab_stale_refs` | `memlab-cli call memlab_stale_refs '{}'` |
| `memlab_start_job` | `memlab-cli call memlab_start_job '{"tool":"<string>"}'` |
| `memlab_string_patterns` | `memlab-cli call memlab_string_patterns '{}'` |
| `memlab_string_prefix_census` | `memlab-cli call memlab_string_prefix_census '{"prefixes":[...]}'` |
| `memlab_sweep` | `memlab-cli call memlab_sweep '{}'` |
| `memlab_sweep_digest` | `memlab-cli call memlab_sweep_digest '{"run_dirs":[...]}'` |
| `memlab_switch_matrix` | `memlab-cli call memlab_switch_matrix '{"arms":[...]}'` |
| `memlab_synthetic_controls` | `memlab-cli call memlab_synthetic_controls '{"run_dir":"<string>"}'` |
| `memlab_timers` | `memlab-cli call memlab_timers '{}'` |
| `memlab_tools` | `memlab-cli call memlab_tools '{}'` |
| `memlab_trace_all` | `memlab-cli call memlab_trace_all '{}'` |
| `memlab_trace_dominators` | `memlab-cli call memlab_trace_dominators '{"node_id":<number>}'` |
| `memlab_unit_cost` | `memlab-cli call memlab_unit_cost '{}'` |
| `memlab_validate_finding` | `memlab-cli call memlab_validate_finding '{}'` |
| `memlab_verdict_table` | `memlab-cli call memlab_verdict_table '{}'` |
| `memlab_verify_fix` | `memlab-cli call memlab_verify_fix '{"metric_kind":"<string>","locator":"<string>","before_paths":[...],"after_paths":[...],"cycles":<number>}'` |
| `memlab_weakmap_entries` | `memlab-cli call memlab_weakmap_entries '{"node_id":<number>}'` |
| `memlab_weakref_census` | `memlab-cli call memlab_weakref_census '{}'` |
| `memlab_what_if` | `memlab-cli call memlab_what_if '{}'` |

<!-- end of cli parity -->
