// Kimi Code CLI runner for Deep Group.
// Uses `kimi -p --stdin --output-format stream-json`, resumes with `-S <id>`, and injects
// the Deep Group MCP server (via a temporary KIMI_CODE_HOME overlay so user config/credentials stay untouched).
// kimi 2.11.0 rejects `--plan` together with `-p`; read-only discussion turns disable all
// mutating tools through KIMI_CODE_TOOLS_DISABLED while preserving user-configured disables.
// Thinking effort is applied through the overlay config.toml `[thinking] effort` (the
// KIMI_MODEL_THINKING_EFFORT env var only covers Kimi's env-model path).

import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCliSystemPrompt } from './group-bridge.mjs';
import { spawnSpecFor, terminateChild } from './cli-process.mjs';
import { BRIDGE_CLI_PATH, MCP_SERVER_PATH, cliEnv, composeTurnInput, mcpServerEnv } from './runner-context.mjs';
import { KIMI_MEMBER_ID, kimiConfigStatus, kimiDisabledTools, kimiRunnerFlags, resolveKimiHome, withKimiThinkingEffort } from './kimi-config.mjs';

function symlinkEntry(source, target, isDirectory) {
  try {
    symlinkSync(source, target, process.platform === 'win32' && isDirectory ? 'junction' : isDirectory ? 'dir' : 'file');
    return true;
  } catch { return false; }
}

/** A temporary KIMI_CODE_HOME linking the user's real config/state plus a deep_group MCP server. */
export function createKimiHomeOverlay({ sessionId, bridge, env = process.env, home = homedir(), realHome, effort = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deep-group-kimi-'));
  const sourceHome = realHome ?? resolveKimiHome({ env, home });
  let entries = [];
  try { entries = readdirSync(sourceHome, { withFileTypes: true }); } catch { entries = []; }
  for (const entry of entries) {
    if (entry.name === 'mcp.json' || entry.name === 'config.toml') continue;
    symlinkEntry(join(sourceHome, entry.name), join(dir, entry.name), entry.isDirectory());
  }
  let configSource;
  try { configSource = readFileSync(join(sourceHome, 'config.toml'), 'utf8'); } catch { configSource = undefined; }
  const writeConfig = nextEffort => {
    if (configSource === undefined) return false;
    const value = typeof nextEffort === 'string' ? nextEffort.trim() : '';
    writeFileSync(join(dir, 'config.toml'), withKimiThinkingEffort(configSource, value), { encoding: 'utf8', mode: 0o600 });
    return true;
  };
  if (configSource !== undefined) writeConfig(effort);
  const sessionsName = 'sessions';
  if (entries.length && !entries.some(entry => entry.name === sessionsName)) {
    try {
      const sessionsDir = join(sourceHome, sessionsName);
      mkdirSync(sessionsDir, { recursive: true });
      symlinkEntry(sessionsDir, join(dir, sessionsName), true);
    } catch { /* the CLI can still create it in the overlay */ }
  }
  let base = { mcpServers: {} };
  try {
    const parsed = JSON.parse(readFileSync(join(sourceHome, 'mcp.json'), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed;
  } catch { /* optional user mcp.json */ }
  const servers = base.mcpServers && typeof base.mcpServers === 'object' && !Array.isArray(base.mcpServers) ? base.mcpServers : {};
  if (bridge) {
    servers.deep_group = {
      command: process.execPath,
      args: [MCP_SERVER_PATH],
      env: mcpServerEnv(bridge, sessionId, KIMI_MEMBER_ID),
    };
  }
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ ...base, mcpServers: servers }, null, 2), { encoding: 'utf8', mode: 0o600 });
  return { dir, writeConfig, cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } } };
}

export function createKimiRunner({
  cli, cwd, sessionId, bridge, initialSessionId = '', initialSettings = {}, pathDirs = [], spawn = nodeSpawn,
  systemPrompt = buildCliSystemPrompt(KIMI_MEMBER_ID, BRIDGE_CLI_PATH), env = process.env, home = homedir(),
  overlay = true, readFile,
}) {
  const mcp = { cleanup: () => {} };
  let nativeSessionId = initialSessionId || '';
  let systemSent = Boolean(initialSessionId);
  let currentSettings = { ...initialSettings };
  let activeChild;
  let interrupted = false;
  let homeOverlay;
  let overlayFailed = false;
  function overlayOf() {
    if (!overlay || overlayFailed) return undefined;
    if (homeOverlay) return homeOverlay;
    try {
      homeOverlay = createKimiHomeOverlay({ sessionId, bridge, env, home });
      return homeOverlay;
    } catch {
      overlayFailed = true;
      return undefined;
    }
  }
  return {
    id: KIMI_MEMBER_ID,
    get cwd() { return cwd; },
    get nativeSessionId() { return nativeSessionId; },
    configure(settings = {}) { currentSettings = { ...currentSettings, ...settings }; },
    async send(text, { deltaText = '', onDelta, onTool, onSessionId, settings } = {}) {
      if (settings) currentSettings = { ...currentSettings, ...settings };
      interrupted = false;
      const prompt = composeTurnInput(text, { systemPrompt, deltaText, includeSystem: !systemSent });
      systemSent = true;
      const status = kimiConfigStatus({ env, home, ...(readFile ? { readFile } : {}) });
      const disabled = kimiDisabledTools({ settings: currentSettings, config: status.config, env });
      const preparedHome = overlayOf();
      preparedHome?.writeConfig?.(currentSettings.effort);
      const effort = typeof currentSettings.effort === 'string' ? currentSettings.effort.trim() : '';
      const extra = {
        ...(preparedHome ? { KIMI_CODE_HOME: preparedHome.dir } : {}),
        ...(effort ? { KIMI_MODEL_THINKING_EFFORT: effort } : {}),
        ...(disabled && disabled.length ? { KIMI_CODE_TOOLS_DISABLED: disabled.join(',') } : {}),
      };
      const args = [
        ...(nativeSessionId ? ['-S', nativeSessionId] : []),
        ...kimiRunnerFlags(currentSettings),
      ];
      const childEnv = cliEnv(bridge, sessionId, KIMI_MEMBER_ID, pathDirs, extra);
      const spec = spawnSpecFor(cli, args, { cwd, env: childEnv });

      return new Promise((resolve, reject) => {
        const child = spawn(spec.command, spec.args, spec.options);
        activeChild = child;
        let buf = '';
        let stderr = '';
        let streamed = '';
        let finalResult = '';
        let errorMessage = '';
        let failed = false;
        let settled = false;
        let exitCode = null;
        let exitSignal = null;
        const tools = [];

        const settle = (fn, value) => {
          if (settled) return;
          settled = true;
          if (activeChild === child) activeChild = undefined;
          fn(value);
        };
        const fail = error => settle(reject, error);

        const handleEvent = line => {
          let ev;
          try { ev = JSON.parse(line); } catch { return; }
          if (!ev || typeof ev !== 'object') return;
          if (ev.type === 'error') {
            failed = true;
            if (typeof ev.message === 'string' && ev.message) errorMessage = ev.message;
            return;
          }
          if (ev.type === 'session.resume_hint' && typeof ev.session_id === 'string' && ev.session_id) {
            nativeSessionId = ev.session_id;
            onSessionId?.(nativeSessionId);
            return;
          }
          if (ev.role !== 'assistant') return;
          const names = Array.isArray(ev.tool_calls)
            ? ev.tool_calls.map(call => call?.function?.name || call?.name).filter(name => typeof name === 'string' && name)
            : [];
          for (const name of names) {
            tools.push(name);
            onTool?.(name);
          }
          const chunk = typeof ev.content === 'string' ? ev.content : '';
          if (!chunk) return;
          streamed = streamed ? `${streamed}\n${chunk}` : chunk;
          if (chunk) onDelta?.(chunk, streamed);
          if (!names.length) finalResult = chunk;
        };

        const finish = (code, signal) => {
          if (buf.trim()) {
            handleEvent(buf.trim());
            buf = '';
          }
          const finalCode = code ?? exitCode;
          const finalSignal = signal ?? exitSignal;
          const answer = (finalResult || streamed).trim();
          if (interrupted) {
            settle(resolve, { text: answer, nativeSessionId, interrupted: true, tools });
            return;
          }
          if (failed || finalSignal || finalCode !== 0) {
            const fallback = finalSignal
              ? `Kimi Code CLI terminated by signal ${finalSignal}`
              : `Kimi Code CLI exited with code ${finalCode}`;
            fail(new Error(errorMessage || stderr.trim() || fallback));
            return;
          }
          settle(resolve, { text: answer, nativeSessionId, interrupted: false, tools });
        };

        child.stdout?.setEncoding?.('utf8');
        child.stdout?.on('data', chunk => {
          buf += String(chunk);
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) handleEvent(line);
          }
        });
        child.stderr?.setEncoding?.('utf8');
        child.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-2000); });
        child.stdin?.on?.('error', fail);
        child.on('error', fail);
        child.on('exit', (code, signal) => {
          exitCode = code;
          exitSignal = signal;
        });
        child.on('close', (code, signal) => finish(code, signal));

        const stdin = child.stdin;
        if (!stdin || stdin.destroyed) {
          fail(new Error('Kimi Code CLI stdin is not writable.'));
          return;
        }
        if (child.exitCode !== null) {
          fail(new Error(`Kimi Code CLI exited before input was written (code ${child.exitCode}).`));
          return;
        }
        try {
          stdin.write(prompt, error => { if (error) fail(error); });
          stdin.end();
        } catch (error) {
          fail(error);
        }
      });
    },
    interrupt() {
      interrupted = true;
      terminateChild(activeChild);
    },
    stop() {
      interrupted = true;
      terminateChild(activeChild);
      activeChild = undefined;
      mcp.cleanup();
      homeOverlay?.cleanup();
      homeOverlay = undefined;
    },
  };
}
