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
 * Recognise an eval that is re-implementing a tool that already exists, and say
 * so alongside the result.
 *
 * The discoverability problem this addresses is measured, not hypothetical: in
 * one long session `memlab_eval_across`, `memlab_population_diff`,
 * `memlab_event_registry`, `memlab_collection_trend` and `memlab_verify_fix`
 * all existed, all would have saved work, and none was called — while the same
 * questions were answered with hand-written evals, several times each. The
 * operator had even read the warning about exactly this and still did not open
 * the catalogue, because under time pressure writing the eval is the shorter
 * path and nothing in that path mentions the alternative.
 *
 * So the hint is attached to the RESULT of the call that made the mistake,
 * which is the one moment the caller is guaranteed to read. Two rules keep it
 * from becoming noise:
 *
 *  - **Never suppress or alter the result.** The eval ran; the hint is a
 *    footnote. A hint that blocked or replaced output would be worse than the
 *    duplication it is trying to prevent.
 *  - **Match on structure, not vocabulary.** A pattern fires only when the code
 *    shows the SHAPE of the built-in's job (a `{callback, context}` census, a
 *    per-class count keyed by snapshot, a detached-node distribution), not
 *    merely because it mentions a word.
 */

export interface EvalHint {
  tool: string;
  why: string;
}

interface HintRule {
  tool: string;
  why: string;
  /** Every regex must match for the rule to fire. */
  all: RegExp[];
  /** If any of these match, the rule is suppressed. */
  none?: RegExp[];
}

// Whole-heap attribution (partition, path tree, family maps) walks every node
// and counts by a LABEL, which is the shape of a class histogram or a rung
// series but is neither.
const ATTRIBUTION =
  /helpers\s*\.\s*(pathTree|pathLabel|familyOf|shapeFamily)\s*\(/;

const RULES: HintRule[] = [
  {
    // Reading every node's `referrers` builds an edge object per referrer:
    // 22 s on a 3.6M-node heap, where the indexed helpers answer in ms.
    tool: 'helpers.byReferrerEdge / helpers.targets / helpers.topRetainers',
    why: 'answers "what is under `.name`" and "who holds this set" from a per-snapshot index (milliseconds after a one-time build of about 2 s), where reading every node\'s `referrers` took 22 s on a 3.6M-node heap',
    all: [/nodes\s*\.\s*forEach/, /\.referrers\b/],
    none: [/byReferrerEdge|topRetainers|helpers\s*\.\s*targets\(/],
  },
  {
    // First, because the answer it corrects is a confident wrong number.
    // `iterByClass(callbackName, {type: 'closure'})` returned 1 for a callback
    // bound by 246 listener records: the closure is the DEFINITION, shared by
    // every registration, and the records are what grow.
    tool: 'helpers.listenerRecords',
    why: 'counts REGISTRATIONS — a closure node is the one shared definition, so counting closures by name returns ~1 however many listener records hold it; use `helpers.listenerRecords({callbackName})`',
    all: [/(iterByClass|byClass|nodesByClass)\(/, /type\s*:\s*['"]closure['"]/],
    none: [/listenerRecords/],
  },
  {
    tool: 'memlab_event_registry',
    why: 'counts `{callback, context}` listener records by event and host directly',
    // `callback` and `context` are two of the most common identifiers in
    // JavaScript, so matching them alone fires on evals that have nothing to do
    // with listeners. Require the SHAPE as well: both read as properties off
    // the same record, and the eval is accumulating or iterating over them.
    all: [
      /[.[]['"]?callback\b|\bcallback\s*:/,
      /[.[]['"]?context\b|\bcontext\s*:/,
      /&&|\+\+|\+= ?1|\|\| ?0\) ?\+ ?1|\?\? ?0\) ?\+ ?1|\.push\(|\bfor\b/,
    ],
    // Already going through the census tool, or bucketing something else.
    none: [/memlab_event_registry/],
  },
  {
    tool: 'memlab_detached_dom',
    why: 'reports the detached-node population and its per-class distribution, using the same pinned/GC-eligible split the other tools use',
    all: [/is_detached|isRealDetached|Detached </],
    none: [/memlab_detached_dom/],
  },
  {
    tool: 'memlab_census_diff',
    why: 'takes the detached and listener census on BOTH rungs and diffs them per class in one call — no manual map-building or unload/reload cycle',
    all: [
      /is_detached|isRealDetached|Detached </,
      /\bbaseline\b|\bbefore\b|\bprev\b/,
    ],
    none: [/memlab_census_diff/],
  },
  {
    tool: 'memlab_class_histogram',
    why: 'produces the per-class count/size table without a hand-written walk',
    // Deliberately not keyed to the identifier `node`: the callback parameter
    // is as often `n`, and requiring the long spelling made the rule silently
    // never fire on the shape it exists to catch.
    // The count must be KEYED by the node's name (`by[n.name]`,
    // `m.get(n.name)`); counting by anything else that happens to read `.name`
    // along the way is a different question.
    all: [
      /snapshot\.nodes\.forEach|for\s*\(\s*const\s+\w+\s+of\s+snapshot\.nodes/,
      /\[\s*\w+\.name\s*\]|\.(get|set)\(\s*\w+\.name\b/,
      /\+\+|\+= ?1|\|\| ?0\) ?\+ ?1|\?\? ?0\) ?\+ ?1/,
    ],
    none: [/memlab_class_histogram|helpers\.classCounts/, ATTRIBUTION],
  },
  {
    tool: 'memlab_ladder_probe',
    why: 'runs ONE numeric probe across an ordered ladder and returns the series, the per-cycle rate and r² — loading one rung at a time, so it works on captures too large to hold simultaneously',
    // `helpers.save`/`load` alone is the scratch store `save_as` documents,
    // used by any multi-step eval; only a rung series is a ladder probe.
    all: [/allowCrossSnapshot|\brungs?\b|__rung|perRung|per_rung/i],
    none: [/memlab_ladder_probe/, ATTRIBUTION],
  },
  {
    tool: 'memlab_duplicate_objects',
    why: 'is a ready-made dedup report over object content signatures',
    all: [/shapeSignature|objectContentSignature/, /\bMap\b|\bSet\b/],
    none: [/memlab_duplicate_objects/],
  },
  {
    // One canonical tool name per hint. The pair used to be crammed into this
    // single field, which rendered as one backticked identifier containing a
    // slash and spaces — not a name any caller or renderer can resolve. The
    // sibling tool goes in `why`, as prose, where it belongs.
    tool: 'memlab_map_entries',
    why: 'enumerates collection entries without the backing-store walk (see `memlab_weakmap_entries` for WeakMaps)',
    all: [/table|backing/i, /\bMap\b|\bWeakMap\b/],
    none: [
      /helpers\.mapEntries|helpers\.weakmapEntries/,
      /memlab_map_entries|memlab_weakmap_entries/,
    ],
  },
  {
    tool: 'memlab_retainer_trace',
    why: 'walks retainer paths with framework filtering and path collapsing already applied',
    all: [
      /\.referrers\b/,
      /while\s*\(|for\s*\(/,
      /pathEdge|dominatorNode|\.referrers\[0\]/,
    ],
    none: [/memlab_retainer_trace|helpers\.pathBetween/],
  },
];

/**
 * At most this many hints per call. Beyond two the footnote stops being a
 * pointer and starts being a second result the caller has to read.
 */
const MAX_HINTS = 2;

export function hintsForEval(code: string): EvalHint[] {
  const hints: EvalHint[] = [];
  for (const rule of RULES) {
    if (hints.length >= MAX_HINTS) break;
    if (rule.none?.some(re => re.test(code))) continue;
    if (!rule.all.every(re => re.test(code))) continue;
    hints.push({tool: rule.tool, why: rule.why});
  }
  return hints;
}

export function formatEvalHints(hints: EvalHint[]): string | null {
  if (hints.length === 0) return null;
  return hints
    .map(h => `note: \`${h.tool}\` does this directly — it ${h.why}.`)
    .join('\n');
}

/**
 * The fix for a runtime error `memlab_eval` code commonly hits, or null.
 * Each pattern was seen in agent runs, where the bare TypeError cost a
 * retry with the same mistake.
 */
export function evalErrorHint(message: string): string | null {
  if (
    /\]\.push is not a function|\]\.(add|set) is not a function/.test(message)
  ) {
    return 'An edge or property NAME used as a key of a plain `{}` collides with `Object.prototype` (`constructor`, `toString`, `__proto__`, …), so `groups[name]` is a function, not your array. Key by a `new Map()`, or create the object with `Object.create(null)`.';
  }
  const missing =
    /Cannot read properties of undefined \(reading '(push|add|set)'\)/.exec(
      message,
    );
  if (missing != null) {
    const method = missing[1];
    const init =
      method === 'push' ? '[]' : method === 'add' ? 'new Set()' : 'new Map()';
    const use = method === 'set' ? 'g.set(k, x)' : `g.${method}(x)`;
    return `The group was never created: initialise it on first use. With a \`new Map()\`: \`let g = groups.get(key); if (g == null) groups.set(key, (g = ${init})); ${use}\`. On an object, create it with \`Object.create(null)\` first: on a plain \`{}\` an inherited key such as \`constructor\` is not nullish, so \`(groups[key] ??= ${init})\` keeps it.`;
  }
  if (
    /Cannot read properties of null \(reading '(references|referrers|id|name|type|self_size|retainedSize|toNode|fromNode|dominatorNode)'\)/.test(
      message,
    )
  ) {
    return '`snapshot.getNodeById(id)` (and every helper that resolves an id) returns null for an id that is not in THIS snapshot, and `helpers.edgeTarget` returns null for an edge the node does not have. Ids differ between snapshots, and an id printed from another one is not here. Check for null before using the node. To follow several edges, `helpers.walk(id, "a.b.c")` never throws on a missing hop and returns `{id, stoppedAt, available}` (the edges where it stopped); `helpers.edgeTarget(id, name, {strict: true})` throws with the edges that are there.';
  }
  if (
    /Cannot read properties of undefined \(reading '(toNode|fromNode|name_or_index)'\)/.test(
      message,
    )
  ) {
    return 'An edge read past the end of a list: `node.references[i]` is undefined when `i` is out of range. Iterate with `for (const e of node.references)`, or check `.length` first.';
  }
  if (
    /\bsnapshot\.nodes\.(filter|map|reduce|slice|some|every|find) is not a function/.test(
      message,
    )
  ) {
    return '`snapshot.nodes` is not an array. Walk it with `snapshot.nodes.forEach(n => { ... })` or `for (const n of snapshot.nodes)` and collect what you need (spreading millions of nodes into an array is slow), or start from an indexed helper (`helpers.byClass(name)`, `helpers.withProp(name)`).';
  }
  if (
    /\.(filter|map|reduce|forEach|slice|some|every|find) is not a function/.test(
      message,
    )
  ) {
    return 'That value is not an array. `helpers.retainedSizes(ids)` returns an object keyed by id (`Object.values(x)`), a Set or Map needs `[...x]`, and a saved value comes back as it was saved. Wrap it with `Array.from(x)` or check `Array.isArray(x)`.';
  }
  if (
    /serialize a BigInt|Converting circular structure to JSON/.test(message)
  ) {
    return 'A value you serialize yourself holds a BigInt or a reference cycle. Return the object as `result` instead: the result printer turns a BigInt into its decimal string, a node into `{id, name, type, self_size}` and a cycle into "[Circular]". Pick plain fields (`n.location` is already `{script_id, line, column}`) before a `JSON.stringify` of a raw object.';
  }
  if (/\.toString is not a function/.test(message)) {
    return 'Use `String(x)` rather than `x.toString()`: briefs, null-prototype objects and `undefined` fields have no `toString`.';
  }
  return null;
}

/**
 * A hint for "X is not iterable" that names X. It used to blame
 * `snapshot.nodes` every time, which is iterable now, while the value was
 * usually a helper's info object, a node id or `undefined`. V8 names the
 * source expression whatever its value (`node.refs is not iterable` for an
 * undefined `node.refs`), so only a literal `undefined`/`null` says which.
 */
export function notIterableHint(message: string): string | null {
  const m = /^(?:\w*Error: )?(.+?) is not iterable/.exec(message);
  if (m == null) return null;
  const expr = m[1].trim();
  const named = `\`${expr}\` is not a list.`;
  if (/^undefined\b/.test(expr)) {
    return `${named} The value was \`undefined\`: a property that is not there (an edge-name typo, \`node.refs\` for \`node.references\`), a missing field of a helper's result, or a function that returned nothing.`;
  }
  if (/^(?:object\s+)?null\b/.test(expr)) {
    return `${named} The value was \`null\`: a field set to \`null\`, or a lookup that found nothing (\`snapshot.getNodeById\` of an id not in this snapshot).`;
  }
  if (/^(?:number\s+)?-?\d/.test(expr) || /(\.id|Id|_id)$/.test(expr)) {
    return `${named} It is a number, likely a node id: resolve it with \`snapshot.getNodeById(id)\`, or use a helper that returns nodes (\`nodesByClass\`, \`mapEntryNodes\`, \`setElementNodes\`).`;
  }
  if (/\belements\(/.test(expr)) {
    return `${named} \`helpers.elements(id)\` returns an info object ({capacity, used, mode, …}), not the elements: use \`helpers.entries(id)\` for them, or \`helpers.arrayLen(id)\` for the count.`;
  }
  if (/\b(props|ownProps)\b/.test(expr)) {
    return `${named} It is an object of properties: iterate \`Object.entries(…)\`, or use \`helpers.ownPropNodes(id)\` for \`[name, node]\` pairs.`;
  }
  return `${named} The error names the expression, not its value: it may be \`undefined\` (a property that is not there, such as \`node.refs\` for \`node.references\`, or a function that returned nothing), \`null\`, an object or a single value. These are lists: \`node.references\`, \`node.referrers\`, \`snapshot.nodes\`, \`helpers.nodes()\`, \`helpers.edges()\`, \`helpers.ownProps(id)\` (as \`[name, value]\`) and the helpers that return arrays; for a plain object use \`Object.entries(…)\`.`;
}
