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
import {z} from 'zod';
import {
  codeToolsAreDisabled,
  enableToolsets,
  hiddenTools,
  selectedToolsets,
} from '../toolsets.js';
import {getRegisteredTool, listToolNames} from '../tool-registry.js';
import {paramInfo} from '../param-messages.js';
import {
  errorResult,
  formatNumber,
  makeNamePatternTest,
  markdownTable,
  textResult,
  toolResult,
} from '../utils.js';

/**
 * The tool list, grouped by the QUESTION each tool answers.
 *
 * Why a hand-written index rather than a generated list of names and
 * descriptions: an agent picks a tool by matching its goal to a question, not by
 * reading 69 descriptions. Measured on one long investigation, 28 of the shipped
 * tools were used and 41 never were — including several that would have answered
 * the question at hand in one call (`app_heap` reframed the entire heap on the
 * last day of a week-long hunt; `hypothesis` and `dominator_chain` were never
 * reached at all). Under deferred tool loading the problem is structural: a
 * client sees only the names whose schemas it has already fetched, so it cannot
 * browse what it does not know to ask for.
 *
 * Entries are (tool, one-line "use it when"). The ORDER inside a group is the
 * order to try them in.
 */
interface Group {
  /** Toolset key for `MEMLAB_TOOLSETS` and `memlab_tools({enable})`. */
  key: string;
  question: string;
  tools: Array<[name: string, when: string]>;
}

const GROUPS: Group[] = [
  {
    key: 'composition',
    question: 'What is this heap actually made of?',
    tools: [
      [
        'memlab_script_census',
        'How much of the heap is retained JS SOURCE TEXT — and whether the same bundle is retained twice.',
      ],
      [
        'memlab_property_names',
        'Which property names exist at all; the cheapest way to confirm a field is present before probing for it.',
      ],
      [
        'memlab_async_census',
        'Pending async work: scheduler task queues (live vs cancelled), timer closures, unsettled Promises.',
      ],
      [
        'memlab_pending_promises',
        'Unsettled Promises ranked by reaction-chain length, tracked across a ladder by id or owner path — one never-settling promise gaining `.then`s per cycle — with the Blink task-attribution / soft-navigation memory each reaction keeps alive. With `run_dir`, the settle rung is a final column and each grower reads HELD or DRAINED. `group_by: "chain"` collapses linked pending promises into chains (root owner, head handler, depth per rung) and flags a chain that deepens (or whose reaction-chain length grows at a flat depth) and survives settle — the recursive retry-loop pattern. Every view prints the reaction-chain length of each root (`1 (chain 2,232)`: reactions reached through derived promises and promises a handler keeps in scope) and flags a root still pending at settle with a chain above the baseline rung (before the run.json fault window).',
      ],
      [
        'memlab_retry_loops',
        'Pending retry / poll / backoff loops that a promise or timer count reads as 1: a pending promise root whose handler is named like a loop or keeps an attempt counter (with the chain of parked attempts behind it), and a pending timer whose captured callback source schedules itself or that is named like a loop (when the source cannot be read, a callback that reaches itself through its scope is `unconfirmed`: a one-shot callback another closure captures reads the same). Per loop: owner, attempt counter (numeric when captured), chain length per rung, and whether it is still pending at settle.',
      ],
      [
        'memlab_sweep',
        'Every first-pass lead in ONE call after loading: a deduped detached-DOM headline, top retained with holder, dead collections, string families, flagged framework buffers, diagnostic buffers, finished state still holding buffers, React state holding dead UI, React list composition, largest class by holder, shape clusters by what cutting every instance frees, async/Node flags, class byte deltas and ladder growth with 2+ snapshots, and a ready-to-paste memlab_residual call. `detail: "rows"` prints one verdict row per finding, without the prose.',
      ],
      [
        'memlab_app_heap',
        'START HERE on an unfamiliar app: splits the heap into application data vs bundle source vs V8 machinery vs other realms (extensions, frames). On one app this showed ~55% of the heap was JS bundle source, which reframed every number that followed.',
      ],
      [
        'memlab_memory_partition',
        '"What is using the memory?" in one exclusive table: framework families (React, collections, telemetry records, module system, memo caches, Wasm), DOM/Blink sub-families, and the rest by the module or global on its shortest path. Works minified.',
      ],
      [
        'memlab_path_tree',
        'WHERE the memory sits, as a tree: shortest-path subtrees with byte sums (they partition the heap, so shared caches show their real size), expanded wherever a branch is big.',
      ],
      [
        'memlab_model_census',
        'What ONE loaded record costs, per model type in Backbone-style collections: fields, V8 property store, arrays held, retained per record, plus each `_index` dictionary. Works minified.',
      ],
      [
        'memlab_timers',
        'Pending scheduler tasks grouped by the real callback and the payload it captures — a timer per record keeps the record alive for its whole delay.',
      ],
      [
        'memlab_framework_buffers',
        'The recurring framework buffers in one call: log arrays, module timing records, lazy-loader registry, scheduler queue, registry tables, giant objects, plus app-specific buffers from a probe file.',
      ],
      [
        'memlab_diagnostic_buffers',
        "The app's own instrumentation, which reads as 'bounded': error histories grouped by exact message+stack with what a dedupe frees, the Performance timeline by entry type (resource timing above the default 250), and telemetry queues; per rung with `paths`. Isolated-world buffers are left out.",
      ],
      [
        'memlab_capture',
        'Take fresh snapshots of a live page AND its dedicated workers (a page snapshot never contains them). Skips threads blocked in Atomics.wait instead of hanging.',
      ],
      [
        'memlab_live_eval',
        'Evaluate one expression in the live page and return its JSON value, with a deadline; side-effect-free expressions only unless allowed. Checks a snapshot hypothesis against the running app.',
      ],
      [
        'memlab_native_contexts',
        'Split ONE snapshot by realm (page, iframes, extension worlds, detached windows, Node `vm` contexts): bytes each NativeContext owns alone, shared bytes, unattributed bytes, and the largest classes in any of them.',
      ],
      [
        'memlab_node_server',
        'Node.js server heaps: `require.cache` entries ranked by what their exports retain, IncomingMessage / ServerResponse / Socket / Timeout counts with lifecycle flags, and the sockets and timers carrying AsyncLocalStorage request stores, with their routes; who strongly holds each extra `vm` realm (Map and key), and chunks loaded but never evaluated.',
      ],
      [
        'memlab_realm_summary',
        'Page + worker snapshots side by side: app / bundle / code per realm, with shared Wasm modules and SharedArrayBuffers counted once.',
      ],
      [
        'memlab_co_holders',
        'Clusters of Maps/Sets/Arrays holding the same objects, with bytes freed by cutting one holder vs all of them.',
      ],
      [
        'memlab_realm_duplication',
        'Modules loaded in more than one realm (page + workers), with state bytes per realm and the duplicated total.',
      ],
      [
        'memlab_quick_diagnosis',
        'One call for summary + biggest objects + class histogram + duplicated strings + string families (≥1 MB). `detail: "rows"` prints one verdict row per finding, without the prose.',
      ],
      [
        'memlab_snapshot_summary',
        'Node/edge counts, totals and the standard statistics split (V8 heap: code, strings, JS arrays, system; native: typed arrays), including native memory with no node (`extra_native_bytes`).',
      ],
      [
        'memlab_class_histogram',
        'Counts and sizes per class; `name_pattern` answers "is class X present?" in one row.',
      ],
      [
        'memlab_largest_objects',
        "The single biggest retainers, ranked. A row inside another row's subtree reads `inside #k (NN%)`: count it once.",
      ],
      [
        'memlab_shape_histogram',
        'Groups plain objects by their property set — finds record types the class name hides behind `Object`.',
      ],
      [
        'memlab_identify',
        'Name a minified structure from its property shape — listener record, LRU node, React update record, undo entry.',
      ],
      [
        'memlab_object_cost_breakdown',
        'Where one class’s bytes actually go (self vs properties vs elements).',
      ],
      [
        'memlab_what_if',
        'If this set were freed, how many bytes actually come back — dominator-deduped, no double counting. Select by ids, class, typename, shape, or `scope_of` (every context of one function scope, a whole scope chain). When the cut frees little, names the co-holders and sizes the joint cut. `edge` cuts ONE reference instead: what it frees, and whether it is the sole door or co-held.',
      ],
      [
        'memlab_residual',
        'Cut every explained finding at once and census what is still reachable: bytes each cut frees alone and together (with overlap), top remaining dominators, holder `Class.edge` groups, heap-number holders, arrays over 100 KB. Finds the long tail after the big items.',
      ],
      [
        'memlab_trace_all',
        'Retainer-trace an ENTIRE population and cluster the paths server-side — finds the minority path a 10-instance sample cannot. Clusters past `limit` are listed one line each, as path shapes. The retainer survey: `sample_target: 200, sample_order: "newest"` clusters the paths of the 200 newest instances (`n` is read as `sample_target`).',
      ],
      [
        'memlab_retainer_diff',
        'Did the population grow along the same retention path, or did a NEW owner appear? The question a count diff cannot answer.',
      ],
      [
        'memlab_identity_diff',
        'Same objects, or just the same count? Matches a population across two captures by CONTENT — churn and retention need different fixes.',
      ],
      [
        'memlab_next_measurement',
        'What the loaded snapshots cannot support, and which capture would fix it. Run it before writing a conclusion.',
      ],
      [
        'memlab_coverage_check',
        'Before the final report: the leads tools surfaced this session that the draft never names, largest first, and not_problems whose "bounded"/"expected" reason the lead contradicts. A not_problem citing a leak-gate FAIL (`not_problem: FAIL <class>: <reason>`) closes its lead, and so does `ignored: <reason>` under an Ignored heading, except `ignored: unverified …` (a leak claim with no retainer path or no byte figure): that lead stays open and is listed as unverified, even when another item also mentions it. A lead named only in such a line\'s reason ("maybe held via X") is not that line\'s.',
      ],
      [
        'memlab_app_config',
        'Read the feature flags the app was actually running with, out of the capture — "was the fix even enabled here?" without circular inference.',
      ],
      [
        'memlab_gate_fingerprint',
        'Which experiment ARM a capture is in, when the gate is server-side-scoped and `memlab_app_config` has no flag to read — reads the arm from a population the other arm does not build.',
      ],
      [
        'memlab_metric',
        'Record a measurement under a name and keep it ACROSS sessions — the only way a number measured today survives to be compared next week.',
      ],
      [
        'memlab_unit_cost',
        'Retained bytes per instance, AVERAGE and MARGINAL — the number a cap, an LRU size or an eviction policy is sized against.',
      ],
      [
        'memlab_snapshot_budget_planner',
        'Which rungs of a ladder fit in memory at once, and which to probe transiently — answers "can I afford the MARGINAL unit cost?" before an analysis discovers the ceiling by hitting it.',
      ],
      [
        'memlab_island_doors',
        'List EVERY production-reachable reference into a detached island, not just the shortest one — a fix that closes one of several holders reclaims nothing. `top_islands: N` finds the N largest detached islands itself, with the doors into each and no detached-DOM census, so it answers on heaps where `memlab_detached_dom` runs out of time.',
      ],
      [
        'memlab_build_provenance',
        'Assert the snapshot came from a build that actually contains the change, before reading any before/after number — "the fix does not work" and "the fix was never built" otherwise look identical.',
      ],
      [
        'memlab_console_retention',
        'Report what an attached DevTools console is keeping alive, and whether a given object depends on it — console-held roots are real GC roots in the capture that do not exist in production.',
      ],
      [
        'memlab_count_population',
        'Count one population by class, by shape AND by closure-captured variable, and flag when the methods disagree — a method that cannot reach a population returns the same 0 as a population that is absent.',
      ],
      [
        'memlab_drill_to_heavy_leaf',
        'Follow a big retained size DOWN to the object actually holding it in ONE call, instead of walking dominator_subtree hop by hop — stops at the leaf or the branch point where the weight splits.',
      ],
      [
        'memlab_overlap_matrix',
        'Do these classes retain the SAME bytes? Use it before adding two per-class retained sizes together — classes on one retention chain share bytes and the sum double-counts them.',
      ],
    ],
  },
  {
    key: 'growth',
    question: 'Is anything growing — and is it a leak?',
    tools: [
      [
        'memlab_verdict_table',
        'START HERE on a ladder: one verdict row per candidate population (the top growing classes, collections, detached DOM element types, pending-promise chains, listener groups and React update queues, plus the smaller rows whose Shape could pass the gate; the rows cut are counted), with counts per rung and at settle, the Shape, the last-interval Δ, the settle residual, the owner on the production path once every dev edge is cut (or dev-only), the artifact class, the known family and its verdict, and the leak gate (`Validate`: PASS, or FAIL with the class to report the row as and its first reason; aggregate engine classes fail). The same rows as JSON in `structuredContent.rows`.',
      ],
      [
        'memlab_ladder_probe',
        'ONE numeric probe across an ordered ladder, with the per-cycle rate and a linear fit — the cheapest way to test a metric, since each rung loads once for all probes. A metric given as `{code, expect}` (flat, bounded, grows, absent, present) is a hypothesis: a PASS / FAIL / INCONCLUSIVE table opens the report.',
      ],
      [
        'memlab_bound_evidence',
        'Is the app bounding this collection? A pending per-entry expiry / cleanup timer (its callback holds one of the entries; with its delay), a `max` / `limit` / `capacity` field of its owner at or above its size (a scope constant only when its name names the collection; a characters / bytes cap of what it keeps, in its unit, not a per-item limit), or an LRU shape: `bounded-by-time`, `bounded-by-cap`, `no-bound-found`, or `numbers not captured` when the capture has no numeric values.',
      ],
      [
        'memlab_rate_model',
        'Unbounded leak, or a working set whose size is just rate x window? Fits a line AND a saturating curve to one series and reports which the data supports, plus the implied plateau.',
      ],
      [
        'memlab_build_pair_compare',
        'A dev-build round and a production-build round of the same combo, lined up per population by property set and unmangled class: dev-only, production-real, production-saturating or production-only, and how much of the dev heap growth a production build keeps.',
      ],
      [
        'memlab_code_diff',
        'Did a build change make functions BIGGER, or did V8 just compile more of them in this capture? Per-function bytecode A/B joined by name + script: same-function growth (components vs others), compile-state flips, and unmatched functions, with the net code delta split between them.',
      ],
      [
        'memlab_compare_rounds',
        'Compare N rounds of a sweep: rates that land on a WHOLE NUMBER per cycle or per landed step, with the step they match (a mechanism, not a trend), and populations that grew while app_delta was negative (invisible to the aggregate ladder). Takes round names from the shared round index too.',
      ],
      [
        'memlab_field_release_impact',
        'If a fix nulls this property, how many bytes come back — and is it the only reference? The question every memory fix asks, in the form fixes actually take.',
      ],
      [
        'memlab_analysis_battery',
        "Run a whole round's analysis in one call, write per-tool detail to disk, return only a digest — the way to read a multi-round sweep without spending a context window on it. With `async: true` it runs in a child server process, so the server stays responsive.",
      ],
      [
        'memlab_retention_windows',
        "What windows could BOUND this population — timeouts, TTLs, cleanup intervals? Run it before calling any growth unbounded: a ladder shorter than the app's window cannot tell a leak from a working set.",
      ],
      [
        'memlab_prune_run',
        'Reclaim the disk a round occupies by gzipping its rungs (still analysable) or deleting them. A sweep is tens of GB.',
      ],
      [
        'memlab_battery_status',
        'Wait on a `memlab_analysis_battery({async: true})` run (`wait_ms`, up to 90 s) and collect its report when it finishes. While it runs, the reply quotes the digest of the steps already done; `battery.partial.json` holds the same, and `battery.done.json` is written last.',
      ],
      [
        'memlab_start_job',
        'Run ANY tool in the background and get a job id at once — for ladder tools that would outlive the client tool timeout.',
      ],
      [
        'memlab_positive_controls',
        "Measure the round's declared positive controls — known accumulators — so a flat result can be trusted as clean rather than blind. Finds a control by value shape on a minified build, and says UNRESOLVED when it cannot.",
      ],
      [
        'memlab_synthetic_controls',
        'Did a sizing round SEE its synthetic leak (`--synthetic-leak-kb`) at the injected rate and leave its synthetic plateau (`--synthetic-plateau-cap`) flat? App-independent positive and negative controls, plus the smallest total-heap growth per cycle the ladder can tell from noise.',
      ],
      [
        'memlab_judges',
        'Judge a round against its stated invariants at rest — PASS / LEAK / BACKLOG / UNSETTLED / UNVERIFIED per plain-words claim, every probe on every rung and the settle rung in one pass.',
      ],
      [
        'memlab_switch_matrix',
        'Can each judge go red? Judge rounds (or the two phases of a `--ab` round) with named fixes switched off: a judge that stays green with its fix off is BLIND.',
      ],
      [
        'memlab_calibrate_judges',
        'Prove judges against rounds KNOWN to carry the leaks they guard; records who has been seen red, so `memlab_judges` can mark every unproven PASS.',
      ],
      [
        'memlab_cache_inventory',
        'Module-scope Maps/Sets/Arrays ranked by what their entries hold, with the owning module and any clear/reset API it already has — memory-pressure candidates in one call.',
      ],
      [
        'memlab_module_source',
        'The served source of one module (`__d` span) read from the snapshot: is the fix served (`gate`), is it a dev-compile artifact (`compare_to` a prod capture), what does it do (`grep`).',
      ],
      [
        'memlab_source_for_node',
        'Which module\'s code a node belongs to (closure scope chain → Haste module, exact), for going from "which object" to "which file" without code search. `context_lines` also prints the function\'s definition from the served source, and a context\'s variables and closures.',
      ],
      [
        'memlab_source_for_finding',
        "A finding's likely source files: the module names on its retainer path resolved to files (with `MEMLAB_SOURCE_LOOKUP_CMD`), and in each the lines that assign the path's field names.",
      ],
      [
        'memlab_stale_refs',
        "React refs whose `.current` is detached DOM, by owner and variable, against the owner's fiber count — bounded (≤1 per instance) or accumulating.",
      ],
      [
        'memlab_dev_subtracted_delta',
        'Per-class growth between two snapshots with everything reachable only through a dev root or dev edge removed — the dev build\'s honest "what did the app grow".',
      ],
      [
        'memlab_job_status',
        'Collect a background job: the full result when it is done; while it runs, one `{state, pct, eta_s, elapsed_s, phase}` line (`detail: "notes"` adds its per-rung notes). `wait_s` (up to 90 s; or `wait_ms`) long-polls and returns as soon as the job finishes.',
      ],
      [
        'memlab_shape_census_diff',
        'Per-SHAPE growth across the ladder. Reach for this the moment a class-level tool blames `Object`: it turns "`Object` +377,959" into "`{event,timestamp}` ~0 → 53,029" in one call.',
      ],
      [
        'memlab_census_diff',
        'Detached-DOM and listener census at TWO rungs, diffed per class and per callback in one call.',
      ],
      [
        'memlab_leak_report',
        'The ladder verdict: per-class growth across an ordered set of snapshots; SATURATING (warm-up) and STEP+LINEAR (post-step rate) rows are told apart from linear growth, and rows that grow by one shared unit are grouped. With `run_dir`, a round that sampled between rungs gets a "Between rungs" section that flags a heap rising with no requests, a request storm, or a runaway stop, and fits any sample counters (live promises, detached DOM nodes, post-GC heap read without a snapshot) as FLAT / LINEAR / STEP, HELD or DRAINED at settle. `families` (or run.json `families_file`, else the `MEMLAB_FAMILIES_DIR` file whose app matches the rungs) labels the growth an earlier round already explained, counts what is NEW and adds a `Known family` column to matching rows. `Object` growth is split by property shape, each shape with the module holding its newest instances. A `system / ExternalStringData` row that is mostly script source reads 📦 CODE LOADED (or bundle DUPLICATION) and is not a leak candidate. "Specialist next calls" names the tool built for each growing family (DOM listeners, detached DOM, promises, timers, React update queues, collections, animations and observers, bound functions) with its arguments filled in.',
      ],
      [
        'memlab_growth_atlas',
        'Every growing cluster in ONE markdown file (`analysis/growth_atlas.md`): growing classes grouped by the normalized retainer path their last-rung instances share, each cluster with bytes per cycle, classes, module, finding-index verdict and a ready retainer_trace call. Runs as a background job; for a long investigation, work down this file instead of tracing one candidate at a time.',
      ],
      [
        'memlab_growth_cohort',
        'Who holds the NEWEST instances — the tail of the id range IS the growth. Reports it next to the whole population, so a static collection masking an accumulating one is visible in one call. `group_by: "referrer+shape"` splits an `Object` cohort into (holder, record type) rows, and `group_by: "source_module"` into the modules whose code made the nodes, with counts on a `baseline_path` rung. `class_name: ""` with `node_type: "closure"` selects anonymous closures.',
      ],
      [
        'memlab_sequence_analysis',
        'Per-class trend across a ladder, with artifact families flagged.',
      ],
      [
        'memlab_collection_trend',
        'Entry counts of NAMED collections across a ladder, with growth per interaction cycle.',
      ],
      [
        'memlab_growth_check',
        'Before writing "grows" about one holder: the same object on every rung, and whether it grows, is frozen, turns over or shrinks.',
      ],
      [
        'memlab_population_diff',
        'Whether two snapshots hold the same POPULATION or just the same count — equal totals are not identity.',
      ],
      [
        'memlab_react_update_queues',
        'The React eager-bailout family in one call: queue BREADTH vs chain LENGTH vs owning component. The breadth/length split is what separates a leak from "more hooks mounted". Maps each hook to its `useState` line and setter call sites in the served source, lists every eager-bailout site as `setter(value) @ Component`, and names minified components by module. Over a ladder, names the setter of each growing component and flags the linearly growing no-op `setState` sites to guard.',
      ],
      [
        'memlab_settle_check',
        'Backlog or leak? Compares a busy rung against one captured after idle + GC — growth that comes back was work in flight. With `run_dir`, also prints how long the idle ran and whether it stopped early once post-GC heap went quiet; a settle rung run.json marks as taken on a new document (the page reloaded) is reported not comparable, with no reclaim.',
      ],
      [
        'memlab_growth_signals',
        'Single-snapshot signals that something is accumulating.',
      ],
      [
        'memlab_diff_snapshots',
        'Per-class deltas between two snapshots, plus the shapes (constructor + property set) that grew most by count. For two captures of one tab session (same V8 isolate, detected automatically) it also matches objects by id: per class, how many are new and still alive, how many were freed, and their bytes, so churn no longer reads as zero. `class_name` + `detail` ("added" or "deleted") lists those objects, paged. `detail: "rows"` prints one verdict row per finding, without the prose. Rows are ordered by count growth; `sort_by: "delta_bytes"` orders them by bytes, and a "Top byte growth" section names the byte leaders whenever they are not the count leaders.',
      ],
      [
        'memlab_hypothesis',
        'Test MANY predicates against every rung in ONE pass each, with an `expect` per predicate for a PASS/FAIL column. Use it instead of hand-writing a `memlab_eval` per theory — a second forEach over a multi-million-node graph aborts on the cumulative node budget. `watch: true` keeps them for the sweep, and each later battery reports which ones flipped. `class_name` generates the standard explanations for one growing class (subscriber set, cache without eviction, update queue, detached DOM, closure over a component, timer or listener), each with an example node id. For whole eval programs as hypotheses, `memlab_ladder_probe` metrics `{code, expect}`.',
      ],
      [
        'memlab_hypothesis_sweep',
        'A fixed library of named probes on the settle rung (pending promises, reactions and chains, stale React context reads, deleted Map/Set slots, listeners per event registry, detached elements), each compared with the previous round of the same combo; probes that rose are flagged, unless the build kind, browser or served code changed between the two. Values are kept per app and combo, so the previous round is found across sweeps.',
      ],
      [
        'memlab_verify_fix',
        "Did the fix work? Compares per-cycle growth RATES between a before ladder and an after ladder — from two sets of snapshot FILES, so no runtime gate is needed and an ungated or build-only fix is verified the same way. Each rate is a slope over every rung with a 95% interval, and the verdict is FIX CONFIRMED, FIX FALLS SHORT or INCONCLUSIVE (with the reason and the reduction the run could confirm). `before_repeat_paths` adds a second ladder of the unfixed build, whose spread widens the interval; with `setup_name` that spread is recorded once and reused by later checks on the same setup. A setup check reads each round's run.json and withholds the verdict when the code, isolate, build kind or browser changed. `second_pair` reads the verdict off two pairs and reports whether their order cancels drift.",
      ],
      [
        'memlab_fix_knowledge_check',
        'Before writing a fix: true/false questions on the beliefs that most often send a leak fix the wrong way (WeakMap hops, React alternate fibers, shared closure contexts, caches filling up, dev-only chains), graded with the reason and what to measure. `action: "pattern"` gives the known fix and its test for a leak family (no-op `setState`, listener per mount, memo-cache strand).',
      ],
      [
        'memlab_ladder',
        'Name a ladder once and reference it as `ladder:<name>` from every trend tool.',
      ],
    ],
  },
  {
    key: 'retention',
    question: 'Who owns the growth / why is X retained?',
    tools: [
      [
        'memlab_cohort_owners',
        'Per growing class, who owns its NEWEST instances (the cohort a ladder added): each mapped to its owner and tallied by the owner\'s shortest-path label (`module:<Name>.<export>`, `global:<name>`), with the owners\' retained size and whether the owner is the measurement harness or a dev-only module. The leak report\'s "Top retainer" column is its top row over 200 instances. Also the TOP HOLDERS OF CLASS X by bytes — who holds these buffers / objects — in one call: `select: "largest"` (or `"all"`), `order: "bytes"`, each row with the `Class.edge` the instances hang off, their retained bytes and share; works for native backing stores (`system / JSArrayBufferData`).',
      ],
      [
        'memlab_react_owners',
        "Name the React COMPONENT behind a population of plain `Object`s. Fibers and hooks are all `Object` in a production bundle, so every class-name heuristic — including `helpers.owner` — walks past them. With no population argument it attributes the React update records (`update_records: true`). `node_id`: one node's owner, `Component › hook #k (useState #n)`, or a DOM node's host fiber and rendering component.",
      ],
      [
        'memlab_react_stale_refs',
        'Live React state pointing at dead UI: effect cleanups on MOUNTED fibers that captured now-detached DOM (grouped by component and variable, with hook scope and module), and Map/Set/object registries holding scope instances, DOM nodes or fibers of UNMOUNTED components, with bytes freed by deleting them.',
      ],
      [
        'memlab_stale_context_snapshots',
        'React context consumers still holding an OLD context value: `dependencies.firstContext*.memoizedValue` differs from what the nearest provider supplies now (or the context default), so the old value and what it closes over stay alive through that record. Grouped by context and consumer component, with the bytes only the stale snapshot retains and whether the consumer is mounted.',
      ],
      [
        'memlab_population_vs_owners',
        'STRUCTURAL or ACCUMULATING? One record per live owner is a baseline; many records per owner is a leak.',
      ],
      [
        'memlab_chain_walk',
        'Walk a repeated linked structure (`.next` update queues, `.prev` closure chains, LRU lists) and report how deep it goes — use this instead of a hand-written loop, which cannot tell a cycle from a hop cap.',
      ],
      [
        'memlab_module_attribution',
        'Attribute bytes to the MODULE that owns them, by walking dominators up to the nearest module-registry export.',
      ],
      [
        'memlab_census',
        'Count several named populations (detached DOM, listener records, LRU cache nodes, React fibers, timers, …) across every rung in ONE pass each, with per-cycle rates and a settle verdict.',
      ],
      [
        'memlab_ab_compare',
        "Judge an A/B round in one call: the same probes on the OFF and ON arms, per-cycle rates, ON/OFF ratio and a FIX EFFECTIVE / NO EFFECT / CANNOT JUDGE verdict per metric, plus each arm's heap total with dev-only memory removed. Each arm's first interval is left out of the fit when the round shows the page load still settling (a post-GC step, a new isolate), and the header says what was left out. `control_run_dir` + `fix_run_dir` compare two single-arm rounds, after checking build, browser, combos, target cycles, mid-ladder restarts and the `gate` read back in each, with the control round's top growing classes and a test-plan table.",
      ],
      [
        'memlab_object_urls',
        'Unrevoked `blob:` object URLs per rung — their Blobs are pinned OFF the V8 heap, so this leak never shows in heap size.',
      ],
      [
        'memlab_cache_sole_retainer',
        'Module-level caches counted by the objects that ONLY caches keep alive (reachability with every cache refused): objects the app let go; per-cycle growth across a ladder.',
      ],
      [
        'memlab_bound_functions',
        'Bound functions (`native_bind`) grouped by target function and module, receiver or first bound argument (a React setter names its component), and holder; per-cycle growth across a ladder.',
      ],
      [
        'memlab_rate_table',
        'Rank several rounds by the per-cycle rate of ONE population, labelled by the surface each round drove — the "which surface do I fix first" table. Carries settle-drain and isolate-age columns, because a rate is not comparable without them.',
      ],
      [
        'memlab_external_strings',
        'Attribute `system / ExternalStringData` — usually the largest class in a browser heap, and the one a retainer trace cannot explain. Names the source chunks by reading their content.',
      ],
      [
        'memlab_explain_delta',
        'WHERE a heap grew, attributed to the object that owns the new bytes rather than to what they are. Production-only by default; flags a backing store that grew by a one-time capacity step.',
      ],
      [
        'memlab_dominator_chain',
        'From one node up to the accountable application object.',
      ],
      [
        'memlab_dominator_attribution',
        'Given several candidate retainers, how much each one actually dominates — a zero refutes a hypothesis.',
      ],
      [
        'memlab_allocation_sites',
        'WHO allocated these objects: live objects grouped by the JavaScript stack that allocated them (needs a capture recorded with allocation tracking, e.g. a `.heaptimeline`).',
      ],
      [
        'memlab_retained_by',
        'Bytes retained ONLY through closure contexts, detached DOM, the DevTools console or event handlers: what removing every such retainer would free, with the largest classes. Filter any query or histogram the same way with `retained_by`.',
      ],
      [
        'memlab_dead_context_variables',
        'Captured variables no live code can read, heap-wide: a value kept alive only because it shares a closure Context with a sibling closure that is still alive. Ranked by what clearing them frees (a value counts only when that slot is the one thing holding it; one held only by several dead slots is listed with how many), grouped by scope; a dead slot whose value something else also holds (the shared `Window`) is left out unless `include_shared`. Needs a V8 15.6+ (Chrome 156+) capture.',
      ],
      [
        'memlab_probes',
        "Save an app's probes once (code, `cap`, `expect` flat/bounded) in a named set; `ladder_probe`, `ab_compare` and the battery run a set whose `match` is in the round's URL filter, with OK / VIOLATED per probe.",
      ],
      [
        'memlab_element_census',
        'Retained React elements and fibers by component: fibers mounted / alternate / detached, elements by holder (mounted tree, closure, update queue, dev debug field…); per-rung growth with `run_dir`.',
      ],
      [
        'memlab_fiber_census',
        'What the mounted React tree is made of per list item: rendered vs collapsed/virtualized items by subtree size, and each heavy child type per rendered item ("44 per item × 32 items"), with removal bytes; per-snapshot deltas with `paths`.',
      ],
      [
        'memlab_error_callsites',
        'Where retained Error objects were created, from the stack frames V8 captured (survives a truncated `.stack`); groups by top frames, names the JSX site of React `_debugStack` Errors.',
      ],
      [
        'memlab_rendered_text_audit',
        'UI text bugs read from React fibers, no pixels needed: `[object Object]`, `undefined`, `Invalid Date`, an empty parameter (`You added  & `), unreplaced `{name}` / `%s`; by component, per rung and per A/B arm.',
      ],
      [
        'memlab_native_pin_cost',
        'Native (browser) memory JS alone keeps alive, by pinner: a promise by its first `.then`, a closure by its function; per rung and per cycle with `run_dir`, per arm on an A/B round. What `app_delta` cannot see.',
      ],
      [
        'memlab_retained_errors',
        'Retained Errors and error text by message template, with first app frame and whether only the DevTools console holds them; with `run_dir` the change per cycle and templates new since the first rung.',
      ],
      [
        'memlab_model_duplicates',
        'Records of one class that share an identity value (`identity_path`, e.g. `__x_id._serialized`): copies of a one-per-id model, where the extras are held and what they retain; one id across model types is listed apart, not as a copy; per-rung counts and change with `run_dir`.',
      ],
      [
        'memlab_scope_chains',
        "Chains of contexts of one function, each call pinning the previous call's scope through a captured closure: invisible to class counts. Flags the React Compiler dev hook-guard artifact (links only through `t0`..`tN`); per-rung lengths with `run_dir`. A scope with no module is labelled by its linking closure's script file and position.",
      ],
      [
        'memlab_retainer_trace',
        'The shortest retainer path for one node; `mode: "tree"` shows every owner as a bounded tree (`max_depth`, `max_nodes`, `max_siblings`) ending at a root or the page global. A repeating multi-hop chain prints once with its count. On a minified build the path starts at the module holding the object; `raw: true` shows the registry hops above it. With no module on the path, it names the script file and position of the nearest closure. `compact: true`: only the app-meaningful hops on one line, plus one "Fix: cut <holder>.<edge>" sentence.',
      ],
      [
        'memlab_retainer_summary',
        'Retainer paths across many instances, clustered by shape. On a minified build each pattern starts at the holding module; `raw: true` keeps the registry hops.',
      ],
      ['memlab_referrer_summary', 'Who points at this, grouped by edge.'],
      [
        'memlab_pinch_points',
        'Single objects whose release would free the most.',
      ],
      ['memlab_dominator_subtree', 'What one object holds, expanded downward.'],
      [
        'memlab_retainer_layers',
        'The retention structure around a node, layer by layer.',
      ],
      ['memlab_trace_dominators', 'Dominator path for a set of nodes at once.'],
    ],
  },
  {
    key: 'artifacts',
    question: 'Is it real, or a measurement artifact?',
    tools: [
      [
        'memlab_artifact_budget',
        "ONE number for how much of the heap is not the application — and, with a baseline, how much of the GROWTH was the app. `app_delta` is the number that should lead a report; `windows` also gives it without the app's bounded retention windows.",
      ],
      [
        'memlab_replicate',
        'Does the effect REPRODUCE across independently-driven runs? Refuses to call it real until it does — the guard against filing a one-off.',
      ],
      [
        'memlab_blink_native_census',
        'Native (Blink) classes growing across a ladder, split into JS-held (app-releasable) vs browser-internal, with fixed-capacity browser buffers annotated and uncapped holders (ordered scopes, performance entries, listener and style data) rated per cycle by name. The battery runs it in every profile.',
      ],
      [
        'memlab_dev_artifacts',
        'Memory retained ONLY by dev/automation roots — DevTools, extensions, React Fast Refresh, the a11y cache. Run before calling anything a production leak; `node_ids` splits named objects into tooling-only and app-held bytes, with a path that avoids the tooling.',
      ],
      [
        'memlab_explain_delta',
        'Sums the OTHER artifact family — V8 engine code (JIT warmup, code flushing) — in its own line; dev_artifacts does not count it. Read both.',
      ],
      [
        'memlab_check_health',
        'Prioritized triage that separates likely-real from likely-noise.',
      ],
      [
        'memlab_report_lint',
        "Verify a claim before it goes in a report: pass the draft as `text` with `file_path` (or `before` / `after`), and each numeric claim (the heap grew or shrank, a class's bytes or count, the detached total) comes back confirmed, refuted with the measured number, or unverifiable.",
      ],
    ],
  },
  {
    key: 'dom',
    question: 'Detached DOM and event listeners',
    tools: [
      [
        'memlab_dom_audit',
        'Budget the ATTACHED DOM and rank surfaces worth virtualizing. An OPTIMIZATION tool — these elements are correctly retained, there are simply too many.',
      ],
      [
        'memlab_detached_dom',
        'Detached nodes, with a pinned-vs-GC-eligible split and dominator-deduped bytes (the double-counted per-node sums only with `include_naive_sum: true`); `group_by:"dominator"` groups by what a fix would actually free (and lists every reference into a top group of 1,000+ nodes), and `baseline` adds each group\'s count at an earlier rung and sorts by the change. On a minified build the top owner\'s path starts at the holding module; `raw_paths: true` keeps the registry hops. A census that runs out of budget returns what it found so far, labelled PARTIAL (a lower bound) with the fraction of the heap scanned; `timeout_ms` covers the whole call, ladder rungs and `baseline` included. Over a ladder (`run_dir`), DOM elements and Blink internals are counted on separate lines, and the settle rung is a final column with a HELD / DRAINED verdict per row; a drained row never reads as a STEP or LINEAR leak.',
      ],
      [
        'memlab_observer_census',
        'Web Animations and Mutation / Resize / Intersection observers, each with its targets split attached / DETACHED, its callback and its holder (a JS owner, or the browser alone); per rung with `run_dir`. Finds the animation or observer that keeps a detached element alive, which `document.getAnimations()` does not list.',
      ],
      ['memlab_event_listener_leaks', 'Listeners that outlived their target.'],
      [
        'memlab_event_registry',
        'What is registered on what; `group_by` emitter × context class × callback says whose listener records they are, per rung with `run_dir`; a growing row whose callback is a library wrapper (the Arbiter `→ r`) also names the subscriber behind it.',
      ],
      [
        'memlab_duplicate_subscriptions',
        'The same callback code subscribed more than once for the same subscriber, on an emitter event, a listener Set or a DOM target — fresh closures included — and which groups grew across rungs.',
      ],
    ],
  },
  {
    key: 'collections',
    question: 'Collections and caches',
    tools: [
      [
        'memlab_collection_diff',
        'WHICH collections grew across a ladder, without being told their names — censuses every Map/Set/Array and keys each by a stable `<Owner>.<property>` signature. Flags rows keyed by per-request values (URLs with a query, ids, timestamps, counters) and append logs of timestamped records. `detail: "rows"` prints one verdict row per finding, without the prose.',
      ],
      [
        'memlab_weakref_census',
        'Every WeakRef, split LIVE vs EMPTY, grouped by the shape of the holder.',
      ],
      [
        'memlab_cache_analysis',
        'Unbounded or oversized caches in one snapshot.',
      ],
      [
        'memlab_collection_census',
        'Every collection with at least N entries at any depth, with an element split (null, holes, no-op wrappers, detached DOM, cancelled Scheduler tasks, top shapes) that flags rows at least 25% dead.',
      ],
      [
        'memlab_persistent_structures',
        'How many VERSIONS of a structurally-shared structure are retained (Immutable.js, Immer, RxJS) — detected by SHAPE, so it survives the minified class names a histogram cannot explain.',
      ],
      [
        'memlab_sparse_elements',
        'Integer-keyed objects and arrays whose elements backing store is mostly holes — waste charged to no class, so a histogram cannot see it.',
      ],
      [
        'memlab_id_space_audit',
        'Separate integer-keyed structures indexed by the SAME sparse id space — several small sparse findings that are really one re-keying fix.',
      ],
      [
        'memlab_stale_collections',
        'Collections holding entries nothing else references.',
      ],
      [
        'memlab_collection_trend',
        'The same collections tracked ACROSS a ladder.',
      ],
      [
        'memlab_map_entries',
        'Enumerate a Map/Set correctly: live entries vs deleted slots, small-integer keys and values, WeakRef slots, browser slot typing.',
      ],
      ['memlab_weakmap_entries', 'Enumerate a WeakMap.'],
      [
        'memlab_array_group_by',
        'Group an array’s elements by a property to see what is piling up.',
      ],
      [
        'memlab_property_distribution',
        'Cardinality and top values of one property across instances.',
      ],
      [
        'memlab_field_fill',
        'Every field of a record collection at once: % null, constant, empty, per-record copies vs shared, plus timestamp span / rate / age. Tells empty stubs and copied arrays from real content.',
      ],
      [
        'memlab_finished_state',
        'Objects whose own status says FINISHED (traceStatus SUCCESS, completed:true, aborted, UPLOAD_PENDING, empty observers) but that still own big buffers, by holder; with 2+ snapshots, whether the buffer still grows. `state: "pending"`: the inverse — started, never ended (a start clock and no end, an in-progress status), still owning a buffer: traces left open at rest.',
      ],
    ],
  },
  {
    key: 'strings',
    question: 'Strings and duplication',
    tools: [
      [
        'memlab_string_prefix_census',
        'Strings by PREFIX (`blob:`, `data:image/`, a key scheme) on every rung, from the sidecar index — seconds, not a full-graph walk per rung.',
      ],
      [
        'memlab_intern_opportunities',
        'What an intern pool would actually reclaim, grouped by property x parent shape. Start here for an interning decision.',
      ],
      [
        'memlab_duplicated_strings',
        'The raw per-value duplication table, plus the largest values regrouped by the object shape holding them: several duplicated fields of one shape are one object copied many times.',
      ],
      [
        'memlab_string_patterns',
        'Group strings by prefix to find families (URLs, ids, payloads); `normalize:true` masks digits and names the top holders.',
      ],
      ['memlab_sliced_strings', 'Substrings pinning huge parents.'],
      [
        'memlab_duplicate_objects',
        'The same question for objects rather than strings.',
      ],
      ['memlab_search_strings', 'Find a string value in the heap.'],
      ['memlab_get_string', 'Read one string node’s value.'],
    ],
  },
  {
    key: 'inspect',
    question: 'Inspect or find specific objects',
    tools: [
      [
        'memlab_query_objects',
        'Any combination of filters in one call: class regex, node type, property name, detached, self / retained size ranges like "1MB-". Sorted, paged and cached per snapshot.',
      ],
      [
        'memlab_find_nodes_by_class',
        'By exact class name, or by `name_pattern` regex/substring. A name the snapshot lacks resolves to its only near miss (`JSArrayBufferData` → `system / JSArrayBufferData`, or a case difference), and the reply says so.',
      ],
      ['memlab_search_nodes', 'By name/type/size predicates.'],
      ['memlab_find_by_property', 'By a property name/value.'],
      ['memlab_find_by_shape', 'By property set.'],
      [
        'memlab_module_present',
        'Is this class in the heap AT ALL? Pre-flight before instrumenting a module.',
      ],
      ['memlab_match_object', 'By a structural pattern.'],
      [
        'memlab_get_node',
        'One node’s details, with detachedness (attached / detached / unknown) and distance from the root.',
      ],
      ['memlab_object_shape', 'One object’s properties and their sizes.'],
      ['memlab_get_references', 'Outgoing edges.'],
      ['memlab_get_referrers', 'Incoming edges.'],
      ['memlab_get_property', 'One property of one object.'],
      ['memlab_get_value', 'A scalar value, where the format allows it.'],
      [
        'memlab_closure_inspection',
        'What a closure captured, and what that costs.',
      ],
      ['memlab_global_variables', 'What is hanging off the global object.'],
      ['memlab_aggregate', 'Sum/count over a node set.'],
      ['memlab_for_each', 'Run one tool over many nodes.'],
    ],
  },
  {
    key: 'ask',
    question: 'None of the above — ask the heap directly',
    tools: [
      [
        'memlab_eval',
        'Arbitrary JS over the snapshot, with indexed helpers (`byClass`, `iterByType`, `classCounts`, `entries`, `dominates`, `pathBetween`). `result = helpers.help()` lists every helper with its signature (`helpers.help("name")` for one in full), `helpers.global("name")` reads a page global, `helpers.isArtifact(id)` names the dev/harness/artifact family a node belongs to (null = app), and `mode:"describe_env"` gives the calling convention. `save_as` on a node-id result makes a named population other tools take as `population: "<name>"`. This is the escape hatch when no fixed-shape tool matches the question.',
      ],
      [
        'memlab_eval_across',
        'The same eval program run against several snapshots at once — resident ones, or files and round rungs it loads one at a time — comparative questions without the switch-and-diff. `format: "table"` prints scalar results as one key × rung table with a Δ column; `compare: "growth"` ranks every key of a `{key: number}` result by its growth across the rungs (Δ, Δ/cycle, last-interval Δ, rate per interval and a Shape: only `linear` that survives settle is a leak candidate), e.g. per object with `helpers.stableKey`. `format: "json"` returns one `{rung: result}` object for results of any shape; `helpers.rung` / `helpers.isSettle` tell the code which rung it is on (`run_dir` + `include_settle` adds the settle rung). `save_as` keeps each rung\'s node-id result as one named population for `memlab_validate_finding({population})` and the single-snapshot tools.',
      ],
      [
        'memlab_auto_investigate',
        'When you do not yet have a question: runs the standard deep-dive and reports what it found.',
      ],
      [
        'memlab_tools',
        'This index. Filter it with `question` or look a tool up with `tool`.',
      ],
    ],
  },
  {
    key: 'sharing',
    question: 'Sharing a capture outside its trust boundary',
    tools: [
      [
        'memlab_anonymize_snapshot',
        'Rewrite a capture so it can be attached to a task or handed to a model, keeping it analyzable — and reporting the identifier-shaped text it could NOT classify. Also audits a capture someone else anonymized: one such file still carried 26,303 account handles as property names.',
      ],
    ],
  },
  {
    key: 'session',
    question: 'Session, batching and write-ups',
    tools: [
      [
        'memlab_round_digest',
        'The verdict table for a finished round and nothing else — the audit verdict (with every blocking check and its detail right under it), the ladder shape, and the per-metric rate/fit/verdict rows, without the ~30 KB of prose. `format: "doc_markdown"` gives a short write-up section instead, with `compare_to` for the previous round; its Next line names the specialist calls for the leak candidates. `format: "json"` returns one JSON object for a program: the audit verdict with its blocking checks and caveats, the ladder, the sample counters, and the sidecar of every tool of the latest battery (`<tool>.json`: verdict, headline, main-table rows; an earlier battery\'s sidecars in another directory are left out). `round: "r425"` reads a round from the shared round index, so it works from another host. A repeat call for the same round in a session is compact (`compact: false` for the full digest).',
      ],
      [
        'memlab_sweep_digest',
        'One row per round across a whole sweep, plus the leak-candidate classes no earlier round reported — where the sweep found something new. A `positive_control.json` from the sweep runner heads it with PASS, SWEEP VOID when the control did not reproduce, or MISCONFIGURED when it fired only in another round. Rounds that record `stimuli` (area and input per combo) add the (area × stimulus) pairs the combos could drive and no round did.',
      ],
      [
        'memlab_activity_report',
        'Work without retention: per combo, request rate, resource errors, rejections, long-task time and error-screen time from the samples taken between rungs, ranked against the idle control round, with the most-requested paths and their HTTP statuses. Finds request loops and stuck error screens that leave the heap flat. A per-sample `work` counter dict is ranked per cycle against the idle control, with add/remove-style pairs left apart flagged.',
      ],
      [
        'memlab_round_audit',
        'Read a round’s run.json BEFORE analysing it, so a broken bring-up is caught before its numbers travel into a write-up. Flags rungs taken while the app’s error fallback was on screen. A deliberate reload at a fault window’s start (run.json `faults.cold_start`) is read as two segments, not a broken ladder. When run.json has a `network_trace`, caveats a round where at least half of the media requests failed (environment). Also names recorded fixes whose `fixed_behind` prop the build does not serve (absent from the registry, or read by no served code).',
      ],
      [
        'memlab_load_snapshot',
        'Load a local path, a manifold:// URL, or a bare Nest filename.',
      ],
      [
        'memlab_snapshots',
        'List / switch / unload resident snapshots; set session output controls.',
      ],
      [
        'memlab_batch',
        'Several tools against ONE load — the load is the expensive part.',
      ],
      [
        'memlab_snapshot_header',
        'Node/edge counts WITHOUT loading the snapshot.',
      ],
      [
        'memlab_server_status',
        'Confirm the server is alive (returns instantly), and see what large snapshots cost it: peak RSS, recent loads with time and RSS before/after, evictions, and the slowest tools this session.',
      ],
      [
        'memlab_finding_index',
        'Record findings as you go so the write-up is not reconstructed from memory. Keyed by retainer path, or by `kind` + `keys` for update queues, collections and probes; `list` filters by round, title, kind and `dev_only` (a finding only a development build has); `search` ranks findings by the words of a free-text `query` in their title, note, signature, keys and classes (a typo still matches); `cover` stores the served revision and gating hash. With `run_dir` the workstream comes from run.json; a NEW `check` lists probable duplicates to `reconfirm` instead. A fix records the diffs or commits that carry it, its A/B (a fix without `verified_by_ab` is answered with a warning) and its `fix_outcome` once shipped; `stale` lists fixes whose outcome was never settled or whose gate stopped serving, and entries with a recorded fix still stored as known.',
      ],
      [
        'memlab_finding_note',
        "Send your write-up of one finding to the leak-hunt runs app: `explanation`, `root_cause`, `suggested_fix`, and a fix's `fix_diff` and `fix_rationale`, for the round in `run_dir`. Quoted values, URLs and ids are hashed on this host before the note is recorded.",
      ],
      [
        'memlab_feedback',
        'Before you finish a session that used memlab: send your suggestions for improving memlab (tools, skills, harness), one submission per call, scrubbed on this host. Where the host records no sessions, nothing is sent: the text is saved on this host and the answer says where to open an issue with it. `prompt: true` returns what to cover (and, where the host reports it, what became of past feedback; `status: true` only that); `areas` tags them; `round_dir` stores them with a round.',
      ],
      [
        'memlab_validate_finding',
        'Before calling anything a leak: the LEAK GATE on one population (`key`, `population: "<kind>:<key>"`, `node_ids`, or a population saved by `save_as`) of a ladder — PASS only for linear growth with a non-zero last-interval Δ, kept at settle, production-reachable after the dev cut, and no bounded / transient / dev-only family; a FAIL names what to report it as (one-time, transient, bounded, dev, flat, aggregate, artifact, unknown). Also checks a write-up declares every check (reproduced, at rest, production-like, retainer path, per-cycle rate, not a known artifact, the fix verdict for a fix) with evidence or a reason: VALID or INVALID.',
      ],
      [
        'memlab_counterevidence',
        'The falsification step before a leak claim: the strongest reasons the claim on one population (`key`, `population` or `node_ids`, with its ladder) is WRONG, ranked strong / medium / weak — drains at settle, a plateau (step→flat), a last-interval Δ of 0, growth slowing, a bounded / transient / dev-only known family, dev-only after the cut, bound evidence, an aggregate or artifact class, too few rungs — or "No counterevidence found" with what was checked.',
      ],
      [
        'memlab_report_lint',
        'Before finalizing any write-up: with snapshots (`file_path`, or `before` / `after`) it checks the numeric claims (heap grew or shrank and by how much, a class\'s bytes or count, the deduped detached total) and returns each confirmed, refuted with the measured number, or unverifiable; with a ladder it reads the leak claims (a population in backticks with "production leak", "unbounded", "dev-only", "bounded", "transient" or "not a leak"), recomputes each with the leak gate, and flags every contradiction — "claims unbounded, but the last-interval Δ is 0", "claims a production leak, but the gate FAILs one-time". The draft can be inline (`text`).',
      ],
      ['memlab_reports', 'Render the findings.'],
      ['memlab_hunt_report', 'Render a leak-hunt run.'],
      [
        'memlab_analyze_run',
        'Point at a run.json and get the WHOLE analysis protocol — trend, owner attribution, population diff, artifact classification, caveats — in one call.',
      ],
    ],
  },
];

/** The toolsets (question groups) a tool belongs to. */
export function toolsetsOf(name: string): string[] {
  return GROUPS.filter(g => g.tools.some(([n]) => n === name)).map(g => g.key);
}

const TOOLSET_KEYS = ['core', 'analysis', 'lean', ...GROUPS.map(g => g.key)];

/**
 * Render a registered tool's input schema from the zod shape captured at
 * registration time (see `recordToolHandler`). Uses the shape's own metadata
 * rather than a hand-maintained table, so it cannot drift from the tool.
 */
function renderToolSchema(name: string): string {
  const entry = getRegisteredTool(name);
  if (entry == null) {
    return `\`${name}\` is not registered. \`memlab_tools\` with no arguments lists every tool.`;
  }
  if (entry.shape == null) {
    return `\`${name}\` takes no parameters.`;
  }
  const rows: string[][] = [];
  for (const [key, raw] of Object.entries(entry.shape)) {
    const {type, optional, dflt, description: described} = paramInfo(raw);
    rows.push([
      `\`${key}\``,
      type.replace(/\|/g, ' / '),
      optional ? (dflt !== '' ? dflt : 'optional') : '**required**',
      described.length > 160 ? described.slice(0, 157) + '…' : described,
    ]);
  }
  if (rows.length === 0) {
    return `\`${name}\` takes no parameters.`;
  }
  return [
    `## \`${name}\` — input schema`,
    '',
    markdownTable(['Parameter', 'Type', 'Default', 'Description'], rows),
  ].join('\n');
}

const clipWhen = (s: string): string =>
  s.length > 140 ? `${s.slice(0, 139)}…` : s;

/** The enabled tools, one line each, then one line per hidden group. */
export function compactToolsetIndex(
  registered: ReadonlySet<string>,
  hidden: ReadonlySet<string>,
): string[] {
  const whenOf = new Map<string, string>();
  for (const g of GROUPS) {
    for (const [n, w] of g.tools) if (!whenOf.has(n)) whenOf.set(n, w);
  }
  const enabled = [...registered].filter(n => !hidden.has(n)).sort();
  const lines = [
    `## Enabled (${formatNumber(enabled.length)})`,
    '',
    ...enabled.map(n => {
      const w = whenOf.get(n);
      return `- \`${n}\`${w != null ? ` — ${clipWhen(w)}` : ''}`;
    }),
    '',
    `## Hidden, by group (${formatNumber(hidden.size)})`,
    '',
  ];
  for (const g of GROUPS) {
    const off = g.tools
      .map(([n]) => n)
      .filter(n => hidden.has(n) && registered.has(n));
    if (off.length === 0) continue;
    lines.push(
      `- \`${g.key}\` — ${g.question}: ${off.map(n => n.replace(/^memlab_/, '')).join(', ')}`,
    );
  }
  // Hidden and in no group: the full index's drift guard does not run here.
  const loose = [...hidden].filter(n => registered.has(n) && !whenOf.has(n));
  if (loose.length > 0) {
    lines.push(
      `- not yet categorized (enable by name): ${loose
        .sort()
        .map(n => n.replace(/^memlab_/, ''))
        .join(', ')}`,
    );
  }
  lines.push(
    '',
    '_`memlab_tools({enable: "<group>"})` turns a group on, `enable: "<tool>"` one tool; `question: "…"` searches every group; `full: true` prints the whole index._',
  );
  return lines;
}

export function registerToolsIndex(server: McpServer): void {
  server.tool(
    'memlab_tools',
    'Index of every memlab tool, grouped by the QUESTION it answers ("what is this heap made of", "is anything growing", "why is X retained", "is it real or an artifact", …). Call this first when you are not sure which tool fits, or when you suspect the server has something better than the one you were about to use — it costs one call and lists tools whose schemas have not been fetched yet, which is otherwise impossible to discover under deferred tool loading. Pass `question` to filter to matching groups, or `tool` to find which group a tool belongs to. Under MEMLAB_TOOLSET / MEMLAB_TOOLSETS it prints the enabled tools first and one line per group of hidden ones (`full: true` for the whole index).',
    {
      question: z
        .string()
        .optional()
        .describe(
          'Filter to groups matching this text (case-insensitive regex, substring fallback) — e.g. "growing", "retained", "artifact", "string".',
        ),
      tool: z
        .string()
        .optional()
        .describe(
          'Show the group(s) containing this tool name (with or without the memlab_ prefix).',
        ),
      enable: z
        .string()
        .optional()
        .describe(
          'Expose more toolsets this session, comma-separated: core, analysis, composition, growth, retention, artifacts, dom, collections, strings, inspect, ask, sharing, session, or "all"; a tool name (`memlab_timers`, or `timers`) enables that one tool. Only matters when the server was started with MEMLAB_TOOLSET / MEMLAB_TOOLSETS.',
        ),
      full: z
        .boolean()
        .optional()
        .describe(
          'Under MEMLAB_TOOLSET / MEMLAB_TOOLSETS, print the whole index (every group, hidden tools marked) instead of the enabled tools and one line per hidden group.',
        ),
      schema: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "With `tool`, print that tool's INPUT SCHEMA (parameter, type, default, description) " +
            'instead of the question groups. Without this there is no in-session way to discover ' +
            "a tool's parameters except by passing a wrong one and reading the refusal.",
        ),
    },
    async ({question, tool, enable, schema, full}) => {
      try {
        if (enable != null) {
          const names = new Set(listToolNames());
          const keys = enable
            .split(',')
            .map(k => k.trim().toLowerCase())
            .filter(Boolean)
            .map(k =>
              !TOOLSET_KEYS.includes(k) && names.has(`memlab_${k}`)
                ? `memlab_${k}`
                : k,
            );
          const unknown = keys.filter(
            k => k !== 'all' && !TOOLSET_KEYS.includes(k) && !names.has(k),
          );
          if (unknown.length > 0) {
            return errorResult(
              new Error(
                `Unknown toolset(s) or tool(s): ${unknown.join(', ')}. Toolsets: ${TOOLSET_KEYS.join(', ')}, all; or a tool name.`,
              ),
            );
          }
          const added = enableToolsets(keys);
          return textResult(
            added.length > 0
              ? `Enabled ${formatNumber(added.length)} tool(s): ${added.map(n => `\`${n}\``).join(', ')}. The client has been told the tool list changed.`
              : 'Those toolsets were already available; nothing changed.',
          );
        }
        const registered = new Set(listToolNames());
        const wanted = tool
          ? tool.startsWith('memlab_')
            ? tool
            : `memlab_${tool}`
          : null;
        // A tool's parameter list was previously undiscoverable in-session:
        // the only way to learn it was to pass a wrong parameter and read the
        // refusal, which costs a round trip and reads like a mistake rather
        // than like documentation.
        if (schema && wanted != null) {
          return toolResult(renderToolSchema(wanted));
        }

        const matchesQuestion = makeNamePatternTest(question);
        const indexed = new Set(GROUPS.flatMap(g => g.tools.map(([n]) => n)));
        const uncategorized = [...registered].filter(n => !indexed.has(n));

        let groups = GROUPS;
        if (wanted != null) {
          groups = groups.filter(g => g.tools.some(([n]) => n === wanted));
          if (groups.length === 0) {
            // This branch returns immediately, so the uncategorized list has to
            // be rendered HERE. Pointing at the drift-guard section further
            // down sent the reader to output this call never produces.
            const parts = [
              `\`${wanted}\` is not in the index${registered.has(wanted) ? ' (but it IS registered — the index is missing an entry)' : ' and is not a registered tool'}.`,
            ];
            if (uncategorized.length > 0) {
              parts.push(
                `Registered but not categorized: ${uncategorized.map(n => `\`${n}\``).join(', ')}.`,
              );
            }
            parts.push(`Registered tools: ${[...registered].join(', ')}`);
            return textResult(parts.join('\n\n'));
          }
        }
        if (question != null) {
          groups = groups.filter(
            g =>
              matchesQuestion(g.question) ||
              g.tools.some(
                ([n, w]) => matchesQuestion(n) || matchesQuestion(w),
              ),
          );
        }

        const hidden = new Set(hiddenTools());
        const sets = selectedToolsets();
        const codeOff = codeToolsAreDisabled();
        const lines: string[] = [
          `# memlab tools by question (${registered.size} registered)`,
          '',
          ...(codeOff
            ? [
                'Tools that run caller-supplied JavaScript are off (MEMLAB_DISABLE_CODE_TOOLS). For queries, use `memlab_query_objects`, `memlab_retained_by` and `memlab_native_contexts`.',
                '',
              ]
            : []),
          ...(sets != null
            ? [
                `Toolsets exposed: ${sets.join(', ')} (MEMLAB_TOOLSET / MEMLAB_TOOLSETS). ${formatNumber(hidden.size)} tool(s) ${question == null && wanted == null && !full ? 'are off, listed by group below' : 'marked _(hidden)_ below are off'}; \`memlab_tools({enable: "<toolset>"})\` turns a group on, \`enable: "<tool name>"\` one tool. Toolsets: ${TOOLSET_KEYS.join(', ')}.`,
                '',
              ]
            : []),
        ];
        // Under a toolset, an unfiltered index is the enabled tools, then one
        // line per group of hidden ones: the whole index is ~50 KB, most of it
        // tools this session cannot call until it enables them.
        if (sets != null && question == null && wanted == null && !full) {
          lines.push(...compactToolsetIndex(registered, hidden));
          return textResult(lines.join('\n'));
        }
        if (groups.length === 0) {
          // Name BOTH filters when both were passed: `tool` narrows first, so
          // "no group matches <question>" alone describes the wrong search and
          // suggests re-running with no arguments when dropping one would do.
          const filterDesc =
            wanted != null && question != null
              ? `\`${wanted}\` and "${question}" together`
              : question != null
                ? `"${question}"`
                : 'that filter';
          lines.push(
            `No group matches ${filterDesc}. ` +
              (wanted != null && question != null
                ? `\`${wanted}\` is in the index, but not in a group matching "${question}" — drop one of the two, or call \`memlab_tools\` with no arguments for the full index.`
                : 'Call `memlab_tools` with no arguments for the full index.'),
          );
          return textResult(lines.join('\n'));
        }
        for (const g of groups) {
          lines.push(`## ${g.question} (\`${g.key}\`)`, '');
          for (const [name, when] of g.tools) {
            // A name in the index that is no longer registered is worse than a
            // missing one: it sends the caller after a tool that will fail.
            const missing = !registered.has(name)
              ? ' _(not registered)_'
              : hidden.has(name)
                ? ' _(hidden)_'
                : '';
            lines.push(`- \`${name}\`${missing} — ${when}`);
          }
          lines.push('');
        }

        // Drift guard. The index is hand-written for usefulness, so a newly
        // added tool would otherwise be invisible here — which is the exact
        // failure this tool exists to fix, reproduced one level up.
        if (question == null && wanted == null) {
          if (uncategorized.length > 0) {
            lines.push(
              '## Not yet categorized',
              '',
              `These are registered but missing from the index above: ${uncategorized.map(n => `\`${n}\``).join(', ')}. Their own descriptions are the only documentation.`,
              '',
            );
          }
        }
        lines.push(
          '_A tool listed under several questions is genuinely useful for each. Where a group is ordered, the first entry is the one to try first._',
        );
        return textResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
