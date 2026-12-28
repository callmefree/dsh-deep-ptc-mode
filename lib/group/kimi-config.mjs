// Kimi Code CLI configuration and options for Deep Group.
// Parses only the fields Deep Group needs from the user's own ~/.kimi-code/config.toml
// (KIMI_CODE_HOME overrides the directory). Credential fields are never read or returned.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

// Tools Kimi's print mode may use that can modify files or start other work.
// Discussion turns (permission=plan) disable these because kimi 2.11.0 rejects
// `--plan` together with `-p`; the remaining built-in tools are read-only.
// The injected deep_group MCP server also exposes mutating card/task tools, so
// plan turns disable those while leaving read-only group access available.
export const KIMI_PLAN_DISABLED_TOOLS = Object.freeze([
  'Write',
  'Edit',
  'Bash',
  'Agent',
  'AgentSwarm',
  'TaskStop',
  'CronCreate',
  'CronDelete',
  'ExitPlanMode',
  'mcp__deep_group__deep_group_post_card',
  'mcp__deep_group__deep_group_send_card',
  'mcp__deep_group__deep_group_reply_card',
  'mcp__deep_group__deep_group_delegate_task',
]);

export const KIMI_MEMBER_ID = 'kimi';

/** Resolve the data/config root Kimi Code CLI itself uses. */
export function resolveKimiHome({ env = process.env, home = homedir() } = {}) {
  const raw = typeof env?.KIMI_CODE_HOME === 'string' ? env.KIMI_CODE_HOME.trim() : '';
  if (!raw) return join(home, '.kimi-code');
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(home, raw.slice(2));
  return isAbsolute(raw) ? raw : resolve(raw);
}

function unquote(text) {
  const value = String(text ?? '').trim();
  if (value.length >= 2 && value[0] === '"' && value.at(-1) === '"') {
    try { return JSON.parse(value); } catch { return value.slice(1, -1); }
  }
  if (value.length >= 2 && value[0] === "'" && value.at(-1) === "'") return value.slice(1, -1);
  return value;
}

function stripComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (quote === '"' && c === '\\') { i++; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '#') return line.slice(0, i);
  }
  return line;
}

function splitTop(text, separator = ',') {
  const parts = [];
  let quote = '';
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (quote === '"' && c === '\\') { i++; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '[' || c === '{') depth += 1;
    else if (c === ']' || c === '}') depth -= 1;
    else if (c === separator && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts;
}

function splitKeyValue(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (quote === '"' && c === '\\') { i++; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '=') return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
  }
  return [line.trim(), undefined];
}

function parseValue(raw) {
  const value = String(raw ?? '').trim();
  if (value === '') return '';
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    return splitTop(inner).map(part => parseValue(part.trim())).filter(item => item !== '');
  }
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) return unquote(value);
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/u.test(value)) return Number(value);
  return value;
}

function parseKeyPath(header) {
  const raw = header.trim().replace(/^\[+/, '').replace(/\]+$/, '');
  const parts = splitTop(raw, '.');
  return parts.map(part => unquote(part.trim())).filter(Boolean);
}

/**
 * Parse the subset of TOML Kimi Code configuration Deep Group uses.
 * Unknown fields are ignored; secret values are never copied into the result.
 */
export function parseKimiConfig(text) {
  const sections = new Map([['', {}]]);
  let current = '';
  let pending = '';
  let depth = 0;
  const flush = () => {
    const raw = pending;
    pending = '';
    depth = 0;
    const line = raw.trim();
    if (!line) return;
    if (line.startsWith('[') && line.endsWith(']')) {
      const path = parseKeyPath(line);
      current = path.join('\u0000');
      if (!sections.has(current)) sections.set(current, {});
      return;
    }
    const [rawKey, rawValue] = splitKeyValue(line);
    if (rawKey === undefined || rawValue === undefined) return;
    const key = unquote(rawKey);
    if (!key) return;
    const bucket = sections.get(current);
    bucket[key] = parseValue(rawValue);
  };
  const lines = String(text ?? '').split(/\r?\n/u);
  for (const physical of lines) {
    const line = stripComment(physical);
    if (!pending.trim() && !line.trim()) continue;
    pending = pending ? pending + '\n' + line : line;
    let quote = '';
    depth = 0;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote) {
        if (quote === '"' && c === '\\') { i++; continue; }
        if (c === quote) quote = '';
        continue;
      }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === '[') depth += 1;
      else if (c === ']') depth -= 1;
    }
    if (depth > 0) continue;
    flush();
  }
  if (pending.trim()) flush();

  const top = sections.get('') ?? {};
  const overrides = new Map();
  const modelSections = [];
  for (const [section, values] of sections) {
    if (!section) continue;
    const path = section.split('\u0000');
    if (path[0] !== 'models' || path.length < 2) continue;
    if (path.length === 3 && path[2] === 'overrides') { overrides.set(path[1], values); continue; }
    if (path.length !== 2) continue;
    modelSections.push([path[1], values]);
  }
  const models = [];
  for (const [alias, values] of modelSections) {
    const fields = { ...values };
    const override = overrides.get(alias);
    if (override) Object.assign(fields, override);
    const asString = value => (typeof value === 'string' ? value.trim() : '');
    const asStringList = value => (Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()) : []);
    const contextWindow = Number.isSafeInteger(fields.max_context_size) && fields.max_context_size > 0 ? fields.max_context_size : undefined;
    models.push({
      id: alias,
      provider: asString(fields.provider),
      model: asString(fields.model),
      name: asString(fields.display_name) || alias,
      ...(contextWindow ? { contextWindow } : {}),
      capabilities: asStringList(fields.capabilities),
      supportEfforts: asStringList(fields.support_efforts),
      defaultEffort: asString(fields.default_effort),
    });
  }
  const tools = sections.get('tools') ?? {};
  const thinking = sections.get('thinking') ?? {};
  const str = value => (typeof value === 'string' ? value.trim() : '');
  const toolsDisabled = Array.isArray(tools.disabled)
    ? tools.disabled.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim())
    : [];
  return {
    defaultModel: str(top.default_model) || str(top.model) || '',
    defaultPermissionMode: str(top.default_permission_mode) || 'manual',
    defaultPlanMode: top.default_plan_mode === true,
    thinkingEffort: str(thinking.effort) || '',
    toolsDisabled,
    models,
  };
}

/**
 * Return config.toml text with the global `[thinking] effort` overridden.
 * Kimi Code 2.11 applies `[thinking] effort` to custom providers; the
 * KIMI_MODEL_THINKING_EFFORT override only affects the env-model path.
 */
export function withKimiThinkingEffort(text, effort) {
  const value = typeof effort === 'string' ? effort.trim() : '';
  if (!value) return String(text ?? '');
  const source = String(text ?? '');
  const literal = JSON.stringify(value);
  const lines = source.split(/\r?\n/u);
  const headerRe = /^\s*\[\s*thinking\s*\]\s*(?:#.*)?$/u;
  const start = lines.findIndex(line => headerRe.test(line));
  if (start < 0) {
    return `${source}${source && !/\n$/u.test(source) ? '\n' : ''}[thinking]\neffort = ${literal}\n`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/u.test(lines[i])) { end = i; break; }
  }
  for (let i = start + 1; i < end; i++) {
    if (/^\s*effort\s*=/u.test(lines[i])) {
      lines[i] = `effort = ${literal}`;
      return lines.join('\n');
    }
  }
  lines.splice(start + 1, 0, `effort = ${literal}`);
  return lines.join('\n');
}

function defaultReadFile(path) {
  try { return readFileSync(path, 'utf8'); } catch { return undefined; }
}

/** Whether Kimi's own configuration can run a model. Never throws. */
export function kimiConfigStatus({ env = process.env, home = homedir(), readFile = defaultReadFile } = {}) {
  const read = path => { try { const value = readFile(path); return typeof value === 'string' ? value : undefined; } catch { return undefined; } };
  const envModel = typeof env?.KIMI_MODEL_NAME === 'string' ? env.KIMI_MODEL_NAME.trim() : '';
  const homeDir = resolveKimiHome({ env, home });
  const configPath = join(homeDir, 'config.toml');
  if (envModel) {
    if (typeof env?.KIMI_MODEL_API_KEY !== 'string' || !env.KIMI_MODEL_API_KEY.trim()) {
      return { ok: false, path: configPath, note: 'Kimi Code environment model KIMI_MODEL_NAME is missing KIMI_MODEL_API_KEY.' };
    }
    return { ok: true, path: 'environment:KIMI_MODEL_NAME', model: envModel, homeDir, config: {
      defaultModel: envModel, defaultPermissionMode: 'auto', defaultPlanMode: false, thinkingEffort: '', toolsDisabled: [],
      models: [{ id: envModel, provider: '', model: envModel, name: env.KIMI_MODEL_DISPLAY_NAME || envModel, capabilities: [], supportEfforts: [], defaultEffort: env.KIMI_MODEL_THINKING_EFFORT || '' }],
    } };
  }
  const text = read(configPath);
  if (text === undefined) {
    const legacyPath = join(home, '.kimi', 'config.toml');
    const legacy = read(legacyPath);
    const note = legacy !== undefined
      ? `Kimi Code configuration missing at ${configPath}; found legacy ${legacyPath}. Kimi Code 2.11 reads config.toml under ~/.kimi-code or KIMI_CODE_HOME.`
      : `Kimi Code is not configured: ${configPath} is missing. Run \`kimi login\` or create config.toml with a model.`;
    return { ok: false, path: configPath, note, homeDir, legacyFound: legacy !== undefined };
  }
  const config = parseKimiConfig(text);
  if (!config.defaultModel) {
    return { ok: false, path: configPath, note: `Kimi Code configuration ${configPath} has no default_model/model. Run \`kimi login\` or set default_model.`, homeDir, config };
  }
  return { ok: true, path: configPath, model: config.defaultModel, homeDir, config };
}

/** Deep Group permission choices Kimi's print transport can enforce. */
export function kimiPermissions() {
  return [
    {
      id: 'auto',
      name: 'Auto (print)',
      description: 'Non-interactive print mode runs regular tools automatically; Kimi guards and deny rules still apply.',
      isAutoReview: true,
    },
    {
      id: 'plan',
      name: 'Plan Only',
      description: 'Read-only discussion: write, shell, background, subagent and Deep Group card/task tools are disabled.',
    },
  ];
}

export function kimiCatalogFromConfig({ config, env = process.env } = {}) {
  const parsed = config ?? parseKimiConfig('');
  const configEffort = typeof parsed.thinkingEffort === 'string' ? parsed.thinkingEffort.trim() : '';
  const effortOption = id => {
    const known = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', ultra: 'Ultra', max: 'Max', persistent: 'Persistent' };
    const key = String(id).toLowerCase();
    return { id, name: known[key] || id, description: '' };
  };
  const effortsFrom = ids => {
    const efforts = [];
    const seen = new Set();
    for (const raw of Array.isArray(ids) ? ids : []) {
      const id = typeof raw === 'string' ? raw.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      efforts.push(effortOption(id));
    }
    return efforts;
  };
  const pickDefaultEffort = (efforts, ...candidates) => {
    const available = new Set(efforts.map(effort => effort.id));
    for (const candidate of candidates) {
      const id = typeof candidate === 'string' ? candidate.trim() : '';
      if (id && available.has(id)) return id;
    }
    return efforts[0]?.id ?? '';
  };
  const models = parsed.models.map(model => {
    const declaredEfforts = model.supportEfforts.length > 0
      ? model.supportEfforts
      : (model.defaultEffort ? [model.defaultEffort] : []);
    const efforts = effortsFrom(declaredEfforts);
    return {
      id: model.id,
      name: model.name || model.id,
      description: model.model && model.model !== model.id ? model.model : '',
      isDefault: false,
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      defaultEffort: pickDefaultEffort(efforts, configEffort, model.defaultEffort),
      efforts,
    };
  });
  const envModel = typeof env?.KIMI_MODEL_NAME === 'string' ? env.KIMI_MODEL_NAME.trim() : '';
  const defaultModel = envModel || parsed.defaultModel || models[0]?.id || '';
  if (defaultModel && !models.some(model => model.id === defaultModel)) {
    const envName = envModel && typeof env?.KIMI_MODEL_DISPLAY_NAME === 'string' && env.KIMI_MODEL_DISPLAY_NAME.trim()
      ? env.KIMI_MODEL_DISPLAY_NAME.trim()
      : defaultModel;
    const envEffort = envModel && typeof env?.KIMI_MODEL_THINKING_EFFORT === 'string' ? env.KIMI_MODEL_THINKING_EFFORT.trim() : '';
    const efforts = envEffort ? effortsFrom([envEffort]) : [];
    models.unshift({ id: defaultModel, name: envModel ? envName : defaultModel, description: '', isDefault: true, defaultEffort: efforts[0]?.id ?? '', efforts });
  }
  for (const model of models) model.isDefault = model.id === defaultModel;
  const activeModel = models.find(model => model.id === defaultModel) ?? models[0];
  return {
    member: KIMI_MEMBER_ID,
    available: true,
    source: 'kimi-config',
    fetchedAt: Date.now(),
    models,
    defaultModel,
    defaultEffort: activeModel?.defaultEffort ?? '',
    permissions: kimiPermissions(),
    defaultPermission: 'auto',
  };
}

export function unavailableKimiCatalog(error) {
  return {
    member: KIMI_MEMBER_ID,
    available: false,
    source: 'unavailable',
    fetchedAt: Date.now(),
    models: [],
    defaultModel: '',
    defaultEffort: '',
    permissions: kimiPermissions(),
    defaultPermission: 'auto',
    error,
  };
}

/** Read Kimi's own config; the CLI is only usable when a model is configured. */
export function probeKimiOptions({ cli, env = process.env, home = homedir(), readFile = defaultReadFile, signal, native = false } = {}) {
  if (signal?.aborted) return { ...unavailableKimiCatalog('Kimi Code probe aborted.'), aborted: true };
  if (!cli || !cli.available || !cli.path) return unavailableKimiCatalog(cli?.note || 'Kimi Code CLI is not installed.');
  const status = kimiConfigStatus({ env, home, readFile });
  if (!status.ok) return unavailableKimiCatalog(status.note);
  const catalog = kimiCatalogFromConfig({ config: status.config, env });
  if (native) return { ...catalog, available: true };
  return catalog;
}

/** CLI arguments for one Kimi print turn (permission is enforced by environment). */
export function kimiRunnerFlags(settings = {}) {
  const flags = ['-p', '--stdin', '--output-format', 'stream-json'];
  if (typeof settings?.model === 'string' && settings.model.trim()) flags.push('--model', settings.model.trim());
  return flags;
}

/**
 * Effective disable list for read-only (plan/discussion) turns.
 * Keeps the user's own tools.disabled / KIMI_CODE_TOOLS_DISABLED entries because setting
 * the environment variable replaces the config value in Kimi Code CLI.
 */
export function kimiDisabledTools({ settings, config, env = process.env } = {}) {
  if (settings?.permission !== 'plan') return null;
  const fromEnv = typeof env?.KIMI_CODE_TOOLS_DISABLED === 'string' && env.KIMI_CODE_TOOLS_DISABLED.trim()
    ? env.KIMI_CODE_TOOLS_DISABLED.split(',').map(item => item.trim()).filter(Boolean)
    : null;
  const user = fromEnv ?? (Array.isArray(config?.toolsDisabled) ? config.toolsDisabled : []);
  const merged = [];
  const seen = new Set();
  for (const name of [...user, ...KIMI_PLAN_DISABLED_TOOLS]) {
    if (typeof name !== 'string' || !name || seen.has(name)) continue;
    seen.add(name);
    merged.push(name);
  }
  return merged;
}
