---
title: Investigate a Heap Snapshot
---

You investigate in conversation: you ask questions, and the assistant picks
the tools. This page shows the steps a typical investigation goes through, and
what to know when you work with more than one snapshot.

## A Typical Investigation

1. **Load the snapshot.**
   "Load the heap snapshot at `/tmp/my-app.heapsnapshot`."
2. **See what the heap is made of.**
   The first load of a session already answers this: its reply ends with an
   Orientation block giving how much is your app's data (versus bundle
   source, compiled code, DevTools-only memory and other realms such as
   browser extensions), which realms the heap holds, and the three largest
   populations by what removing them would free. For more, the assistant runs
   `memlab_app_heap`, a class histogram and the largest retainers.
3. **Find what is growing.**
   With a series of snapshots taken while an interaction repeats: "Which
   classes grow in every snapshot?"
4. **Tell a leak from a working set.**
   "Does this growth level off, and is it given back after the page is idle
   and garbage-collected?" Steady growth over a short series can still be a
   bounded cache, or work that hasn't finished yet.
5. **Rule out noise.**
   "Is any of this held only by DevTools or a browser extension?"
6. **Explain why it is retained.**
   "Show me the retainer trace for node 48231, and tell me which reference to
   break." For three common causes, the tool that finds them points to a known
   fix (`memlab_fix_knowledge_check`) and the test that catches its usual
   mistake:
   - a `setState` call that changes nothing but still leaves update records
     behind,
   - an event listener added on every mount,
   - a stale value kept in a React Compiler memo cache.
7. **Confirm the fix.**
   Take a new series of snapshots after the fix, and ask whether the growth
   per repetition went down (`memlab_verify_fix`).
8. **Check the write-up.**
   Before you file it, have the assistant check its numbers against the
   snapshots (`memlab_report_lint`, see below).

For the first pass, `memlab_sweep` runs the standard checks in one call.
It opens with the detached-DOM total, deduped by dominator so nested
subtrees count once (labelled a lower bound if its time budget ran out
partway, or skipped with a pointer to `memlab_detached_dom`). Given two or
more snapshots, it also lists class byte deltas: the heap's total change
and the classes whose size grew most. The reply stays within about 15 KB.

Not sure what to ask? Ask the assistant to call `memlab_tools`. It lists
every tool by the question it answers, which is the fastest way to find one
you didn't know about. See the [Tool Reference](./tools.md).

## Check a Draft Before You File It

A write-up can contradict its own measurements: a draft that calls a heap
"a growing leak" while the heap shrank between the two snapshots, or that
quotes the detached-DOM sum that counts nested subtrees more than once.
`memlab_report_lint` checks the numbers. Pass the draft as `text` (or a
markdown file as `path`) with one snapshot (`file_path`) or two (`before` and
`after`). Each numeric claim comes back **confirmed**, **refuted** with the
measured number, or **unverifiable**:

- the heap grew, shrank or stayed flat, by a size or "from A to B" (also
  `heap_grew=yes|no`), and the heap total;
- a class named in backticks (or a CamelCase class name) with a size (self,
  or retained when the sentence says "retains"), an object count, or a change
  of either;
- the detached-DOM total, which must be the dominator-deduped figure, and the
  detached node count.

A change needs two snapshots: with one, "X grows" is unverifiable. Sizes
match within 15% (counts within 10%), and a heap change under 1% of the heap
(at least 256 KB) reads as flat. The check reads sentences and table rows by
pattern, not free text, and lists what it does not check: retainer paths,
causes, savings and what-if figures, percentages and per-cycle rates. For a
ladder report, it also gates every leak classification (see
[Snapshot Ladders](./snapshot-ladders.md#check-the-report)).

## Work with Several Snapshots

### Keep Snapshots Loaded

Leak detection needs a trend, not a single snapshot. When you load a snapshot,
pass `keep_previous: true` so the earlier ones stay loaded. Each loaded
snapshot gets a *handle*, by default its file name. If that name is already
taken, the new snapshot gets `<name>#2`; pass `alias` to choose a clearer
name.

Loads run one at a time, in the order they arrive, so two loads issued
together cannot evict each other mid-parse. Every load reply ends with the
snapshots that are loaded after it. A load without `keep_previous` that
unloads a snapshot loaded in the last two minutes says so, because that is
usually a comparison that needed `keep_previous: true`.

A parameter that takes a snapshot path, such as `baseline` or `paths`, also
takes a loaded snapshot's handle, and then reuses the loaded graph.

`memlab_snapshots` lists the loaded snapshots, switches the *active* one that
tools read by default, and unloads the ones you are done with. Every loaded
snapshot holds its whole graph in memory, so unload what you don't need.
`memlab_server_status` shows how much memory the server uses.

### Ask About Any Snapshot Without Switching

Every tool that reads one snapshot also takes an optional `snapshot`: a
handle, or a `.heapsnapshot` path that is loaded for that call only. The
active snapshot doesn't change, so you can ask about two snapshots side by
side.

Tools that compare two snapshots take `baseline` and `target`. They can also
take a round directory (`run_dir`) and `rungs: [i, j]`, which default to its
first and last snapshot (see [Snapshot Ladders](./snapshot-ladders.md)).

### Match Objects Across Snapshots

V8 keeps an object's id for its whole lifetime, so the same id means the same
object across snapshots of one JavaScript isolate (one tab session without a
reload), and nowhere else. `memlab_diff_snapshots` detects that case and lists
the objects allocated between two snapshots that are still alive.

`memlab_diff_snapshots` orders classes by how much their instance count
changed, so a few objects that grew by megabytes (media buffers) can sit
below many small ones. When the largest byte growers are not the largest
count growers, a short **Top byte growth** section follows the table, and
`sort_by: "delta_bytes"` orders the whole table by bytes. A class whose
bytes grew at a flat count is always listed.

Within one isolate, an id also says when V8 first saw the object: heap objects
get odd ids in increasing order. In `memlab_eval`,
`helpers.newest(ids, n)` and `helpers.ageRank(id)` order objects by age, and
`helpers.maxObjectId()` saved from one snapshot splits the next one into
objects that already existed and objects allocated since.

Across isolates (after a reload, or in another tab), ids don't match. A
*stable key* does: `helpers.stableKey` in `memlab_eval` names a collection by
its path from a module scope (for example `Store.pendingById`), which is the
same in every snapshot. Save a `{stableKey → entries}` map with
`helpers.save` on one snapshot, read it back on the next with
`helpers.load(name, {allowCrossSnapshot: true})`, and compare.
`memlab_eval({mode: "recipes"})` has the full example.

:::tip Peek before you load

`memlab_snapshot_header` reads a snapshot's header without parsing the
snapshot: its node and edge counts, capture time, file size, and native
memory that no node accounts for (`extra_native_bytes`). It also says whether
the snapshot fits under the server's load limits, so you can pick a snapshot
that loads instead of trying one that is too large.

:::
