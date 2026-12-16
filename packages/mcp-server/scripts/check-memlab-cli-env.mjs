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
 * memlab-cli passes a launcher's `memlab-cli.env` defaults to the server it
 * starts, for each `MEMLAB_*` variable the environment does not set.
 *
 *   node scripts/check-memlab-cli-env.mjs
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import {spawnSync} from 'child_process';
import fs from 'fs';
import {after, test} from 'node:test';
import os from 'os';
import path from 'path';
import {fileURLToPath} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'bin', 'memlab-cli.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-env-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

// Answers `env` with the MEMLAB_* variables it was started with.
const fake = path.join(tmp, 'fake-server.mjs');
fs.writeFileSync(
  fake,
  [
    "import readline from 'readline';",
    'const send = m => process.stdout.write(JSON.stringify({jsonrpc: "2.0", ...m}) + "\\n");',
    'readline.createInterface({input: process.stdin}).on("line", line => {',
    '  const {id, method} = JSON.parse(line);',
    '  if (id == null) return;',
    '  if (method === "initialize") return send({id, result: {protocolVersion: "2024-11-05", capabilities: {}, serverInfo: {name: "fake", version: "1"}}});',
    '  if (method === "tools/list") return send({id, result: {tools: []}});',
    '  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^MEMLAB_(FAMILIES_DIR|FRAMEWORK_BUFFERS|RECORD_FILE)$/.test(k)));',
    '  send({id, result: {content: [{type: "text", text: JSON.stringify(env)}]}});',
    '});',
  ].join('\n'),
);

const homeFile = path.join(os.homedir(), '.memlab-mcp', 'memlab-cli.env');
fs.mkdirSync(path.dirname(homeFile), {recursive: true});
fs.writeFileSync(
  homeFile,
  [
    '# written by a launcher',
    'MEMLAB_FAMILIES_DIR=/opt/refs:/home/u/memory',
    'MEMLAB_FRAMEWORK_BUFFERS=/opt/buffers.json',
    'MEMLAB_RECORD_FILE=/tmp/not-a-default.jsonl',
    'PATH=/nowhere',
  ].join('\n'),
);

function serverEnv(extraEnv = {}, cmd = 'call') {
  const env = {...process.env, MEMLAB_MCP_SERVER: fake, ...extraEnv};
  const res = spawnSync(process.execPath, [cli, cmd, '--json', 'env', '{}'], {
    env,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(JSON.parse(res.stdout)[0].text);
}

test('the defaults file sets what the environment leaves unset', () => {
  assert.deepEqual(serverEnv(), {
    MEMLAB_FAMILIES_DIR: '/opt/refs:/home/u/memory',
    MEMLAB_FRAMEWORK_BUFFERS: '/opt/buffers.json',
  });
});

test('the environment wins, even with an empty value', () => {
  assert.deepEqual(
    serverEnv({MEMLAB_FAMILIES_DIR: '/mine', MEMLAB_FRAMEWORK_BUFFERS: ''}),
    {MEMLAB_FAMILIES_DIR: '/mine', MEMLAB_FRAMEWORK_BUFFERS: ''},
  );
});

test('MEMLAB_CLI_ENV_FILE names another file, and empty reads none', () => {
  const other = path.join(tmp, 'other.env');
  fs.writeFileSync(other, 'MEMLAB_FAMILIES_DIR=/other\n');
  assert.deepEqual(serverEnv({MEMLAB_CLI_ENV_FILE: other}), {
    MEMLAB_FAMILIES_DIR: '/other',
  });
  assert.deepEqual(serverEnv({MEMLAB_CLI_ENV_FILE: ''}), {});
});

test('doctor names the file and what it applied', () => {
  const res = spawnSync(process.execPath, [cli, 'doctor', '--json'], {
    env: {...process.env, MEMLAB_MCP_SERVER: fake},
    encoding: 'utf8',
  });
  const report = JSON.parse(res.stdout);
  assert.equal(report.env_defaults.file, homeFile);
  assert.deepEqual(Object.keys(report.env_defaults.applied).sort(), [
    'MEMLAB_FAMILIES_DIR',
    'MEMLAB_FRAMEWORK_BUFFERS',
  ]);
});

test('an unreadable defaults file is named, not passed over in silence', () => {
  const missing = path.join(tmp, 'typo', 'memlab-cli.env');
  const env = {
    ...process.env,
    MEMLAB_MCP_SERVER: fake,
    MEMLAB_CLI_ENV_FILE: missing,
  };
  const res = spawnSync(process.execPath, [cli, 'doctor', '--json'], {
    env,
    encoding: 'utf8',
  });
  const report = JSON.parse(res.stdout);
  assert.equal(report.env_defaults.file, missing);
  assert.equal(report.env_defaults.error, 'ENOENT');
  assert.deepEqual(report.env_defaults.applied, {});
  const text = spawnSync(process.execPath, [cli, 'doctor'], {
    env,
    encoding: 'utf8',
  }).stdout;
  assert.match(
    text,
    /^env defaults: .*typo\/memlab-cli\.env — UNREADABLE \(ENOENT\); none applied$/m,
  );
  const call = spawnSync(
    process.execPath,
    [cli, 'call', '--json', 'env', '{}'],
    {
      env,
      encoding: 'utf8',
    },
  );
  assert.equal(call.status, 0, call.stderr);
  assert.match(
    call.stderr,
    /cannot read env defaults .*typo\/memlab-cli\.env \(ENOENT\)/,
  );
});

test('NODE_PATH defaults to the installed server modules when unset', () => {
  const nodePathServer = path.join(tmp, 'node-path-server.mjs');
  fs.writeFileSync(
    nodePathServer,
    fs
      .readFileSync(fake, 'utf8')
      .replace(
        'const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^MEMLAB_(FAMILIES_DIR|FRAMEWORK_BUFFERS|RECORD_FILE)$/.test(k)));',
        'const env = {NODE_PATH: process.env.NODE_PATH ?? null};',
      ),
  );
  const modules = path.join(os.homedir(), '.memlab-mcp', 'node_modules');
  fs.mkdirSync(modules, {recursive: true});
  const run = extra => {
    const env = {...process.env, MEMLAB_MCP_SERVER: nodePathServer, ...extra};
    if (extra.NODE_PATH === undefined) delete env.NODE_PATH;
    const res = spawnSync(
      process.execPath,
      [cli, 'call', '--json', 'env', '{}'],
      {
        env,
        encoding: 'utf8',
      },
    );
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(JSON.parse(res.stdout)[0].text).NODE_PATH;
  };
  assert.equal(run({NODE_PATH: undefined}), modules);
  assert.equal(run({NODE_PATH: ''}), modules);
  assert.equal(run({NODE_PATH: '/mine'}), '/mine');
});

test('doctor reports the plugin version and whether its bundled server runs', () => {
  const plugin = path.join(tmp, 'plugin');
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), {recursive: true});
  fs.mkdirSync(path.join(plugin, 'server'), {recursive: true});
  fs.writeFileSync(
    path.join(plugin, '.claude-plugin', 'plugin.json'),
    JSON.stringify({name: 'p', version: '3.4.5'}),
  );
  fs.writeFileSync(path.join(plugin, 'server', 'memlab-cli.js'), '');
  const doctor = bundled => {
    fs.writeFileSync(
      path.join(plugin, 'server', 'package.json'),
      JSON.stringify({name: 'memlab-mcp', version: bundled}),
    );
    const res = spawnSync(process.execPath, [cli, 'doctor', '--json'], {
      env: {...process.env, MEMLAB_MCP_SERVER: fake, MEMLAB_PLUGIN_DIR: plugin},
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  const same = doctor('1');
  assert.equal(same.plugin_version, '3.4.5');
  assert.equal(same.plugin_server_version, '1');
  assert.equal(same.server_version, '1');
  assert.equal(same.version_match, true);
  assert.equal(doctor('2').version_match, false);
  const none = spawnSync(process.execPath, [cli, 'doctor', '--json'], {
    env: {
      ...process.env,
      MEMLAB_MCP_SERVER: fake,
      MEMLAB_PLUGIN_DIR: path.join(tmp, 'nowhere'),
    },
    encoding: 'utf8',
  });
  const report = JSON.parse(none.stdout);
  assert.equal(report.plugin_version, null);
  assert.equal(report.version_match, null);
});

test('doctor text says whether the plugin matches, or that none was found', () => {
  const plugin = path.join(tmp, 'plugin-text');
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), {recursive: true});
  fs.mkdirSync(path.join(plugin, 'server'), {recursive: true});
  fs.writeFileSync(
    path.join(plugin, '.claude-plugin', 'plugin.json'),
    JSON.stringify({name: 'p', version: '3.4.5'}),
  );
  fs.writeFileSync(path.join(plugin, 'server', 'memlab-cli.js'), '');
  fs.writeFileSync(
    path.join(plugin, 'server', 'package.json'),
    JSON.stringify({name: 'memlab-mcp', version: '1'}),
  );
  const text = pluginDir =>
    spawnSync(process.execPath, [cli, 'doctor'], {
      env: {
        ...process.env,
        MEMLAB_MCP_SERVER: fake,
        MEMLAB_PLUGIN_DIR: pluginDir,
      },
      encoding: 'utf8',
    }).stdout;
  assert.match(
    text(plugin),
    /^plugin: 3\.4\.5, bundles server 1 — matches the running server$/m,
  );
  assert.match(
    text(path.join(tmp, 'nowhere')),
    /^plugin: not found at .*nowhere — set MEMLAB_PLUGIN_DIR/m,
  );
  assert.match(
    text(plugin),
    /^env defaults: .*\(MEMLAB_FAMILIES_DIR=\/opt\/refs:\/home\/u\/memory, MEMLAB_FRAMEWORK_BUFFERS=\/opt\/buffers\.json\)$/m,
  );
});
