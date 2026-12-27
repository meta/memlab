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
 * Unit tests for the agent a session record names (`agent-attribution.ts`):
 * the model, effort and harness profile, read the way the harness's
 * `run_record.detect_agent` reads them.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import {test} from 'node:test';
import os from 'os';
import path from 'path';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'agent-attribution.js'))) {
  console.error(
    'check-agent-attribution: dist/agent-attribution.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {detectAgent, currentAgent, resetAgentForTests} = await load(
  'agent-attribution.js',
);
const {noteRecord, resetRecordFilesForTests} = await load('session-record.js');

const SESSION = '9372c1e1-a0f4-4741-bec4-0cb8977f6a6e';

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-agent-'));
}

function transcript(config, lines, project = '-p') {
  const dir = path.join(config, 'projects', project);
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(
    path.join(dir, `${SESSION}.jsonl`),
    lines
      .map(line => (typeof line === 'string' ? line : JSON.stringify(line)))
      .join('\n') + '\n',
  );
}

test('the model is the newest assistant turn of the transcript', () => {
  const home = tmpdir();
  transcript(path.join(home, '.claude'), [
    {type: 'assistant', message: {model: 'claude-sonnet-5-6'}},
    {type: 'user', message: {content: 'hi'}},
    {type: 'assistant', message: {model: 'claude-opus-5-5'}},
    {type: 'assistant', message: {model: '<synthetic>'}},
    '["assistant"]',
    'not json, but names an assistant',
  ]);
  const env = {
    HOME: home,
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: SESSION,
  };
  assert.deepEqual(detectAgent({...env, CLAUDE_EFFORT: 'High'}), {
    runtime: 'claude-code',
    model: 'claude-opus-5-5',
    model_source: 'transcript',
    effort: 'high',
    profile: 'full',
  });
  const named = detectAgent({...env, MEMLAB_AGENT_MODEL: 'gpt-6-astra'});
  assert.equal(named.model, 'gpt-6-astra');
  assert.equal(named.model_source, 'env');
});

test('the transcript is found under CLAUDE_CONFIG_DIR', () => {
  const config = tmpdir();
  transcript(config, [{type: 'assistant', message: {model: 'm-1'}}], '-q');
  const agent = detectAgent({
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_SESSION_ID: SESSION,
  });
  assert.equal(agent.model, 'm-1');
});

test('without a transcript the model falls back, then is unknown', () => {
  const home = tmpdir();
  const env = {HOME: home, CLAUDE_CODE_SESSION_ID: SESSION};
  const fallback = detectAgent({...env, ANTHROPIC_MODEL: 'claude-x'});
  assert.equal(fallback.model, 'claude-x');
  assert.equal(fallback.model_source, 'anthropic_model');
  const unknown = detectAgent(env);
  assert.equal(unknown.model, null);
  assert.equal(unknown.model_source, 'unknown');
  assert.equal(unknown.runtime, 'other');
});

test('unreadable values are not recorded', () => {
  const home = tmpdir();
  const agent = detectAgent({
    HOME: home,
    CLAUDE_CODE_SESSION_ID: '../../etc',
    MEMLAB_AGENT_MODEL: 'has space',
    MEMLAB_AGENT_EFFORT: 'max!',
    MEMLAB_HARNESS_PROFILE: 'Lean',
  });
  assert.equal(agent.model, null);
  assert.equal(agent.effort, null);
  assert.equal(agent.profile, 'lean');
  assert.equal(
    detectAgent({HOME: home, MEMLAB_HARNESS_PROFILE: 'a/b'}).profile,
    'other',
  );
});

test('every session record names the agent', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'records.jsonl');
  const saved = {...process.env};
  try {
    process.env.MEMLAB_RECORD_FILE = file;
    process.env.MEMLAB_AGENT_MODEL = 'm-2';
    process.env.MEMLAB_HARNESS_PROFILE = 'lean';
    resetRecordFilesForTests();
    resetAgentForTests();
    assert.equal(noteRecord('memlab_test', 'tool_call', {ms: 1}, null), true);
    const record = JSON.parse(fs.readFileSync(file, 'utf8').trim());
    assert.equal(record.agent.model, 'm-2');
    assert.equal(record.agent.model_source, 'env');
    assert.equal(record.agent.profile, 'lean');
  } finally {
    process.env = saved;
    resetRecordFilesForTests();
    resetAgentForTests();
  }
});

test('the agent is cached for a minute', () => {
  const saved = {...process.env};
  try {
    resetAgentForTests();
    process.env.MEMLAB_AGENT_MODEL = 'first';
    assert.equal(currentAgent(1_000).model, 'first');
    process.env.MEMLAB_AGENT_MODEL = 'second';
    assert.equal(currentAgent(30_000).model, 'first');
    assert.equal(currentAgent(61_000).model, 'second');
  } finally {
    process.env = saved;
    resetAgentForTests();
  }
});
