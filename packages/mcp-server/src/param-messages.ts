/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import {z} from 'zod';
import {shouldEmitNote} from './heap-state.js';

type Def = Record<string, unknown>;

const defOf = (raw: unknown): Def | null =>
  ((raw as {_def?: Def})?._def as Def | undefined) ?? null;

export type ParamInfo = {
  /** The zod type name under optional/default, e.g. `String`, `Array`. */
  typeName: string;
  /** A short type for one-line lists: `string`, `number[]`, `a|b|c`. */
  type: string;
  optional: boolean;
  /** The JSON of the `.default()` value, or ''. */
  dflt: string;
  description: string;
};

/**
 * What a zod schema accepts, read off its `_def` defensively: the shape is
 * whatever a tool passed, and a report built from it must never throw.
 */
export function paramInfo(raw: unknown): ParamInfo {
  const def = defOf(raw) ?? {};
  const description =
    typeof def.description === 'string' ? def.description : '';
  let typeName = String(def.typeName ?? '').replace(/^Zod/, '') || '?';
  let optional = false;
  let dflt = '';
  let cur: Def = def;
  for (let i = 0; i < 6; i++) {
    const tn = String(cur.typeName ?? '');
    if (tn !== 'ZodOptional' && tn !== 'ZodDefault') break;
    optional = true;
    if (tn === 'ZodDefault' && typeof cur.defaultValue === 'function') {
      try {
        // `JSON.stringify(undefined)` is not a string; a factory returning
        // undefined must read as "optional", not as the text "undefined".
        dflt = JSON.stringify((cur.defaultValue as () => unknown)()) ?? '';
      } catch {
        dflt = '';
      }
    }
    const inner = defOf(cur.innerType);
    if (inner == null) break;
    cur = inner;
    typeName = String(cur.typeName ?? '').replace(/^Zod/, '') || typeName;
  }
  return {typeName, type: shortType(raw), optional, dflt, description};
}

/** Enum values are listed in a type only while they stay this short. */
const MAX_ENUM_CHARS = 40;

/** `string`, `number[]`, `"a"|"b"`, … for a zod schema; `?` when unknown. */
export function shortType(raw: unknown, depth = 0): string {
  const def = defOf(raw);
  if (def == null || depth > 4) return '?';
  const tn = String(def.typeName ?? '');
  switch (tn) {
    case 'ZodOptional':
    case 'ZodDefault':
    case 'ZodNullable':
    case 'ZodReadonly':
      return shortType(def.innerType, depth + 1);
    case 'ZodEffects':
      return shortType(def.schema, depth + 1);
    case 'ZodArray':
      return `${wrapUnion(shortType(def.type, depth + 1))}[]`;
    case 'ZodEnum': {
      const values = Array.isArray(def.values) ? def.values.map(String) : [];
      const joined = values.join('|');
      return joined.length <= MAX_ENUM_CHARS ? joined : 'enum';
    }
    case 'ZodLiteral':
      return JSON.stringify(def.value) ?? '?';
    case 'ZodUnion': {
      const options = Array.isArray(def.options) ? def.options : [];
      return options.map(o => shortType(o, depth + 1)).join('|');
    }
    case 'ZodRecord':
    case 'ZodObject':
      return 'object';
    default:
      return tn.replace(/^Zod/, '').toLowerCase() || '?';
  }
}

const wrapUnion = (t: string) => (t.includes('|') ? `(${t})` : t);

/** The values an enum accepts, through optional/default/array. */
function enumValues(raw: unknown): string[] | null {
  let def = defOf(raw);
  for (let i = 0; i < 6 && def != null; i++) {
    const tn = String(def.typeName ?? '');
    if (tn === 'ZodEnum' && Array.isArray(def.values)) {
      return def.values.map(String);
    }
    def = defOf(def.innerType ?? def.type ?? def.schema);
  }
  return null;
}

/** Declared on every tool by the guardrail, so not worth a slot in a list. */
const UNIVERSAL_PARAMS = new Set(['timeout_ms', 'max_file_size_mb']);

/**
 * The tool's parameters as one line, required ones first and marked `*`:
 * "`node_id`*: number, `depth`: number, …".
 */
export function paramList(shape: Record<string, unknown>): string {
  const own = Object.entries(shape).filter(([k]) => !UNIVERSAL_PARAMS.has(k));
  const entries = own.map(([k, raw]) => ({
    k,
    info: paramInfo(raw),
  }));
  entries.sort(
    (a, b) =>
      Number(a.info.optional) - Number(b.info.optional) ||
      a.k.localeCompare(b.k),
  );
  return entries
    .map(({k, info}) => `\`${k}\`${info.optional ? '' : '*'}: ${info.type}`)
    .join(', ');
}

export type UnknownParam = {key: string; suggestion: string | null};

const RATIONALE =
  '_Refused rather than ignored: a dropped parameter answers a different question than the one asked, and the answer looks just as plausible._';

/** Where a refused caller reads the tool's whole input schema. */
export function schemaPointer(name: string): string {
  const short = name.replace(/^memlab_/, '');
  return `Full schema: \`memlab_tools({tool: "${short}", schema: true})\`.`;
}

/**
 * The "Parameters (* required): …" block, the schema pointer, and the
 * rationale once a session.
 */
function acceptedBlock(name: string, shape: Record<string, unknown>): string {
  const lines = [
    `Parameters (* required): ${paramList(shape)}.\n${schemaPointer(name)}`,
  ];
  if (shouldEmitNote('unknown-param-rationale')) lines.push(RATIONALE);
  return lines.join('\n\n');
}

/**
 * A refusal for parameters the tool does not declare: the names with a
 * "did you mean" first, then every parameter with its type. No schema dump.
 */
export function unknownParamMessage(
  name: string,
  unknown: UnknownParam[],
  shape: Record<string, unknown>,
): string {
  return `⚠ \`${name}\` ${unknownParamLine(unknown)}.\n\n${acceptedBlock(name, shape)}`;
}

/** "does not accept `x` (did you mean `y`?), `z`", as a batch step reads it. */
export function unknownParamLine(unknown: UnknownParam[]): string {
  const listed = unknown
    .map(
      u =>
        `\`${u.key}\`` +
        (u.suggestion != null ? ` (did you mean \`${u.suggestion}\`?)` : ''),
    )
    .join(', ');
  return `does not accept ${listed}`;
}

function show(v: unknown): string {
  if (v === undefined) return 'nothing';
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 60 ? `${s.slice(0, 57)}…` : s;
}

function valueAt(args: unknown, path: Array<string | number>): unknown {
  let v = args;
  for (const p of path) {
    if (v == null || typeof v !== 'object') return undefined;
    v = (v as Record<string | number, unknown>)[p];
  }
  return v;
}

function pathLabel(path: Array<string | number>): string {
  if (path.length === 0) return '(arguments)';
  return path
    .map((p, i) => (typeof p === 'number' ? `[${p}]` : i === 0 ? p : `.${p}`))
    .join('');
}

/** One line per zod issue: what was given and what the parameter takes. */
export function issueLines(
  issues: z.ZodIssue[],
  args: unknown,
  shape: Record<string, unknown>,
): string[] {
  const lines: string[] = [];
  for (const iss of issues) {
    const label = `\`${pathLabel(iss.path)}\``;
    const top = typeof iss.path[0] === 'string' ? shape[iss.path[0]] : null;
    const given = valueAt(args, iss.path);
    const whole = iss.path.length <= 1 && top != null ? shortType(top) : null;
    // A long enum's short type is the bare word `enum`: name its values.
    const wholeValues =
      whole === 'enum' ? enumValues(top)?.join(' | ') : undefined;
    const lengthOf =
      iss.code === 'too_small' || iss.code === 'too_big'
        ? iss.type === 'array' || iss.type === 'string'
          ? 'length '
          : ''
        : '';
    let text: string;
    switch (iss.code) {
      case 'invalid_enum_value':
        // A schema's own message (an errorMap) says more than the value list,
        // e.g. which parameter the value belongs to instead.
        text = iss.message.startsWith('Invalid enum value')
          ? `got ${show(given)}; expected one of ${(iss.options ?? enumValues(top) ?? []).map(String).join(' | ')}`
          : `got ${show(given)}; ${iss.message}`;
        break;
      case 'invalid_type': {
        const expected =
          wholeValues != null
            ? `one of ${wholeValues}`
            : (whole ?? iss.expected);
        text =
          given === undefined
            ? `is required (${expected})`
            : `got ${show(given)}; expected ${expected}`;
        break;
      }
      case 'too_small':
        text = `got ${show(given)}; ${lengthOf}${iss.exact ? 'exactly' : iss.inclusive ? 'at least' : 'more than'} ${String(iss.minimum)}`;
        break;
      case 'too_big':
        text = `got ${show(given)}; ${lengthOf}${iss.exact ? 'exactly' : iss.inclusive ? 'at most' : 'less than'} ${String(iss.maximum)}`;
        break;
      case 'invalid_union':
      case 'invalid_literal':
        text = `got ${show(given)}; expected ${whole ?? 'another value'}`;
        break;
      default:
        text = `got ${show(given)}; ${iss.message}`;
    }
    lines.push(`- ${label}: ${text}`);
  }
  return lines;
}

/**
 * A refusal for values the tool's schema rejects, one line per problem with
 * the type it takes — in place of the client's full-schema error dump.
 */
export function invalidParamMessage(
  name: string,
  issues: z.ZodIssue[],
  args: unknown,
  shape: Record<string, unknown>,
): string {
  const lines = issueLines(issues, args, shape);
  return (
    `⚠ \`${name}\`: ${lines.length === 1 ? 'one parameter' : `${lines.length} parameters`} not valid; nothing ran.\n` +
    `${lines.join('\n')}\n\n${schemaPointer(name)}`
  );
}

/**
 * Check arguments against a tool's shape the way the SDK will, without using
 * the result (defaults are applied once, by the SDK). Null when they pass, or
 * when the shape cannot be checked here.
 */
export function invalidParams(
  args: unknown,
  shape: Record<string, unknown>,
): z.ZodIssue[] | null {
  try {
    const r = z
      .object(shape as z.ZodRawShape)
      .safeParse(args ?? {}) as z.SafeParseReturnType<unknown, unknown>;
    return r.success ? null : r.error.issues;
  } catch {
    return null;
  }
}
