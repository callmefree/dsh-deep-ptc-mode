// Headless card service: read waiting cards, render full task cards (G/C/A), and apply
// a reviewer's decision through the same deep-ptc-card-act command the web UI uses.
// A reviewer (Big Fat Fish) is the default path; auto-confirm is opt-in and whitelist-only.

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { act, ledgerRuntime } from '../interaction/ledger.mjs';
import { LEDGER_EVENT, archivedReason, isWaiting, latestOf, waiting } from '../interaction/ledger-state.mjs';
import { CARD_KIND } from '../interaction/bodies.mjs';
import { QUESTION_KIND } from '../cards/card-questions.mjs';
import { TASK_ADJUST, TASK_ASK, TASK_CONFIRM } from '../tasks/task-bodies.mjs';
import { taskRuntime } from '../tasks/task-tool.mjs';
import { taskView } from '../tasks/task-state.mjs';
import { SLEEP_CONFIRM } from '../sleep/sleep-body.mjs';
import { cardDigest, cardReviewText, cardSnapshot } from './render.mjs';
import { loadHeadlessPolicy, matchAutoDecision } from './policy.mjs';
import { createAuditLog } from './audit.mjs';

const TOKEN_ENV = 'DEEP_PTC_HEADLESS_TOKEN';
const TOKEN_FILE_ENV = 'DEEP_PTC_HEADLESS_TOKEN_FILE';
const AUDIT_ENV = 'DEEP_PTC_AUDIT_LOG';
const DEFAULT_TOKEN_FILE = 'deep-ptc-headless.token';
const DEFAULT_AUDIT_FILE = 'deep-ptc-headless-audit.jsonl';
const MAX_ACTOR = 120;

export class HeadlessError extends Error {
  constructor(status, message, code = 'headless-error', extra = {}) {
    super(message);
    this.name = 'HeadlessError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function dshHomeOf(env) {
  return typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== '' ? env.DSH_HOME.trim() : join(homedir(), '.dsh');
}

function tokenFileOf(env, dshHome) {
  return typeof env[TOKEN_FILE_ENV] === 'string' && env[TOKEN_FILE_ENV].trim() !== '' ? env[TOKEN_FILE_ENV].trim() : join(dshHome, DEFAULT_TOKEN_FILE);
}

function auditFileOf(env, dshHome) {
  return typeof env[AUDIT_ENV] === 'string' && env[AUDIT_ENV].trim() !== '' ? env[AUDIT_ENV].trim() : join(dshHome, 'logs', DEFAULT_AUDIT_FILE);
}

function safeGet(ctx, name) {
  try { return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name]; } catch { return undefined; }
}

function safeEnabled(store, kind) {
  try { return typeof store.enabled === 'function' ? store.enabled(kind) !== false : true; } catch { return true; }
}

function sanitizeActor(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, MAX_ACTOR);
}

function sanitizeText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '').trim().slice(0, max);
}

/** Resolve or lazily create the headless bearer token file (0600). Never logs the token. */
export function ensureHeadlessToken({ env = process.env, dshHome = dshHomeOf(env), logger, create = true } = {}) {
  const fromEnv = typeof env[TOKEN_ENV] === 'string' ? env[TOKEN_ENV].trim() : '';
  if (fromEnv !== '') return { token: fromEnv, source: 'env', file: null };
  const file = tokenFileOf(env, dshHome);
  try {
    if (existsSync(file)) {
      const value = readFileSync(file, 'utf8').trim();
      if (value !== '') {
        try { chmodSync(file, 0o600); } catch { /* best effort */ }
        return { token: value, source: 'file', file };
      }
    }
    if (!create) return { token: null, source: 'missing', file };
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const token = randomBytes(32).toString('hex');
    try {
      writeFileSync(file, token + '\n', { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const existing = readFileSync(file, 'utf8').trim();
        if (existing !== '') return { token: existing, source: 'file', file };
      }
      throw error;
    }
    try { chmodSync(file, 0o600); } catch { /* best effort */ }
    logger?.info?.('Deep PTC headless: token file created at %s', file);
    return { token, source: 'file', file };
  } catch (error) {
    logger?.warn?.('Deep PTC headless: token file unavailable (%s)', error?.message ?? error);
    return { token: null, source: 'error', file };
  }
}

/** Constant-time token comparison over SHA-256 digests. */
export function tokenMatches(expected, provided) {
  if (typeof expected !== 'string' || expected === '' || typeof provided !== 'string' || provided === '') return false;
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(provided).digest();
  return timingSafeEqual(a, b);
}

export function extractRequestToken(req) {
  const headers = req?.headers ?? {};
  const authorization = headers.authorization;
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/iu.exec(authorization.trim());
    if (match) return match[1].trim();
  }
  const direct = headers['x-deep-ptc-token'];
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim();
  return '';
}

function taskSummaryFromView(view) {
  if (!view || typeof view !== 'object') return null;
  return {
    status: view.status ?? 'unknown',
    current: view.current ?? null,
    title: view.title ?? '',
    rev: view.rev ?? null,
    draftRev: view.draft?.rev ?? null,
    requiresHostShutdown: view.draft?.requiresHostShutdown === true,
    hold: view.hold ? { reason: view.hold.reason ?? null, source: view.hold.source ?? null } : null,
  };
}

function statusForResult(text) {
  const value = String(text ?? '');
  if (/Unknown card|newer version|already handled|was closed|closed|earlier turn|in progress|turned off|not actionable|Only the user|Invalid card action|No active conversation/iu.test(value)) return 409;
  return 400;
}

function buildDecision(card, input, via) {
  const decision = typeof input.decision === 'string' ? input.decision.trim() : '';
  const base = { id: card.id, rev: card.rev, via };
  if (decision === 'confirm') {
    if (card.kind !== TASK_CONFIRM) throw new HeadlessError(400, 'confirm is only valid for task confirmation cards', 'wrong-card-kind');
    return { decision, payload: { action: 'answer', ...base, answers: { decision: 'confirm' } }, requested: { decision } };
  }
  if (decision === 'revise') {
    if (card.kind !== TASK_CONFIRM && card.kind !== SLEEP_CONFIRM) throw new HeadlessError(400, 'revise is only valid for task or sleep confirmation cards', 'wrong-card-kind');
    const note = sanitizeText(input.note, 600);
    const notes = {};
    if (input.notes && typeof input.notes === 'object' && !Array.isArray(input.notes)) {
      for (const [key, value] of Object.entries(input.notes)) {
        const clean = sanitizeText(value, 600);
        if (clean !== '') notes[key] = clean;
      }
    }
    if (note === '' && Object.keys(notes).length === 0) throw new HeadlessError(400, 'revise needs note or notes', 'missing-note');
    const answers = { decision: 'revise', ...(note ? { note } : {}), ...(Object.keys(notes).length ? { notes } : {}) };
    return { decision, payload: { action: 'answer', ...base, answers }, requested: { decision, ...(note ? { note } : {}), ...(Object.keys(notes).length ? { notes } : {}) } };
  }
  if (decision === 'start') {
    if (card.kind !== SLEEP_CONFIRM) throw new HeadlessError(400, 'start is only valid for sleep confirmation cards', 'wrong-card-kind');
    const answers = { decision: 'start', ...(input.quota !== undefined && input.quota !== null && input.quota !== '' ? { quota: input.quota } : {}) };
    return { decision, payload: { action: 'answer', ...base, answers }, requested: { decision, ...(answers.quota !== undefined ? { quota: answers.quota } : {}) } };
  }
  if (decision === 'answer') {
    if (card.kind === CARD_KIND) throw new HeadlessError(400, 'use act for interactive cards', 'wrong-card-kind');
    if (!input.answers || typeof input.answers !== 'object' || Array.isArray(input.answers)) throw new HeadlessError(400, 'answers must be an object', 'missing-answers');
    return { decision, payload: { action: 'answer', ...base, answers: input.answers }, requested: { decision, answers: input.answers } };
  }
  if (decision === 'apply' || decision === 'reject') {
    if (card.kind !== TASK_ADJUST) throw new HeadlessError(400, decision + ' is only valid for task adjustment cards', 'wrong-card-kind');
    const answers = { decision };
    if (Array.isArray(input.skip) && input.skip.length > 0) {
      const skip = input.skip.filter(value => typeof value === 'string' && value !== '');
      if (skip.length > 0) answers.skip = skip;
    }
    const note = sanitizeText(input.note, 600);
    if (note !== '') answers.note = note;
    return { decision, payload: { action: 'answer', ...base, answers }, requested: { decision, ...(answers.skip ? { skip: answers.skip } : {}), ...(answers.note ? { note: answers.note } : {}) } };
  }
  if (decision === 'act') {
    if (card.kind !== CARD_KIND) throw new HeadlessError(400, 'act is only valid for interactive cards', 'wrong-card-kind');
    const key = typeof input.key === 'string' ? input.key.trim() : '';
    if (key === '') throw new HeadlessError(400, 'key is required for act', 'missing-key');
    const payload = { action: 'act', ...base, key };
    if (input.values && typeof input.values === 'object' && !Array.isArray(input.values)) payload.values = input.values;
    return { decision, payload, requested: { decision, key, ...(payload.values ? { values: payload.values } : {}) } };
  }
  if (decision === 'dismiss') {
    const payload = { action: 'dismiss', ...base };
    const said = sanitizeText(input.said, 600);
    if (said !== '') payload.said = said;
    return { decision, payload, requested: { decision, ...(payload.said ? { said: payload.said } : {}) } };
  }
  throw new HeadlessError(400, 'Unsupported decision: ' + (decision || '(missing)'), 'unsupported-decision');
}

/**
 * @param ctx - plugin context with get('agents') and get('commands').
 * @param options - test seams: env, dshHome, store, tasks, agents, commands, logger, audit, tokenInfo.
 */
export function createHeadlessService(ctx, options = {}) {
  const env = options.env ?? process.env;
  const dshHome = options.dshHome ?? dshHomeOf(env);
  const logger = options.logger ?? ctx?.logger ?? {};
  const tokenInfo = options.tokenInfo ?? ensureHeadlessToken({ env, dshHome, logger });
  const audit = options.audit ?? createAuditLog({ path: auditFileOf(env, dshHome), logger });
  const getStore = () => (options.store !== undefined ? options.store : ledgerRuntime.store);
  const getAgents = () => (options.agents !== undefined ? options.agents : safeGet(ctx, 'agents'));
  const getCommands = () => (options.commands !== undefined ? options.commands : safeGet(ctx, 'commands'));
  const getTaskApi = () => {
    if (options.tasks !== undefined) return typeof options.tasks.read === 'function' ? options.tasks : options.tasks.api;
    return taskRuntime.api;
  };

  const resumed = new Map();
  const resuming = new Map();
  const timers = new Map();
  const skippedLogged = new Set();
  const autoInFlight = new Set();
  let offEvent = null;
  let startupTimer = null;
  let started = false;
  let disposed = false;

  function expectedToken() {
    const fromEnv = typeof env[TOKEN_ENV] === 'string' ? env[TOKEN_ENV].trim() : '';
    if (fromEnv !== '') return fromEnv;
    const file = tokenFileOf(env, dshHome);
    try {
      if (existsSync(file)) {
        const value = readFileSync(file, 'utf8').trim();
        if (value !== '') return value;
      }
    } catch { /* fall back to the initial token */ }
    return tokenInfo.token;
  }

  function agentInfo(agent) {
    const session = agent?.session;
    return {
      id: session?.id ?? null,
      status: agent?.status ?? null,
      cwd: session?.header?.cwd ?? session?.cwd ?? null,
      preset: session?.header?.agentPreset ?? null,
    };
  }

  function taskSummary(agent) {
    const api = getTaskApi();
    if (!api || typeof api.read !== 'function') return null;
    try { return taskSummaryFromView(taskView(api.read(agent.session))); } catch { return null; }
  }

  async function agentOf(sessionId, { resume = false } = {}) {
    const agents = getAgents();
    if (!agents || typeof agents.get !== 'function') throw new HeadlessError(503, 'Agent registry is unavailable', 'agents-unavailable');
    const live = agents.get(sessionId);
    if (live) return live;
    if (!resume) return undefined;
    if (resumed.has(sessionId)) return resumed.get(sessionId).agent;
    if (typeof agents.resume !== 'function') throw new HeadlessError(404, 'session is not live and cannot be resumed', 'not-live');
    let pending = resuming.get(sessionId);
    if (!pending) {
      pending = Promise.resolve(agents.resume({ resumeSessionId: sessionId }))
        .then(handle => {
          if (!handle?.agent) throw new Error('resume returned no agent');
          resumed.set(sessionId, handle);
          return handle.agent;
        })
        .finally(() => { resuming.delete(sessionId); });
      resuming.set(sessionId, pending);
    }
    try { return await pending; } catch (error) {
      throw new HeadlessError(404, 'session could not be resumed: ' + (error?.message ?? error), 'resume-failed');
    }
  }

  function detailOf(agent, version, state, store, task) {
    const snapshot = cardSnapshot(version);
    const archived = archivedReason(state, version);
    const waitingNow = archived === undefined && safeEnabled(store, version.kind) && isWaiting(version);
    const sessionId = agent.session?.id ?? null;
    return {
      sessionId,
      agent: agentInfo(agent),
      cardId: version.id,
      rev: version.rev,
      kind: version.kind,
      title: version.title,
      phase: version.phase,
      waiting: waitingNow,
      actionable: waitingNow,
      archivedReason: archived ?? null,
      digest: cardDigest(snapshot),
      card: snapshot,
      task,
      reviewText: cardReviewText(version, { sessionId, task, agentStatus: agent.status, actionable: waitingNow, archivedReason: archived }),
    };
  }

  function listPending({ sessionId } = {}) {
    const store = getStore();
    const agents = getAgents();
    if (!store || !agents) return [];
    let list = [];
    if (sessionId) {
      const agent = typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
      if (agent) list = [agent];
    } else if (typeof agents.list === 'function') {
      try { list = agents.list() ?? []; } catch { list = []; }
    }
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const agent of list) {
      const session = agent?.session;
      if (!session?.id) continue;
      let state;
      try { state = store.read(session); } catch { continue; }
      const task = taskSummary(agent);
      for (const version of waiting(state)) {
        if (!safeEnabled(store, version.kind)) continue;
        const snapshot = cardSnapshot(version);
        out.push({
          sessionId: session.id,
          agentStatus: agent.status ?? null,
          cardId: version.id,
          rev: version.rev,
          kind: version.kind,
          title: version.title,
          phase: version.phase,
          mode: snapshot.mode ?? null,
          draft: snapshot.draft ?? null,
          itemCount: snapshot.items?.length ?? 0,
          questionCount: snapshot.questions?.length ?? 0,
          actionCount: snapshot.actions?.length ?? 0,
          digest: cardDigest(snapshot),
          taskStatus: task?.status ?? null,
          taskCurrent: task?.current ?? null,
          taskTitle: task?.title ?? null,
        });
      }
    }
    return out;
  }

  async function show({ sessionId, cardId, resume = false } = {}) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new HeadlessError(400, 'sessionId is required', 'missing-session');
    const store = getStore();
    if (!store) throw new HeadlessError(503, 'Card ledger is not ready', 'ledger-unavailable');
    const agent = await agentOf(sessionId.trim(), { resume: resume === true });
    if (!agent) throw new HeadlessError(404, 'session is not live; pass resume=1 to load a persisted session', 'not-live');
    let state;
    try { state = store.read(agent.session); } catch { throw new HeadlessError(500, 'Could not read card state', 'state-unreadable'); }
    const task = taskSummary(agent);
    if (cardId) {
      const version = latestOf(state, cardId);
      if (!version) throw new HeadlessError(404, 'Unknown card: ' + cardId, 'card-not-found');
      return { ok: true, sessionId: sessionId.trim(), agent: agentInfo(agent), task, card: detailOf(agent, version, state, store, task) };
    }
    const cards = waiting(state).filter(version => safeEnabled(store, version.kind)).map(version => detailOf(agent, version, state, store, task));
    return { ok: true, sessionId: sessionId.trim(), agent: agentInfo(agent), task, cards };
  }

  async function auditFailure({ actor, actorSource, policyRule, sessionId, version, cardId, rev, requested, error, httpStatus, meta, startedAt }) {
    if (!actor) return null;
    try {
      await audit.ready();
      const snapshot = version ? cardSnapshot(version) : null;
      return await audit.append({
        event: 'decision',
        actor,
        actorSource,
        ...(policyRule ? { policyRule } : {}),
        sessionId,
        cardId: version?.id ?? cardId ?? null,
        rev: version?.rev ?? rev ?? null,
        cardKind: version?.kind ?? null,
        cardTitle: version?.title ?? null,
        cardDigest: snapshot ? cardDigest(snapshot) : null,
        snapshot,
        decision: requested?.decision ?? null,
        requested: requested ?? null,
        via: meta?.via ?? 'headless',
        outcome: 'error',
        httpStatus,
        error: error?.message ?? String(error),
        errorCode: error?.code ?? null,
        durationMs: Date.now() - startedAt,
        ...(meta?.remote ? { remote: meta.remote } : {}),
        ...(meta?.principal ? { principal: meta.principal } : {}),
      });
    } catch (auditError) {
      logger?.warn?.('Deep PTC headless: failure audit append failed (%s)', auditError?.message ?? auditError);
      return null;
    }
  }

  async function decide(input = {}, meta = {}) {
    const startedAt = Date.now();
    const actor = sanitizeActor(input.actor);
    if (actor === '') throw new HeadlessError(400, 'actor is required (who is deciding)', 'missing-actor');
    const actorSource = meta.actorSource ?? 'request';
    const policyRule = meta.policyRule ?? null;
    const via = meta.via ?? 'headless';
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    if (sessionId === '') throw new HeadlessError(400, 'sessionId is required', 'missing-session');
    const cardId = typeof input.cardId === 'string' ? input.cardId.trim() : '';
    if (cardId === '') throw new HeadlessError(400, 'cardId is required', 'missing-card');
    const rev = input.rev;
    if (!Number.isSafeInteger(rev) || rev < 1) throw new HeadlessError(400, 'rev must be a positive integer', 'invalid-rev');
    const requested = { decision: typeof input.decision === 'string' ? input.decision : null, ...(input.comment ? { comment: sanitizeText(input.comment, 600) } : {}) };
    const store = getStore();
    if (!store) throw new HeadlessError(503, 'Card ledger is not ready', 'ledger-unavailable');
    const agent = await agentOf(sessionId, { resume: input.resume !== false });
    if (!agent) throw new HeadlessError(404, 'session is not live', 'not-live');
    let state;
    try { state = store.read(agent.session); } catch { throw new HeadlessError(500, 'Could not read card state', 'state-unreadable'); }
    const latest = latestOf(state, cardId);
    if (!latest) {
      const error = new HeadlessError(404, 'Unknown card: ' + cardId, 'card-not-found');
      await auditFailure({ actor, actorSource, policyRule, sessionId, version: null, cardId, rev, requested, error, httpStatus: 404, meta: { ...meta, via }, startedAt });
      throw error;
    }
    const version = state.versions.find(row => row.id === cardId && row.rev === rev);
    if (!version) {
      const currentRev = latest.rev;
      const error = new HeadlessError(409, 'Stale revision: card ' + cardId + ' is at rev ' + currentRev + ', request had rev ' + rev, 'stale-revision', { currentRev });
      await auditFailure({ actor, actorSource, policyRule, sessionId, version: latest, cardId, rev, requested, error, httpStatus: 409, meta: { ...meta, via }, startedAt });
      throw error;
    }
    const archived = archivedReason(state, version);
    const enabled = safeEnabled(store, version.kind);
    if (archived !== undefined || !isWaiting(version) || !enabled) {
      const reason = archived ?? (enabled ? 'not-waiting' : 'feature-off');
      const error = new HeadlessError(409, 'Card is not actionable: ' + reason, 'card-not-actionable', { archivedReason: reason });
      await auditFailure({ actor, actorSource, policyRule, sessionId, version, cardId, rev, requested, error, httpStatus: 409, meta: { ...meta, via }, startedAt });
      throw error;
    }
    let built;
    try { built = buildDecision(version, input, via); } catch (error) {
      await auditFailure({ actor, actorSource, policyRule, sessionId, version, cardId, rev, requested: { ...requested, decision: input.decision ?? null }, error, httpStatus: error.status ?? 400, meta: { ...meta, via }, startedAt });
      throw error;
    }
    const snapshot = cardSnapshot(version);
    const digest = cardDigest(snapshot);
    try { await audit.ready(); } catch (error) {
      throw new HeadlessError(503, 'Audit log is not writable: ' + (error?.message ?? error), 'audit-unavailable');
    }
    const raw = JSON.stringify(built.payload);
    const signal = meta.signal ?? new AbortController().signal;
    let result;
    let commandId = null;
    const commands = getCommands();
    if (commands && typeof commands.execute === 'function') {
      try {
        const execution = await commands.execute(agent, '/deep-ptc-card-act ' + raw, [], signal);
        if (execution !== undefined) {
          commandId = execution.commandId ?? null;
          result = execution.result;
        }
      } catch (error) {
        result = { kind: 'error', text: String(error?.message ?? error) };
      }
    }
    if (result === undefined) {
      try {
        commandId = commandId ?? ('headless-' + randomUUID());
        result = await act(ctx, { agent, rawInput: raw, commandId, signal }, store);
      } catch (error) {
        result = { kind: 'error', text: String(error?.message ?? error) };
      }
    }
    const ok = result?.kind === 'success';
    const httpStatus = ok ? 200 : statusForResult(result?.text);
    let afterCard = null;
    let task = null;
    try {
      const afterState = store.read(agent.session);
      const latestAfter = latestOf(afterState, cardId);
      if (latestAfter) afterCard = { id: latestAfter.id, rev: latestAfter.rev, phase: latestAfter.phase, kind: latestAfter.kind, title: latestAfter.title };
      task = taskSummary(agent);
    } catch { /* post-read is informative only */ }
    const entry = {
      event: 'decision',
      actor,
      actorSource,
      ...(policyRule ? { policyRule } : {}),
      sessionId,
      cardId,
      rev,
      cardKind: version.kind,
      cardTitle: version.title,
      cardDigest: digest,
      snapshot,
      decision: built.decision,
      requested: { ...built.requested, ...(requested.comment ? { comment: requested.comment } : {}) },
      via,
      outcome: ok ? 'success' : 'error',
      httpStatus,
      resultText: result?.text ?? null,
      commandId,
      durationMs: Date.now() - startedAt,
      ...(meta.remote ? { remote: meta.remote } : {}),
      ...(meta.principal ? { principal: meta.principal } : {}),
    };
    let auditEntry = null;
    try { auditEntry = await audit.append(entry); } catch (error) {
      logger?.warn?.('Deep PTC headless: audit append failed (%s)', error?.message ?? error);
    }
    if (!ok) {
      throw new HeadlessError(httpStatus, result?.text ?? 'Decision failed', 'decision-rejected', { result, commandId, auditEntry, card: afterCard });
    }
    return {
      ok: true,
      httpStatus,
      decision: built.decision,
      actor,
      sessionId,
      cardId,
      rev,
      commandId,
      result,
      card: afterCard,
      task,
      audit: { path: audit.path, entry: auditEntry },
    };
  }

  function health() {
    const policy = loadHeadlessPolicy({ env, dshHome });
    const agents = getAgents();
    let liveSessions = null;
    try { liveSessions = typeof agents?.list === 'function' ? agents.list().length : null; } catch { liveSessions = null; }
    return {
      ok: true,
      service: 'deep-ptc-headless',
      version: 1,
      autoConfirm: {
        enabled: policy.enabled,
        active: policy.active,
        reason: policy.reason,
        whitelistCount: policy.whitelist.size,
        autoAnswerCount: policy.autoAnswer.length,
        errors: policy.errors,
      },
      token: { source: tokenInfo.source, file: tokenInfo.file, configured: expectedToken() !== null && expectedToken() !== '' },
      auditLog: audit.path,
      policyFile: policy.file,
      liveSessions,
    };
  }

  async function auditEntries(query = {}) {
    return audit.read(query);
  }

  async function evaluateAuto(sessionId) {
    if (disposed) return;
    const policy = loadHeadlessPolicy({ env, dshHome });
    if (!policy.active) return;
    const store = getStore();
    const agents = getAgents();
    if (!store || !agents || typeof agents.get !== 'function') return;
    const agent = agents.get(sessionId);
    if (!agent) return;
    let state;
    try { state = store.read(agent.session); } catch { return; }
    for (const version of waiting(state)) {
      if (!safeEnabled(store, version.kind)) continue;
      const snapshot = cardSnapshot(version);
      const match = matchAutoDecision(policy, sessionId, snapshot);
      if (!match) continue;
      if (match.action === 'skip') {
        const key = [sessionId, version.id, version.rev, match.reason].join(':');
        if (skippedLogged.has(key)) continue;
        skippedLogged.add(key);
        try {
          await audit.ready();
          await audit.append({
            event: 'policy-skip',
            actor: match.actor,
            actorSource: 'policy',
            policyRule: match.ruleId,
            sessionId,
            cardId: version.id,
            rev: version.rev,
            cardKind: version.kind,
            cardTitle: version.title,
            cardDigest: cardDigest(snapshot),
            snapshot,
            decision: null,
            outcome: 'skipped',
            reason: match.reason,
          });
        } catch (error) {
          logger?.warn?.('Deep PTC headless: policy skip audit failed (%s)', error?.message ?? error);
        }
        continue;
      }
      const flightKey = [sessionId, version.id, version.rev, match.action].join(':');
      if (autoInFlight.has(flightKey)) continue;
      autoInFlight.add(flightKey);
      try {
        const input = {
          sessionId,
          cardId: version.id,
          rev: version.rev,
          decision: match.action,
          actor: match.actor,
          resume: false,
          ...(match.action === 'answer' ? { answers: match.answers } : {}),
        };
        await decide(input, { via: 'policy', actorSource: 'policy', policyRule: match.ruleId });
      } catch (error) {
        logger?.warn?.('Deep PTC headless: auto policy decision failed (%s)', error?.message ?? error);
      } finally {
        autoInFlight.delete(flightKey);
      }
    }
  }

  function schedule(sessionId) {
    if (disposed) return;
    const policy = loadHeadlessPolicy({ env, dshHome });
    if (!policy.active) return;
    const existing = timers.get(sessionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      timers.delete(sessionId);
      void evaluateAuto(sessionId);
    }, 120);
    timer.unref?.();
    timers.set(sessionId, timer);
  }

  function start() {
    if (started || disposed) return;
    started = true;
    const off = ctx?.on?.('session/event', (session, event) => {
      if (disposed || event?.type !== LEDGER_EVENT) return;
      const id = session?.id;
      if (id) schedule(id);
    });
    if (typeof off === 'function') offEvent = off;
    const policy = loadHeadlessPolicy({ env, dshHome });
    if (policy.active) {
      startupTimer = setTimeout(() => {
        startupTimer = null;
        const agents = getAgents();
        let list = [];
        try { list = typeof agents?.list === 'function' ? agents.list() : []; } catch { list = []; }
        if (!Array.isArray(list)) return;
        for (const agent of list) {
          const id = agent?.session?.id;
          if (id) void evaluateAuto(id);
        }
      }, 300);
      startupTimer.unref?.();
    }
  }

  function dispose() {
    disposed = true;
    try { offEvent?.(); } catch { /* already gone */ }
    offEvent = null;
    if (startupTimer) clearTimeout(startupTimer);
    startupTimer = null;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const handle of resumed.values()) {
      try { Promise.resolve(handle?.dispose?.()).catch(() => {}); } catch { /* ignore */ }
    }
    resumed.clear();
  }

  return { listPending, show, decide, health, auditEntries, evaluateAuto, start, dispose, expectedToken, audit, tokenInfo, dshHome, env };
}
