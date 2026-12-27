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
 * Who drives this server: the runtime, the model, the reasoning effort and the
 * harness profile, stamped on every session record so figures can be split by
 * model. A tool or a refusal that helps one model may hold back a stronger
 * one, and only records that name the model can show which. The harness's
 * `run_record.detect_agent` reads the same sources in the same order.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

import {detectRuntime} from './feedback.js';

export type ModelSource = 'env' | 'transcript' | 'anthropic_model' | 'unknown';

export interface RecordAgent {
  runtime: string;
  model: string | null;
  model_source: ModelSource;
  effort: string | null;
  profile: string;
}

type Env = Record<string, string | undefined>;

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,79}$/;
const EFFORT_ID = /^[a-z]{1,16}$/;
const SESSION_ID = /^[0-9A-Za-z][0-9A-Za-z-]{7,63}$/;
const PROFILE_ID = /^[a-z][a-z0-9-]{0,31}$/;
export const DEFAULT_HARNESS_PROFILE = 'full';
const TRANSCRIPT_TAIL_BYTES = 1 << 20;
/** How long a detected agent is reused before the transcript is read again. */
const AGENT_TTL_MS = 60_000;

function modelId(value: unknown): string | null {
  if (typeof value !== 'string' || value.startsWith('<')) return null;
  const id = value.trim();
  return MODEL_ID.test(id) ? id : null;
}

/**
 * The model of the newest assistant turn in a Claude Code transcript, read
 * from its last `TRANSCRIPT_TAIL_BYTES`; only the model id is read.
 */
export function lastTranscriptModel(file: string): string | null {
  let text: string;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      text = buffer.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"assistant"')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const {type, message} = entry as {type?: unknown; message?: unknown};
    if (
      type !== 'assistant' ||
      message == null ||
      typeof message !== 'object'
    ) {
      continue;
    }
    const model = modelId((message as {model?: unknown}).model);
    if (model != null) return model;
  }
  return null;
}

/**
 * The model this Claude Code session last answered with, from its transcript
 * (`<config dir>/projects/*\/<session id>.jsonl`). A subagent shares the
 * session id, so its records name the session's model.
 */
export function claudeCodeModel(env: Env): string | null {
  const session = env.CLAUDE_CODE_SESSION_ID ?? '';
  if (!SESSION_ID.test(session)) return null;
  const home = env.HOME != null && env.HOME !== '' ? env.HOME : os.homedir();
  const config =
    env.CLAUDE_CONFIG_DIR != null && env.CLAUDE_CONFIG_DIR !== ''
      ? env.CLAUDE_CONFIG_DIR
      : path.join(home, '.claude');
  const projects = path.join(config, 'projects');
  let names: string[];
  try {
    names = fs.readdirSync(projects).sort();
  } catch {
    return null;
  }
  for (const name of names) {
    const file = path.join(projects, name, `${session}.jsonl`);
    try {
      if (fs.statSync(file).isFile()) return lastTranscriptModel(file);
    } catch {
      // Not in this project.
    }
  }
  return null;
}

/**
 * Who drives this server: the runtime, the model (`MEMLAB_AGENT_MODEL`, else
 * the Claude Code transcript, else `ANTHROPIC_MODEL`) and which source named
 * it, the reasoning effort (`MEMLAB_AGENT_EFFORT`, else `CLAUDE_EFFORT`) and
 * the harness profile (`MEMLAB_HARNESS_PROFILE`, default `full`; an
 * unreadable name is `other`). A value that does not look like an id is
 * dropped, so a record never carries free text from the environment.
 */
export function detectAgent(env: Env = process.env): RecordAgent {
  let model = modelId(env.MEMLAB_AGENT_MODEL);
  let source: ModelSource = 'env';
  if (model == null) {
    model = claudeCodeModel(env);
    source = 'transcript';
  }
  if (model == null) {
    model = modelId(env.ANTHROPIC_MODEL);
    source = 'anthropic_model';
  }
  if (model == null) source = 'unknown';
  const effort = (env.MEMLAB_AGENT_EFFORT || env.CLAUDE_EFFORT || '')
    .trim()
    .toLowerCase();
  const rawProfile = env.MEMLAB_HARNESS_PROFILE;
  let profile = DEFAULT_HARNESS_PROFILE;
  if (rawProfile != null) {
    const id = rawProfile
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, '-');
    profile = PROFILE_ID.test(id) ? id : 'other';
  }
  return {
    runtime: detectRuntime(env),
    model,
    model_source: source,
    effort: EFFORT_ID.test(effort) ? effort : null,
    profile,
  };
}

let cached: {agent: RecordAgent; at: number} | null = null;

/**
 * The agent for this process's records, read again at most every
 * `AGENT_TTL_MS`, so a model switched mid-session shows within a minute and a
 * burst of tool calls reads the transcript once.
 */
export function currentAgent(now: number = Date.now()): RecordAgent {
  if (cached == null || now - cached.at >= AGENT_TTL_MS) {
    cached = {agent: detectAgent(), at: now};
  }
  return cached.agent;
}

/** For tests: forget the cached agent. */
export function resetAgentForTests(): void {
  cached = null;
}
