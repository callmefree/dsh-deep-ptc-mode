import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, lstatSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import { CLI_IDS, CLI_META, detectCli, detectClis } from '../lib/group/cli-detect.mjs';
import {
  KIMI_PLAN_DISABLED_TOOLS,
  kimiCatalogFromConfig,
  kimiConfigStatus,
  kimiDisabledTools,
  kimiRunnerFlags,
  parseKimiConfig,
  probeKimiOptions,
  resolveKimiHome,
  withKimiThinkingEffort,
} from '../lib/group/kimi-config.mjs';
import { createKimiHomeOverlay, createKimiRunner } from '../lib/group/kimi-runner.mjs';
import { createCliRunner } from '../lib/group/cli-runners.mjs';
import { resolveEffectiveSettings } from '../lib/group/cli-options.mjs';
import { createGroupManager } from '../lib/group/group-manager.mjs';
import { ALL_MEMBER_IDS, CLI_MEMBER_IDS, GROUP_EVENT, blankGroup, foldGroup, groupRecords, memberLabel } from '../lib/group/group-state.mjs';
import { buildCliSystemPrompt } from '../lib/group/group-bridge.mjs';
import { MCP_TOOLS } from '../lib/group/mcp-server.mjs';
import { BUILTIN_MEMBERS } from '../lib/team/team-ops.mjs';
import { agents } from '../lib/group-system/rules.mjs';
import { rosterOf } from '../lib/team/capacity.mjs';
import { createGroupUi } from '../src/client/group-ui.js';
import { createDictionaries } from '../src/client/i18n.js';

const noProbes = { windowsPathDirs: () => [], macPathDirs: () => [], msixCodexPath: () => '', npmGlobalRoot: () => '' };
const KIMI_CONFIG = [
  'default_model = "kimi-k3.2-flash"',
  'default_permission_mode = "manual"',
  '[providers.local]',
  'type = "openai"',
  'api_key = "never-return-this-api_key"',
  '[models."kimi-k3.2-flash"]',
  'provider = "local"',
  'model = "k3.2-flash"',
  'max_context_size = 262144',
  'display_name = "Kimi K3.2 Flash"',
  'support_efforts = ["low", "high", "max"]',
  'default_effort = "high"',
  '[tools]',
  'disabled = ["WebSearch", "mcp__other__*"]',
  '',
].join('\n');

function fakeChildProcess() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.killed = false;
  child.kill = () => { child.killed = true; closeChild(child, 0, 'SIGTERM'); };
  return child;
}

function closeChild(child, code, signal = null) {
  child.exitCode = code;
  child.emit('exit', code, signal);
  child.emit('close', code, signal);
}

test('Kimi config parser reads models and disables without copying api_key values', () => {
  const parsed = parseKimiConfig(KIMI_CONFIG);
  assert.equal(parsed.defaultModel, 'kimi-k3.2-flash');
  assert.equal(parsed.defaultPermissionMode, 'manual');
  assert.deepEqual(parsed.models.map(model => model.id), ['kimi-k3.2-flash']);
  assert.equal(parsed.models[0].name, 'Kimi K3.2 Flash');
  assert.equal(parsed.models[0].model, 'k3.2-flash');
  assert.equal(parsed.models[0].contextWindow, 262144);
  assert.equal(parsed.toolsDisabled.includes('WebSearch'), true);
  assert.equal(JSON.stringify(parsed).includes('never-return-this'), false);
  const override = parseKimiConfig([
    'default_model = "k3"',
    '[models."k3"]',
    'provider = "p"',
    'model = "m"',
    'display_name = "Old"',
    '[models."k3".overrides]',
    'display_name = "Kimi K3.2 Flash"',
    'max_context_size = 1000000',
    '',
  ].join('\n'));
  assert.equal(override.models[0].name, 'Kimi K3.2 Flash');
  assert.equal(override.models[0].contextWindow, 1000000);
});

test('Kimi availability and options use its own config and report missing config without throwing', () => {
  const home = '/home/me';
  const configPath = join(home, '.kimi-code', 'config.toml');
  const missing = kimiConfigStatus({ home, env: {}, readFile: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } });
  assert.equal(missing.ok, false);
  assert.match(missing.note, /missing/u);
  assert.match(missing.note, /\.kimi-code/u);
  const unconfigured = probeKimiOptions({ cli: { path: '/x/kimi', available: true }, home, env: {}, readFile: () => undefined });
  assert.equal(unconfigured.available, false);
  assert.match(unconfigured.error, /missing/u);
  assert.deepEqual(unconfigured.permissions.map(option => option.id), ['auto', 'plan']);
  const legacy = kimiConfigStatus({ home, env: {}, readFile: path => path.endsWith(join('.kimi', 'config.toml')) ? KIMI_CONFIG : undefined });
  assert.equal(legacy.ok, false);
  assert.match(legacy.note, /legacy/u);
  const status = kimiConfigStatus({ home, env: {}, readFile: path => path === configPath ? KIMI_CONFIG : undefined });
  assert.equal(status.ok, true);
  assert.equal(status.model, 'kimi-k3.2-flash');
  const catalog = probeKimiOptions({ cli: { path: '/x/kimi', available: true }, home, env: {}, readFile: path => path === configPath ? KIMI_CONFIG : undefined });
  assert.equal(catalog.available, true);
  assert.equal(catalog.source, 'kimi-config');
  assert.equal(catalog.defaultModel, 'kimi-k3.2-flash');
  assert.deepEqual(catalog.models.map(model => model.id), ['kimi-k3.2-flash']);
  assert.equal(catalog.defaultPermission, 'auto');
  assert.deepEqual(catalog.permissions.map(option => option.id), ['auto', 'plan']);
  assert.equal(JSON.stringify(catalog).includes('never-return-this'), false);
  const envCatalog = kimiCatalogFromConfig({ config: parseKimiConfig(''), env: { KIMI_MODEL_NAME: 'kimi-live', KIMI_MODEL_DISPLAY_NAME: 'Kimi Live' } });
  assert.equal(envCatalog.defaultModel, 'kimi-live');
  assert.equal(envCatalog.models[0].name, 'Kimi Live');
  assert.equal(resolveKimiHome({ env: { KIMI_CODE_HOME: '~/kimi' }, home: home }), join(home, 'kimi'));
});

test('Kimi catalog maps support_efforts/default_effort and overrides [thinking] effort', () => {
  const catalog = kimiCatalogFromConfig({ config: parseKimiConfig(KIMI_CONFIG), env: {} });
  const model = catalog.models[0];
  assert.deepEqual(model.efforts.map(item => item.id), ['low', 'high', 'max']);
  assert.equal(model.efforts.find(item => item.id === 'high').name, 'High');
  assert.equal(model.defaultEffort, 'high');
  assert.equal(catalog.defaultEffort, 'high');
  assert.equal(resolveEffectiveSettings('kimi', {}, catalog).effort, 'high');
  const fromThinking = kimiCatalogFromConfig({ config: parseKimiConfig(KIMI_CONFIG + '[thinking]\neffort = "low"\n'), env: {} });
  assert.equal(fromThinking.defaultEffort, 'low');
  const added = withKimiThinkingEffort(KIMI_CONFIG, 'max');
  assert.match(added, /\[thinking\]\neffort = "max"\n$/u);
  assert.equal(parseKimiConfig(added).thinkingEffort, 'max');
  assert.equal(parseKimiConfig(KIMI_CONFIG).thinkingEffort, '');
  const replaced = withKimiThinkingEffort(KIMI_CONFIG + '[thinking]\nenabled = true\neffort = "high"\n', 'low');
  assert.equal(parseKimiConfig(replaced).thinkingEffort, 'low');
  assert.match(replaced, /enabled = true/u);
  assert.equal(withKimiThinkingEffort(KIMI_CONFIG, ''), KIMI_CONFIG);
});

test('Kimi detection defaults to ~/.local/bin/kimi, honors overrides, and shows unconfigured reason', () => {
  assert.equal(CLI_IDS.at(-1), 'kimi');
  assert.equal(CLI_META.kimi.name, 'Kimi Code');
  const kimiPath = '/home/dsh/.local/bin/kimi';
  const base = { platform: 'linux', home: '/home/dsh', env: {}, where: () => [], probes: noProbes,
    exists: path => path === kimiPath, readFile: () => { throw new Error('ENOENT'); } };
  const missing = detectCli('kimi', base);
  assert.equal(missing.available, false);
  assert.equal(missing.path, kimiPath);
  assert.equal(missing.source, 'unconfigured');
  assert.match(missing.note, /not configured/u);
  const configFile = join('/home/dsh', '.kimi-code', 'config.toml');
  const ready = detectCli('kimi', { ...base, readFile: path => path === configFile ? KIMI_CONFIG : undefined });
  assert.equal(ready.available, true);
  assert.equal(ready.source, 'local-bin');
  assert.equal(ready.note, '');
  const customPath = '/opt/kimi/bin/kimi';
  const custom = detectCli('kimi', { ...base, exists: path => path === customPath, customPaths: { kimi: '/opt/kimi' },
    readFile: path => path === configFile ? KIMI_CONFIG : undefined });
  assert.equal(custom.available, true);
  assert.equal(custom.path, customPath);
  assert.equal(custom.source, 'config');
  const envOverride = detectCli('kimi', { ...base, exists: path => path === '/opt/kimi/bin/kimi',
    env: { DEEP_GROUP_KIMI_PATH: '/opt/kimi/bin/kimi' },
    readFile: path => path === configFile ? KIMI_CONFIG : undefined });
  assert.equal(envOverride.source, 'env');
});

test('Kimi runner flags and plan tool disabling match Kimi 2.11 print mode', () => {
  assert.deepEqual(kimiRunnerFlags({}), ['-p', '--stdin', '--output-format', 'stream-json']);
  assert.deepEqual(kimiRunnerFlags({ model: ' kimi-k3.2-flash ' }), ['-p', '--stdin', '--output-format', 'stream-json', '--model', 'kimi-k3.2-flash']);
  assert.equal(kimiRunnerFlags({ permission: 'plan' }).includes('--plan'), false, 'kimi 2.11 rejects --plan with -p');
  const config = parseKimiConfig(KIMI_CONFIG);
  assert.equal(kimiDisabledTools({ settings: { permission: 'auto' }, config, env: {} }), null);
  const disabled = kimiDisabledTools({ settings: { permission: 'plan' }, config, env: {} });
  for (const name of ['Write', 'Edit', 'Bash', 'Agent', 'AgentSwarm', 'WebSearch']) assert.ok(disabled.includes(name), name);
  for (const name of KIMI_PLAN_DISABLED_TOOLS) assert.ok(disabled.includes(name), name);
  for (const name of ['mcp__deep_group__deep_group_post_card', 'mcp__deep_group__deep_group_send_card', 'mcp__deep_group__deep_group_reply_card', 'mcp__deep_group__deep_group_delegate_task']) {
    assert.ok(disabled.includes(name), name);
  }
  assert.equal(disabled.includes('mcp__deep_group__deep_group_read_state'), false, 'read-only group tools stay available');
  const fromEnv = kimiDisabledTools({ settings: { permission: 'plan' }, config, env: { KIMI_CODE_TOOLS_DISABLED: 'Custom,Write' } });
  assert.equal(fromEnv[0], 'Custom');
  assert.equal(fromEnv.filter(name => name === 'Write').length, 1);
  assert.equal(fromEnv.includes('WebSearch'), false, 'env replaces config list but plan tools are appended');
});

test('Kimi runner parses real stream-json events and resumes with -S', async () => {
  const calls = [];
  const runner = createKimiRunner({
    cli: { path: '/fake/kimi', transport: 'binary' },
    cwd: process.cwd(),
    sessionId: 'sess-1',
    bridge: { url: 'http://127.0.0.1:9999', token: 'tok' },
    initialSettings: { model: 'kimi-k3.2-flash', permission: 'auto' },
    overlay: false,
    spawn: (_cmd, args, options) => {
      calls.push({ args: [...args], options });
      const child = fakeChildProcess();
      setImmediate(() => {
        child.stdout.write(JSON.stringify({ role: 'meta', type: 'system.version', version: '2.11.0' }) + '\n');
        child.stdout.write(JSON.stringify({ role: 'assistant', content: 'Let me read the file.', tool_calls: [{ type: 'function', id: 'call_1', function: { name: 'Read', arguments: '{"path":"a.txt"}' } }] }) + '\n');
        child.stdout.write(JSON.stringify({ role: 'tool', tool_call_id: 'call_1', content: '1\\tMOCK-READ-42' }) + '\n');
        child.stdout.write(JSON.stringify({ role: 'assistant', content: 'KIMI-TOOL-OK' }) + '\n');
        child.stdout.write(JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 'session_abc-123', command: 'kimi -r session_abc-123' }) + '\n');
        closeChild(child, 0);
      });
      return child;
    },
  });
  const deltas = [];
  const tools = [];
  const seen = [];
  const r1 = await runner.send('Inspect', { onDelta: (delta, full) => deltas.push([delta, full]), onTool: name => tools.push(name), onSessionId: id => seen.push(id) });
  assert.equal(r1.text, 'KIMI-TOOL-OK');
  assert.equal(r1.nativeSessionId, 'session_abc-123');
  assert.deepEqual(r1.tools, ['Read']);
  assert.deepEqual(tools, ['Read']);
  assert.deepEqual(deltas.map(row => row[0]), ['Let me read the file.', 'KIMI-TOOL-OK']);
  assert.deepEqual(seen, ['session_abc-123']);
  assert.ok(calls[0].args.includes('-p'));
  assert.ok(calls[0].args.includes('--stdin'));
  assert.equal(calls[0].args.includes('-S'), false);
  assert.equal(calls[0].args[calls[0].args.indexOf('--model') + 1], 'kimi-k3.2-flash');
  assert.match(calls[0].options.env.DEEP_GROUP_MEMBER, /kimi/u);
  assert.equal(calls[0].options.env.KIMI_CODE_TOOLS_DISABLED, undefined);
  const r2 = await runner.send('Discuss', { settings: { permission: 'plan' } });
  assert.ok(calls[1].args.includes('-S'));
  assert.equal(calls[1].args[calls[1].args.indexOf('-S') + 1], 'session_abc-123');
  assert.ok(calls[1].options.env.KIMI_CODE_TOOLS_DISABLED.includes('Write'));
  assert.ok(calls[1].options.env.KIMI_CODE_TOOLS_DISABLED.includes('Bash'));
  assert.ok(calls[1].options.env.KIMI_CODE_TOOLS_DISABLED.includes('mcp__deep_group__deep_group_delegate_task'));
  assert.equal(calls[1].options.env.KIMI_CODE_TOOLS_DISABLED.includes('Read'), false);
  runner.stop();
});

test('Kimi runner settles on close, flushes residual stdout, and reports signals', async () => {
  const runner = createKimiRunner({
    cli: { path: '/fake/kimi', transport: 'binary' },
    cwd: process.cwd(),
    sessionId: 'sess-close',
    bridge: { url: 'http://127.0.0.1:9', token: 'tok' },
    overlay: false,
    spawn: () => {
      const child = fakeChildProcess();
      setImmediate(() => {
        child.stdout.write(JSON.stringify({ role: 'assistant', content: 'EARLY' }) + '\n');
        child.exitCode = 0;
        child.emit('exit', 0, null);
        setTimeout(() => {
          child.stdout.write(JSON.stringify({ role: 'assistant', content: 'FINAL-AFTER-EXIT' }) + '\n'
            + JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 'session_tail' }));
          child.emit('close', 0, null);
        }, 10);
      });
      return child;
    },
  });
  const result = await runner.send('close check');
  assert.equal(result.text, 'FINAL-AFTER-EXIT');
  assert.equal(result.nativeSessionId, 'session_tail');
  runner.stop();

  const signalled = createKimiRunner({
    cli: { path: '/fake/kimi', transport: 'binary' },
    cwd: process.cwd(),
    sessionId: 'sess-signal',
    bridge: { url: 'http://127.0.0.1:9', token: 'tok' },
    overlay: false,
    spawn: () => {
      const child = fakeChildProcess();
      setImmediate(() => closeChild(child, null, 'SIGKILL'));
      return child;
    },
  });
  await assert.rejects(signalled.send('signal check'), /SIGKILL/u);
  signalled.stop();
});

test('Kimi runner rejects EPIPE, destroyed stdin, and stdin errors without crashing the host', async () => {
  const makeRunner = spawn => createKimiRunner({
    cli: { path: '/fake/kimi', transport: 'binary' },
    cwd: process.cwd(),
    sessionId: 'sess-epipe',
    bridge: { url: 'http://127.0.0.1:9', token: 'tok' },
    overlay: false,
    spawn,
  });
  const writeCallback = makeRunner(() => {
    const child = fakeChildProcess();
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    child.stdin.write = (_chunk, cb) => { setImmediate(() => cb?.(epipe)); return false; };
    return child;
  });
  await assert.rejects(writeCallback.send('epipe check'), /EPIPE/u);
  writeCallback.stop();
  const destroyed = makeRunner(() => {
    const child = fakeChildProcess();
    child.stdin.destroy();
    return child;
  });
  await assert.rejects(destroyed.send('destroyed check'), /stdin is not writable/u);
  destroyed.stop();
  const streamError = makeRunner(() => {
    const child = fakeChildProcess();
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    setImmediate(() => child.stdin.emit('error', epipe));
    return child;
  });
  await assert.rejects(streamError.send('stream error check'), /EPIPE/u);
  streamError.stop();
});

test('Kimi runner applies thinking effort through the overlay config.toml', async () => {
  const realHome = mkdtempSync(join(tmpdir(), 'kpt-kimi-effort-'));
  const parent = mkdtempSync(join(tmpdir(), 'kpt-kimi-effort-home-'));
  try {
    writeFileSync(join(realHome, 'config.toml'), KIMI_CONFIG, 'utf8');
    let overlayHome = '';
    let envEffort = '';
    let overlayConfig = '';
    const runner = createKimiRunner({
      cli: { path: '/fake/kimi', transport: 'binary' },
      cwd: process.cwd(),
      sessionId: 'sess-effort',
      bridge: { url: 'http://127.0.0.1:9', token: 'tok' },
      initialSettings: { model: 'kimi-k3.2-flash', effort: 'low', permission: 'auto' },
      env: { KIMI_CODE_HOME: realHome },
      home: parent,
      spawn: (_cmd, _args, options) => {
        overlayHome = options.env.KIMI_CODE_HOME;
        envEffort = options.env.KIMI_MODEL_THINKING_EFFORT;
        overlayConfig = readFileSync(join(overlayHome, 'config.toml'), 'utf8');
        const child = fakeChildProcess();
        setImmediate(() => closeChild(child, 0));
        return child;
      },
    });
    try {
      await runner.send('Effort check');
      assert.notEqual(overlayHome, realHome);
      assert.equal(envEffort, 'low');
      assert.equal(parseKimiConfig(overlayConfig).thinkingEffort, 'low');
      assert.equal(readFileSync(join(realHome, 'config.toml'), 'utf8'), KIMI_CONFIG, 'user config stays untouched');
    } finally { runner.stop(); }
  } finally {
    rmSync(realHome, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
  }
});

test('Kimi runner rejects failed turns and creates a scoped home overlay with deep_group MCP', async () => {
  const realHome = mkdtempSync(join(tmpdir(), 'kpt-kimi-real-'));
  const parent = mkdtempSync(join(tmpdir(), 'kpt-kimi-env-'));
  try {
    writeFileSync(join(realHome, 'config.toml'), KIMI_CONFIG, 'utf8');
    writeFileSync(join(realHome, 'mcp.json'), JSON.stringify({ mcpServers: { existing: { command: 'echo' } } }), 'utf8');
    mkdirSync(join(realHome, 'sessions'), { recursive: true });
    const overlay = createKimiHomeOverlay({
      sessionId: 'sess-overlay',
      bridge: { url: 'http://127.0.0.1:9', token: 'tok-1' },
      env: { KIMI_CODE_HOME: realHome },
      home: parent,
    });
    try {
      assert.notEqual(overlay.dir, realHome);
      assert.equal(lstatSync(join(overlay.dir, 'config.toml')).isSymbolicLink(), false);
      assert.equal(readFileSync(join(overlay.dir, 'config.toml'), 'utf8'), KIMI_CONFIG);
      overlay.writeConfig('low');
      assert.equal(parseKimiConfig(readFileSync(join(overlay.dir, 'config.toml'), 'utf8')).thinkingEffort, 'low');
      assert.equal(readFileSync(join(realHome, 'config.toml'), 'utf8'), KIMI_CONFIG, 'user config stays untouched');
      assert.equal(lstatSync(join(overlay.dir, 'sessions')).isSymbolicLink(), true);
      const mcp = JSON.parse(readFileSync(join(overlay.dir, 'mcp.json'), 'utf8'));
      assert.ok(mcp.mcpServers.existing);
      assert.equal(mcp.mcpServers.deep_group.command, process.execPath);
      assert.match(mcp.mcpServers.deep_group.args[0], /mcp-server\.mjs$/u);
      assert.equal(mcp.mcpServers.deep_group.env.DEEP_GROUP_MEMBER, 'kimi');
      assert.equal(mcp.mcpServers.deep_group.env.DEEP_GROUP_SESSION, 'sess-overlay');
      assert.equal(mcp.mcpServers.deep_group.env.DEEP_GROUP_URL, 'http://127.0.0.1:9');
    } finally { overlay.cleanup(); }
    assert.equal(existsSync(overlay.dir), false);
  } finally {
    rmSync(realHome, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
  }
  const runner = createCliRunner('kimi', {
    cli: { path: '/fake/kimi', transport: 'binary' },
    cwd: process.cwd(),
    sessionId: 'sess-error',
    bridge: { url: 'http://127.0.0.1:9', token: 'tok' },
    overlay: false,
    spawn: () => {
      const child = fakeChildProcess();
      setImmediate(() => {
        child.stdout.write(JSON.stringify({ type: 'error', code: 'occupied', message: 'Session is occupied' }) + '\n');
        closeChild(child, 0);
      });
      return child;
    },
  });
  assert.equal(runner.id, 'kimi');
  await assert.rejects(runner.send('test'), /occupied/u);
  runner.stop();
  const runner2 = createCliRunner('kimi', {
    cli: { path: '/fake/kimi', transport: 'binary' },
    cwd: process.cwd(),
    sessionId: 'sess-error-2',
    bridge: { url: 'http://127.0.0.1:9', token: 'tok' },
    overlay: false,
    spawn: () => {
      const child = fakeChildProcess();
      setImmediate(() => {
        child.stderr.write('error: No model configured.\n');
        closeChild(child, 1);
      });
      return child;
    },
  });
  await assert.rejects(runner2.send('test'), /No model configured/u);
  runner2.stop();
});

test('Kimi joins the built-in member registry, team roster, MCP schemas, prompt, and group UI', async () => {
  assert.ok(CLI_MEMBER_IDS.includes('kimi'));
  assert.ok(ALL_MEMBER_IDS.includes('kimi'));
  assert.equal(memberLabel('kimi'), 'Kimi Code');
  assert.equal(BUILTIN_MEMBERS.kimi.label, 'Kimi Code');
  assert.ok(agents.includes('kimi'));
  const roster = rosterOf({ members: {} }, {}, {}, {}, Date.now());
  assert.ok(roster.some(row => row.id === 'kimi'));
  const sendCard = MCP_TOOLS.find(tool => tool.name === 'deep_group_send_card');
  assert.ok(sendCard.inputSchema.properties.to.enum.includes('kimi'));
  const delegate = MCP_TOOLS.find(tool => tool.name === 'deep_group_delegate_task');
  assert.ok(delegate.inputSchema.properties.to.enum.includes('kimi'));
  assert.match(buildCliSystemPrompt('kimi', ''), /antigravity, kimi, all/u);
  let state = blankGroup();
  let seq = 1;
  for (const data of [groupRecords.wake('kimi', '/fake/kimi'), groupRecords.memberState('kimi', { model: 'kimi-k3.2-flash', permission: 'auto' }),
    groupRecords.message('kimi', { id: 'm1', role: 'assistant', from: 'kimi', to: 'user', text: 'KIMI-OK' })]) {
    state = foldGroup(state, { type: GROUP_EVENT, seq: seq++, data });
  }
  assert.equal(state.members.kimi.awake, true);
  assert.equal(state.members.kimi.model, 'kimi-k3.2-flash');
  assert.equal(state.threads.kimi[0].text, 'KIMI-OK');

  const zh = createDictionaries().zh;
  const en = createDictionaries().en;
  assert.equal(zh.groupTabKimi, 'Kimi 对话');
  assert.equal(en.groupTabKimi, 'Kimi Chat');
  const h = React.createElement;
  const t = key => ({ groupTabKimi: key, groupNotConfigured: key, groupNotFound: key })[key] ?? key;
  const { DeepGroupHeaderButton, GROUP_STORE } = createGroupUi({ React, h, ReactDOM: undefined,
    tf: (_t, key) => key, projectionValue: (fn, key) => fn?.(key), useFeatures: () => ({ effective: () => true }), openTab: async () => true });
  GROUP_STORE.setClis([{ id: 'kimi', name: 'Kimi Code', available: false, appOnly: false, path: '/home/dsh/.local/bin/kimi', source: 'unconfigured', note: 'Kimi Code is not configured: /home/dsh/.kimi-code/config.toml is missing.' }]);
  const proj = { v: 1, seq: 1, awake: [], members: {}, threads: {}, cards: [], authorizations: {} };
  const useProjection = key => key === 'agentPreset' ? 'deep-ptc' : key === 'deepPtcGroup' ? proj : undefined;
  let tree;
  TestRenderer.act(() => { tree = TestRenderer.create(h(DeepGroupHeaderButton, { sessionId: 'kp-ui', useProjection, form: undefined, t })); });
  TestRenderer.act(() => { tree.root.findByProps({ className: 'dpt-dg-trigger' }).props.onClick(); });
  const rendered = JSON.stringify(tree.toJSON());
  assert.match(rendered, /Kimi Code/u);
  assert.match(rendered, /not configured/u);
  assert.match(rendered, /groupNotConfigured/u);
  tree.unmount();

  // manager wake/send/discussion settings for Kimi
  let mgrState = blankGroup();
  let mseq = 1;
  const session = { id: 'sess-kimi-mgr', cwd: process.cwd(), header: {} };
  const ctx = { logger: { warn() {} }, get: name => name === 'agents' ? { get: id => id === session.id ? { session: session } : undefined } : undefined };
  const captured = [];
  const manager = createGroupManager({
    ctx,
    store: { read: () => mgrState, append: (_s, data) => { mgrState = foldGroup(mgrState, { type: GROUP_EVENT, seq: mseq++, data }); } },
    detect: () => [{ id: 'kimi', name: 'Kimi Code', available: true, appOnly: false, path: '/fake/kimi', transport: 'binary', source: 'test', note: '' }],
    startBridge: async () => ({ url: 'http://127.0.0.1:1', token: 't', close: async () => {} }),
    probeOptions: async () => kimiCatalogFromConfig({ config: parseKimiConfig(KIMI_CONFIG), env: {} }),
    runnerFactory: (member, options) => {
      const row = { member, initialSettings: options.initialSettings, turns: [], stop() {} };
      captured.push(row);
      return { id: member, get cwd() { return options.cwd; }, configure() {},
        async send(text, input) { row.turns.push({ text, settings: input.settings }); return { text: 'ok', nativeSessionId: 'session_mgr', tools: [] }; },
        interrupt() {}, stop() {} };
    },
  });
  try {
    await manager.loadCatalog('kimi', { session: session });
    await manager.wake(session, 'kimi');
    assert.ok(manager.snapshotOf(session.id).awake.includes('kimi'));
    await manager.sendToCli(session, 'kimi', 'hello');
    assert.equal(captured[0].member, 'kimi');
    assert.equal(captured[0].initialSettings.effort, 'high');
    assert.equal(captured[0].turns[0].settings.permission, 'auto');
    assert.equal(captured[0].turns[0].settings.model, 'kimi-k3.2-flash');
    await manager.sendToCli(session, 'kimi', 'discuss only', { role: 'consultation', from: 'codex' });
    assert.equal(captured[0].turns[1].settings.permission, 'plan');
  } finally { await manager.dispose(); }
});
