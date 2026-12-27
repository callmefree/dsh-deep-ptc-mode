// Headless card service: read waiting cards, render full task cards (G/C/A), and apply
// a reviewer's decision through the same deep-ptc-card-act command the web UI uses.
// A reviewer (Big Fat Fish) is the default path; auto-confirm is opt-in and whitelist-only.

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { act, ledgerRuntime } from '../interaction/ledger.mjs';
import { LEDGER_EVENT, archivedReason, isWaiting, latestOf, waiting } from '../interaction/ledger-state.mjs';
import { buildMessage } from '../interaction/sources.mjs';
import { HEADLESS_SOURCE } from '../interaction/headless-input.mjs';
import { CARD_KIND } from '../interaction/bodies.mjs';
import { QUESTION_KIND } from '../cards/card-questions.mjs';
import { TASK_ADJUST, TASK_ASK, TASK_CONFIRM } from '../tasks/task-bodies.mjs';
import { taskRuntime } from '../tasks/task-tool.mjs';
import { liveItems, taskView } from '../tasks/task-state.mjs';
import { groupRuntime } from '../group/group-context.mjs';
import { SLEEP_CONFIRM } from '../sleep/sleep-body.mjs';
import { cardDigest, cardReviewText, cardSnapshot } from './render.mjs';
import { loadHeadlessPolicy, matchAutoDecision } from './policy.mjs';
import { createAuditLog } from './audit.mjs';
import { createWatchLog, watchFileOf, WATCH_PENDING, WATCH_CLEARED } from './watch.mjs';
import { classifyCard, matrixFooter, MATRIX_RULES } from './matrix.mjs';
import { createExternalSources, normalizeHostQuestionAnswers, validateHostAnswers, hostApprovalSnapshot, hostQuestionSnapshot, groupCardSnapshot } from './external.mjs';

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

function taskSnapshotOf(state) {
  const view = taskView(state);
  const items = liveItems(state).map(item => ({
    id: item.id, section: item.section, text: item.text,
    ...(item.quote ? { quote: item.quote } : {}),
    ...(item.from ? { from: item.from } : {}),
    ...(item.inferred === true ? { inferred: true } : {}),
    ...(item.done ? { done: {
      ...(Number.isSafeInteger(item.done.at) ? { at: item.done.at } : {}),
      ...(item.done.evidence ? { evidence: item.done.evidence } : {}),
    } } : {}),
  }));
  const checks = items.filter(item => item.section === 'goal' || item.section === 'acceptance').map(item => ({
    id: item.id, section: item.section, text: item.text, pass: Boolean(item.done),
    evidence: item.done?.evidence ?? null, at: item.done?.at ?? null,
  }));
  const open = checks.filter(row => !row.pass).map(row => row.id);
  const tally = section => {
    const rows = checks.filter(row => row.section === section);
    return { done: rows.filter(row => row.pass).length, total: rows.length };
  };
  const current = view.current !== null && view.current !== undefined
    ? (Array.isArray(state.versions) ? state.versions.find(row => row.v === view.current) : undefined)
    : undefined;
  return {
    status: view.status,
    current: view.current ?? null,
    title: view.title ?? '',
    rev: view.rev ?? null,
    rounds: view.rounds ?? 0,
    paused: view.paused === true,
    hold: view.hold ?? null,
    draft: view.draft ? {
      rev: view.draft.rev ?? null,
      itemCount: view.draft.items?.length ?? 0,
      requiresHostShutdown: view.draft.requiresHostShutdown === true,
    } : null,
    closed: view.closed ?? null,
    version: current ? {
      v: current.v,
      via: current.via ?? null,
      itemCount: current.items?.length ?? 0,
      ...(current.note ? { note: current.note } : {}),
    } : null,
    items,
    checks,
    verdicts: checks,
    progress: {
      done: checks.filter(row => row.pass).length,
      total: checks.length,
      open,
      goals: tally('goal'),
      acceptance: tally('acceptance'),
    },
    readyToComplete: view.status === 'confirmed' && checks.length > 0 && open.length === 0,
    closedTasks: Array.isArray(state.tasks) ? state.tasks.slice(-5).map(({ title, status, at }) => ({ title, status, at })) : [],
    messageCount: Array.isArray(state.messages) ? state.messages.length : 0,
  };
}

function executionSummaryOf(view, waitingCount) {
  const hasHold = Boolean(view.hold && typeof view.hold === 'object');
  const isStopped = !hasHold && view.paused === true;
  const state = hasHold ? 'paused' : waitingCount > 0 ? 'waiting' : isStopped ? 'stopped'
    : view.status === 'confirmed' ? 'active' : 'none';
  return {
    state,
    hasHold,
    holdReason: hasHold ? (view.hold.reason ?? '') : '',
    holdSource: hasHold ? (view.hold.source ?? '') : '',
    isStopped,
    waitingCount,
    needsReconfirm: view.status === 'was-confirmed',
    rev: view.rev ?? null,
  };
}

function codeFromText(text) {
  const match = /^\[dpt:([^\]]+)\]/u.exec(String(text ?? ''));
  return match ? match[1] : null;
}

function closedVerdictsOf(agent) {
  const session = agent?.session;
  if (typeof session?.snapshotEvents !== 'function') return null;
  try {
    let pending = null;
    let last = null;
    for (const event of session.snapshotEvents()) {
      if (event?.type !== 'plugin:dsh-deep-ptc-mode/task') continue;
      const record = event.data;
      if (record?.op === 'progress' && Array.isArray(record.done)) pending = record.done;
      else if (record?.op === 'close') { last = pending; pending = null; }
    }
    return last;
  } catch { return null; }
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
  const watchLog = options.watchLog ?? createWatchLog({ file: watchFileOf(env, dshHome), logger });
  const getStore = () => (options.store !== undefined ? options.store : ledgerRuntime.store);
  const getAgents = () => (options.agents !== undefined ? options.agents : safeGet(ctx, 'agents'));
  const getCommands = () => (options.commands !== undefined ? options.commands : safeGet(ctx, 'commands'));
  const getTaskApi = () => {
    if (options.tasks !== undefined) return typeof options.tasks.read === 'function' ? options.tasks : options.tasks.api;
    return taskRuntime.api;
  };
  const getController = () => (options.sessionController !== undefined ? options.sessionController : safeGet(ctx, 'sessionController'));
  const getGroupApi = () => (options.group !== undefined ? options.group : groupRuntime.api);

  const resumed = new Map();
  const resuming = new Map();
  const timers = new Map();
  const skippedLogged = new Set();
  const autoInFlight = new Set();
  const watchTimers = new Map();
  const watchActive = new Map();
  let watchStartupTimer = null;
  let offEvent = null;
  let startupTimer = null;
  let started = false;
  let disposed = false;
  const external = createExternalSources({ ctx, logger, notifyChange: (sid) => {
    if (disposed) return;
    try { scanWatch(sid); } catch (error) { logger?.warn?.('Deep PTC headless: external watch scan failed (%s)', error?.message ?? error); }
  } });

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
    const header = session?.header ?? {};
    return {
      id: session?.id ?? null,
      status: agent?.status ?? null,
      cwd: session?.header?.cwd ?? session?.cwd ?? null,
      preset: session?.header?.agentPreset ?? null,
      ...(typeof header.origin === 'string' && header.origin ? { origin: header.origin } : {}),
      ...(typeof header.parentSession === 'string' && header.parentSession ? { parentsessionId: header.parentSession } : {}),
    };
  }

  function waitingCardsOf(agent) {
    const store = getStore();
    if (!store || !agent?.session) return [];
    try {
      return waiting(store.read(agent.session)).filter(version => safeEnabled(store, version.kind));
    } catch { return []; }
  }

  function waitingCardSummaries(agent) {
    return waitingCardsOf(agent).map(version => ({
      cardId: version.id, rev: version.rev, kind: version.kind, title: version.title,
      ...(version.to === 'parent' ? { to: 'parent' } : {}),
    }));
  }

  function watchKeyOf(sessionId, source, cardId, rev) { return sessionId + '|' + (source || 'ledger') + '|' + cardId + '|' + rev; }

  // Rebuild the announced set from the durable watch log so a plugin reload neither repeats
  // nor forgets still-waiting cards. Events written before 3.2.1-fork have no source: ledger.
  for (const event of watchLog.all()) {
    const key = watchKeyOf(event.sessionId, event.source, event.cardId, event.rev);
    if (event.type === WATCH_PENDING) watchActive.set(key, { sessionId: event.sessionId, source: event.source || 'ledger', cardId: event.cardId, rev: event.rev, kind: event.kind, title: event.title });
    else if (event.type === WATCH_CLEARED) watchActive.delete(key);
  }

  /**
   * Reconcile the current waiting set for one conversation (or all live conversations) and
   * append pending-card / card-cleared events for the difference. Returns the number of events.
   */
  function matrixSummaryOf(matrix) {
    return { ruleId: matrix.ruleId, disposition: matrix.disposition, dispositionLabel: matrix.dispositionLabel };
  }

  function collectExternalPending(sid, agentList) {
    const out = [];
    try { out.push(...external.listHostApprovals(sid)); } catch { /* ignore */ }
    try { out.push(...external.listHostQuestions(sid)); } catch { /* ignore */ }
    try { out.push(...external.listContinuedQuestions(agentList, sid)); } catch { /* ignore */ }
    try { out.push(...external.listGroupItems(sid, getGroupApi())); } catch { /* ignore */ }
    return out;
  }

  function externalDetailOf(item, agent) {
    const matrix = classifyCard(item.snapshot);
    return {
      sessionId: item.sessionId ?? null,
      agent: agent ? agentInfo(agent) : null,
      cardId: item.cardId, rev: item.rev, kind: item.kind, title: item.title,
      phase: 'open', waiting: true, actionable: true, archivedReason: null,
      digest: item.digest, card: item.snapshot, task: null, reviewText: item.reviewText, matrix,
      source: item.source, featureEnabled: true,
      ...(item.mode ? { mode: item.mode } : {}),
      ...(item.callId ? { callId: item.callId } : {}),
    };
  }

  /**
   * Reconcile the current waiting set for one conversation (or all live conversations) and
   * append pending-card / card-cleared events for the difference. Returns the number of events.
   * Covers the six ledger kinds (including feature-disabled waiting cards), and the non-ledger
   * surfaces: Deep Group pending_auth cards, host approval/request and host user-questions/request.
   */
  function scanWatch(sessionId) {
    const store = getStore();
    const agents = getAgents();
    if (!store || !agents) return 0;
    let list = [];
    try {
      if (sessionId) {
        const one = typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
        if (one) list = [one];
      } else if (typeof agents.list === 'function') list = agents.list() ?? [];
    } catch { list = []; }
    if (!Array.isArray(list)) list = [];
    const bySid = new Map();
    for (const a of list) { const s = a?.session?.id; if (s) bySid.set(s, a); }
    try {
      for (const e of external.listHostApprovals(sessionId)) if (!bySid.has(e.sessionId)) bySid.set(e.sessionId, e.agent ?? null);
      for (const e of external.listHostQuestions(sessionId)) if (!bySid.has(e.sessionId)) bySid.set(e.sessionId, e.agent ?? null);
    } catch { /* ignore */ }
    let changed = 0;
    for (const [sid, agent] of bySid) {
      let state = null;
      try { state = agent?.session ? store.read(agent.session) : null; } catch { state = null; }
      const now = new Map();
      if (state) {
        try { for (const version of waiting(state)) now.set(watchKeyOf(sid, 'ledger', version.id, version.rev), { source: 'ledger', version }); } catch { /* ignore */ }
      }
      for (const item of collectExternalPending(sid, list)) now.set(watchKeyOf(sid, item.source, item.cardId, item.rev), { source: item.source, item });
      for (const [key, entry] of [...watchActive]) {
        if (entry.sessionId !== sid || now.has(key)) continue;
        watchActive.delete(key);
        watchLog.append({ type: WATCH_CLEARED, sessionId: sid, cardId: entry.cardId, rev: entry.rev, kind: entry.kind, title: entry.title, ...(entry.source && entry.source !== 'ledger' ? { source: entry.source } : {}) });
        changed += 1;
      }
      for (const [key, row] of now) {
        if (watchActive.has(key)) continue;
        if (row.source === 'ledger') {
          let detail;
          try { detail = detailOf(agent, row.version, state, store, taskSummary(agent)); } catch { continue; }
          watchLog.append({ type: WATCH_PENDING, sessionId: sid, cardId: row.version.id, rev: row.version.rev, kind: row.version.kind, title: row.version.title, digest: detail.digest, reviewText: detail.reviewText, card: detail.card, task: detail.task, ...(row.version.to === 'parent' ? { to: 'parent' } : {}), agentStatus: agent?.status ?? null, source: 'ledger', matrix: detail.matrix });
          watchActive.set(key, { sessionId: sid, source: 'ledger', cardId: row.version.id, rev: row.version.rev, kind: row.version.kind, title: row.version.title });
        } else {
          const detail = externalDetailOf(row.item, agent);
          watchLog.append({ type: WATCH_PENDING, sessionId: sid, cardId: row.item.cardId, rev: row.item.rev, kind: row.item.kind, title: row.item.title, digest: row.item.digest, reviewText: row.item.reviewText, card: row.item.snapshot, task: null, agentStatus: agent?.status ?? null, source: row.item.source, matrix: detail.matrix, ...(row.item.mode ? { mode: row.item.mode } : {}), ...(row.item.callId ? { callId: row.item.callId } : {}) });
          watchActive.set(key, { sessionId: sid, source: row.item.source, cardId: row.item.cardId, rev: row.item.rev, kind: row.item.kind, title: row.item.title });
        }
        changed += 1;
      }
    }
    return changed;
  }

  function scheduleWatch(sessionId) {
    if (disposed || !sessionId) return;
    const existing = watchTimers.get(sessionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      watchTimers.delete(sessionId);
      if (!disposed) { try { scanWatch(sessionId); } catch (error) { logger?.warn?.('Deep PTC watch scan failed (%s)', error?.message ?? error); } }
    }, 60);
    timer.unref?.();
    watchTimers.set(sessionId, timer);
  }

  function watchStatus() {
    return { file: watchLog.file, latestSeq: watchLog.latestSeq(), eventCount: watchLog.all().length, activeCount: watchActive.size };
  }

  async function watchPoll(input = {}) {
    let after = input.after;
    if (after === undefined || after === null || after === '') after = watchLog.latestSeq();
    else {
      after = Number(after);
      if (!Number.isSafeInteger(after) || after < 0) throw new HeadlessError(400, 'after must be a non-negative integer', 'invalid-after');
    }
    const num = (value, fallback) => (value === undefined || value === null || value === '' ? fallback : Number(value));
    let waitMs = num(input.waitMs ?? input.wait, 0);
    if (!Number.isFinite(waitMs) || waitMs < 0) throw new HeadlessError(400, 'wait must be a non-negative number of milliseconds', 'invalid-wait');
    waitMs = Math.min(Math.floor(waitMs), 30000);
    let limit = num(input.limit, 200);
    if (!Number.isSafeInteger(limit) || limit < 1) limit = 200;
    limit = Math.min(limit, 500);
    const result = await watchLog.waitFor(after, { timeoutMs: waitMs, sessionId: input.sessionId, limit, signal: input.signal });
    return { ok: true, cursor: result.cursor, latestSeq: watchLog.latestSeq(), events: result.events, waitedMs: result.waitedMs };
  }

  async function requireAudit() {
    try { await audit.ready(); } catch (error) {
      throw new HeadlessError(503, 'Audit log is not writable: ' + (error?.message ?? error), 'audit-unavailable');
    }
  }

  async function appendAuditSafe(entry) {
    try { return await audit.append(entry); } catch (error) {
      logger?.warn?.('Deep PTC headless: audit append failed (%s)', error?.message ?? error);
      return null;
    }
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
    const featureEnabled = safeEnabled(store, version.kind);
    const waitingNow = archived === undefined && isWaiting(version);
    const actionable = waitingNow && featureEnabled;
    const sessionId = agent.session?.id ?? null;
    const matrix = classifyCard({ source: 'ledger', ...snapshot });
    const reviewText = cardReviewText(version, { sessionId, task, agentStatus: agent.status, actionable, archivedReason: archived })
      + (featureEnabled ? '' : '\n\nWARNING: feature switch for kind ' + version.kind + ' is OFF (featureEnabled=false); decide will refuse — use POST /deep-ptc/headless/message steer to release the gate.')
      + matrixFooter({ source: 'ledger', ...snapshot });
    return {
      sessionId,
      agent: agentInfo(agent),
      cardId: version.id,
      rev: version.rev,
      kind: version.kind,
      title: version.title,
      phase: version.phase,
      source: 'ledger',
      ...(version.to === 'parent' ? { to: 'parent' } : {}),
      waiting: waitingNow,
      actionable,
      featureEnabled,
      archivedReason: archived ?? null,
      digest: cardDigest(snapshot),
      card: snapshot,
      task,
      reviewText,
      matrix,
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
      const header = session?.header ?? {};
      let state;
      try { state = store.read(session); } catch { continue; }
      const task = taskSummary(agent);
      for (const version of waiting(state)) {
        const snapshot = cardSnapshot(version);
        const featureEnabled = safeEnabled(store, version.kind);
        const matrix = classifyCard({ source: 'ledger', ...snapshot });
        out.push({
          sessionId: session.id,
          agentStatus: agent.status ?? null,
          cardId: version.id,
          rev: version.rev,
          kind: version.kind,
          title: version.title,
          phase: version.phase,
          source: 'ledger',
          ...(version.to === 'parent' ? { to: 'parent' } : {}),
          ...(typeof header.origin === 'string' && header.origin ? { origin: header.origin } : {}),
          ...(typeof header.parentSession === 'string' && header.parentSession ? { parentsessionId: header.parentSession } : {}),
          mode: snapshot.mode ?? null,
          draft: snapshot.draft ?? null,
          itemCount: snapshot.items?.length ?? 0,
          questionCount: snapshot.questions?.length ?? 0,
          actionCount: snapshot.actions?.length ?? 0,
          digest: cardDigest(snapshot),
          taskStatus: task?.status ?? null,
          taskCurrent: task?.current ?? null,
          taskTitle: task?.title ?? null,
          featureEnabled,
          matrix: matrixSummaryOf(matrix),
        });
      }
    }
    const sids = new Set(list.map(a => a?.session?.id).filter(Boolean));
    if (sessionId) sids.add(sessionId);
    const ext = [...external.listHostApprovals(sessionId), ...external.listHostQuestions(sessionId), ...external.listContinuedQuestions(list, sessionId)];
    for (const sid of sids) ext.push(...external.listGroupItems(sid, getGroupApi()));
    const seen = new Set();
    for (const item of ext) {
      if (seen.has(item.source + ':' + item.cardId)) continue;
      seen.add(item.source + ':' + item.cardId);
      const matrix = classifyCard(item.snapshot);
      out.push({
        sessionId: item.sessionId,
        agentStatus: item.agent?.status ?? null,
        cardId: item.cardId, rev: item.rev, kind: item.kind, title: item.title, phase: 'open',
        source: item.source,
        ...(item.mode ? { mode: item.mode } : {}),
        ...(item.callId ? { callId: item.callId } : {}),
        digest: item.digest,
        itemCount: Array.isArray(item.snapshot?.items) ? item.snapshot.items.length : 0,
        questionCount: Array.isArray(item.snapshot?.questions) ? item.snapshot.questions.length : 0,
        actionCount: 0,
        featureEnabled: true,
        matrix: matrixSummaryOf(matrix),
      });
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
    const externalForShow = () => {
      const list = [agent];
      return [...external.listHostApprovals(sessionId.trim()), ...external.listHostQuestions(sessionId.trim()), ...external.listContinuedQuestions(list, sessionId.trim()), ...external.listGroupItems(sessionId.trim(), getGroupApi())];
    };
    if (cardId) {
      const version = latestOf(state, cardId);
      if (version) return { ok: true, sessionId: sessionId.trim(), agent: agentInfo(agent), task, card: detailOf(agent, version, state, store, task) };
      const ext = externalForShow().find(item => item.cardId === cardId);
      if (!ext) throw new HeadlessError(404, 'Unknown card: ' + cardId, 'card-not-found');
      return { ok: true, sessionId: sessionId.trim(), agent: agentInfo(agent), task, card: externalDetailOf(ext, agent) };
    }
    const cards = waiting(state).map(version => detailOf(agent, version, state, store, task));
    for (const ext of externalForShow()) cards.push(externalDetailOf(ext, agent));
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

  async function decideExternal(source, input, meta, base) {
    const { startedAt, actor, actorSource, policyRule, via, sessionId, cardId } = base;
    const decision = typeof input.decision === 'string' ? input.decision.trim() : '';
    const requested = { decision: decision || null };
    const fail = async (status, message, code, snapshot = null) => {
      try {
        await audit.ready();
        await audit.append({ event: 'decision', actor, actorSource, ...(policyRule ? { policyRule } : {}), sessionId, cardId, rev: snapshot ? 1 : null, cardKind: snapshot?.kind ?? null, cardTitle: snapshot?.title ?? null, cardDigest: snapshot ? cardDigest(snapshot) : null, snapshot, decision: decision || null, requested, via, outcome: 'error', httpStatus: status, error: message, errorCode: code, durationMs: Date.now() - startedAt, source, ...(meta.remote ? { remote: meta.remote } : {}), ...(meta.principal ? { principal: meta.principal } : {}) });
      } catch { /* best effort */ }
      throw new HeadlessError(status, message, code);
    };
    await requireAudit();
    if (decision === '') await fail(400, 'decision is required', 'unsupported-decision');
    let agent;
    try { agent = await agentOf(sessionId, { resume: input.resume !== false }); } catch (error) { await fail(error?.status ?? 404, error?.message ?? String(error), error?.code ?? 'not-live'); }
    if (!agent) await fail(404, 'session is not live', 'not-live');

    let snapshot = null;
    let afterCard = null;
    let resultText = '';

    if (source === 'host-approval') {
      const found = external.listHostApprovals().find(item => item.cardId === cardId);
      if (!found) await fail(404, 'Unknown host approval: ' + cardId, 'card-not-found');
      snapshot = found.snapshot;
      if (input.rev !== undefined && input.rev !== 1) await fail(409, 'Stale revision: host approval rev is 1', 'stale-revision', snapshot);
      const outcome = external.settleApproval(cardId, decision);
      if (outcome === null) await fail(400, 'Unsupported host-approval decision: ' + decision + ' (use approve, reject or cancel)', 'unsupported-decision', snapshot);
      resultText = 'Host approval ' + cardId + ': ' + outcome;
      afterCard = { cardId, rev: 1, kind: 'host-approval', title: snapshot.title, phase: 'settled', outcome };
    } else if (source === 'host-question') {
      const entry = external.findHostQuestion(cardId);
      const cont = entry ? null : external.findContinued(cardId);
      if (!entry && !cont) await fail(404, 'Unknown host question: ' + cardId, 'card-not-found');
      if (entry) {
        snapshot = hostQuestionSnapshot(entry);
        let answers;
        try { answers = normalizeHostQuestionAnswers(entry, { ...input, decision }); validateHostAnswers(entry, answers); }
        catch (error) { await fail(error?.status ?? 400, error?.message ?? String(error), error?.code ?? 'bad-answers', snapshot); }
        const ok = external.settleQuestion(cardId, answers);
        if (!ok) await fail(409, 'Card is not actionable: not-waiting', 'card-not-actionable', snapshot);
        resultText = 'Host question answered (' + answers.length + ' answer(s)).';
      } else {
        const questions = (cont.item.questions || []).map(q => ({ ...q }));
        const temp = { cardId, sessionId: cont.item.sessionId ?? null, questions, intents: [], mode: 'continued', callId: cont.item.callId };
        snapshot = hostQuestionSnapshot(temp);
        let answers;
        try { answers = normalizeHostQuestionAnswers(temp, { ...input, decision }); validateHostAnswers(temp, answers); }
        catch (error) { await fail(error?.status ?? 400, error?.message ?? String(error), error?.code ?? 'bad-answers', snapshot); }
        const uq = safeGet(ctx, 'userQuestions');
        if (!uq || typeof uq.answer !== 'function') await fail(503, 'userQuestions service is unavailable', 'userquestions-unavailable', snapshot);
        let accepted = false;
        try { accepted = uq.answer(cont.agent, cont.item.callId, { answers }); } catch (error) { await fail(409, error?.message ?? String(error), 'answer-rejected', snapshot); }
        if (!accepted) await fail(409, 'The continued question is no longer answerable', 'card-not-actionable', snapshot);
        resultText = 'Host question (continued) answered.';
      }
      afterCard = { cardId, rev: 1, kind: 'host-question', title: snapshot.title, phase: 'settled' };
    } else if (source === 'group') {
      const api = getGroupApi();
      const manager = api && api.manager;
      let card;
      try { card = (manager.snapshotOf(sessionId)?.cards ?? []).find(c => c.id === cardId && (c.kind === 'cli_approval' || c.kind === 'task_delegation') && c.status === 'pending_auth'); } catch { card = undefined; }
      if (!card) await fail(404, 'Unknown pending Deep Group card: ' + cardId, 'card-not-found');
      snapshot = groupCardSnapshot(card);
      if (input.rev !== undefined && input.rev !== 1) await fail(409, 'Stale revision: group card rev is 1', 'stale-revision', snapshot);
      const mapped = decision === 'once' || decision === 'approve' || decision === 'allow' ? 'once' : decision === 'session' ? 'session' : decision === 'reject' ? 'reject' : null;
      if (mapped === null) await fail(400, 'Unsupported Deep Group decision: ' + decision + ' (use once, session or reject)', 'unsupported-decision', snapshot);
      try { await manager.decideDelegation(agent.session, cardId, mapped); } catch (error) { await fail(409, error?.message ?? String(error), 'group-decision-rejected', snapshot); }
      resultText = 'Deep Group card ' + cardId + ' decided: ' + mapped + '.';
      afterCard = { cardId, rev: 1, kind: card.kind, title: snapshot.title, phase: 'settled', decision: mapped };
    } else {
      await fail(400, 'Unknown headless source: ' + source + ' (use ledger, group, host-approval or host-question)', 'invalid-source');
    }

    try { scanWatch(sessionId); } catch { /* ignore */ }
    const auditEntry = await audit.append({ event: 'decision', actor, actorSource, ...(policyRule ? { policyRule } : {}), sessionId, cardId, rev: 1, cardKind: snapshot.kind, cardTitle: snapshot.title, cardDigest: cardDigest(snapshot), snapshot, decision, requested, via, outcome: 'success', httpStatus: 200, resultText, durationMs: Date.now() - startedAt, source, ...(meta.remote ? { remote: meta.remote } : {}), ...(meta.principal ? { principal: meta.principal } : {}) });
    return { ok: true, httpStatus: 200, source, decision, actor, sessionId, cardId, rev: 1, result: { kind: 'success', text: resultText }, card: afterCard, task: taskSummary(agent), audit: { path: audit.path, entry: auditEntry } };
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
    const cardSource = typeof input.source === 'string' && input.source.trim() !== '' ? input.source.trim() : 'ledger';
    if (cardSource !== 'ledger') return await decideExternal(cardSource, input, meta, { startedAt, actor, actorSource, policyRule, via, sessionId, cardId });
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

  async function taskStatus({ sessionId, resume = false } = {}) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new HeadlessError(400, 'sessionId is required', 'missing-session');
    const id = sessionId.trim();
    const api = getTaskApi();
    if (!api || typeof api.read !== 'function') throw new HeadlessError(503, 'Task card runtime is unavailable', 'task-unavailable');
    const agent = await agentOf(id, { resume: resume === true });
    if (!agent) throw new HeadlessError(404, 'session is not live; pass resume=1 to load a persisted session', 'not-live');
    let state;
    try { state = api.read(agent.session); } catch { throw new HeadlessError(500, 'Could not read task state', 'task-unreadable'); }
    const view = taskView(state);
    const cards = waitingCardSummaries(agent);
    const task = taskSnapshotOf(state);
    if (task.closed) {
      const verdicts = closedVerdictsOf(agent);
      if (verdicts) task.closedVerdicts = verdicts;
    }
    return {
      ok: true,
      sessionId: id,
      agent: agentInfo(agent),
      task,
      execution: executionSummaryOf(view, cards.length),
      cards,
    };
  }

  async function taskControl(input = {}, meta = {}) {
    const startedAt = Date.now();
    const actor = sanitizeActor(input.actor);
    if (actor === '') throw new HeadlessError(400, 'actor is required (who is controlling the task)', 'missing-actor');
    const actorSource = meta.actorSource ?? 'request';
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    const rawOp = typeof input.op === 'string' ? input.op.trim().toLowerCase() : '';
    const opMap = { pause: 'pause', resume: 'resume', cancel: 'request-drop', 'request-drop': 'request-drop' };
    const op = opMap[rawOp] ?? null;
    const reason = typeof input.reason === 'string' ? sanitizeText(input.reason, 200) : '';
    const requested = {
      op: rawOp || null,
      ...(input.rev !== undefined ? { rev: input.rev } : {}),
      ...(reason ? { reason } : {}),
      ...(typeof input.comment === 'string' && input.comment.trim() ? { comment: sanitizeText(input.comment, 600) } : {}),
    };
    const auditBase = () => ({
      event: 'task-control', actor, actorSource, sessionId: sessionId || null,
      op: rawOp || null, commandOp: op, requested, via: 'headless',
      ...(meta.remote ? { remote: meta.remote } : {}),
      ...(meta.principal ? { principal: meta.principal } : {}),
    });
    const reject = async (status, error, extra = {}) => {
      await appendAuditSafe({ ...auditBase(), outcome: 'error', httpStatus: status, error: error?.message ?? String(error),
        errorCode: error?.code ?? null, durationMs: Date.now() - startedAt, ...extra });
      throw error;
    };
    await requireAudit();
    if (sessionId === '') await reject(400, new HeadlessError(400, 'sessionId is required', 'missing-session'));
    if (op === null) await reject(400, new HeadlessError(400, 'Unsupported task control op: ' + (rawOp || '(missing)') + ' (use pause, resume or cancel)', 'unsupported-op'));
    if (input.rev !== undefined && (!Number.isSafeInteger(input.rev) || input.rev < 1)) {
      await reject(400, new HeadlessError(400, 'rev must be a positive integer', 'invalid-rev'));
    }
    let agent;
    try { agent = await agentOf(sessionId, { resume: input.resume !== false }); }
    catch (error) { await reject(error?.status ?? 500, error); }
    if (!agent) await reject(404, new HeadlessError(404, 'session is not live', 'not-live'));
    const api = getTaskApi();
    const readTask = () => {
      try { return api && typeof api.read === 'function' ? api.read(agent.session) : null; } catch { return null; }
    };
    const stateBefore = readTask();
    const viewBefore = stateBefore ? taskView(stateBefore) : null;
    const before = viewBefore ? taskSummaryFromView(viewBefore) : null;
    let rev = input.rev;
    if (rev === undefined && op !== 'pause') rev = viewBefore?.rev ?? undefined;
    if (op !== 'pause' && (rev === undefined || !Number.isSafeInteger(rev) || rev < 1)) {
      await reject(400, new HeadlessError(400, 'rev is required for this op', 'invalid-rev'), { taskBefore: before });
    }
    const payload = {
      op, sessionId, via: 'headless',
      ...(op === 'pause' ? (reason ? { reason } : {}) : { rev }),
    };
    const commands = getCommands();
    if (!commands || typeof commands.execute !== 'function') {
      await reject(503, new HeadlessError(503, 'Command service is unavailable', 'commands-unavailable'), { taskBefore: before });
    }
    let result;
    let commandId = null;
    try {
      const execution = await commands.execute(agent, '/deep-ptc-task-control ' + JSON.stringify(payload), [], meta.signal ?? new AbortController().signal);
      if (execution !== undefined) {
        commandId = execution.commandId ?? null;
        result = execution.result;
      }
    } catch (error) {
      result = { kind: 'error', text: String(error?.message ?? error) };
    }
    if (result === undefined) result = { kind: 'error', text: 'The task control command returned no result.' };
    const stateAfter = readTask();
    const viewAfter = stateAfter ? taskView(stateAfter) : null;
    const after = viewAfter ? taskSummaryFromView(viewAfter) : null;
    const cards = waitingCardSummaries(agent);
    const ok = result?.kind === 'success';
    const code = codeFromText(result?.text);
    let httpStatus = 200;
    if (!ok) {
      if (code && /stale|not-paused|in-progress|not-applied/u.test(code)) httpStatus = 409;
      else if (code && /unavailable/u.test(code)) httpStatus = 503;
      else if (code && /invalid|wrong-session|no-surface/u.test(code)) httpStatus = 400;
      else httpStatus = 400;
    }
    const entry = {
      ...auditBase(),
      requested: { ...requested, ...(rev !== undefined ? { rev } : {}) },
      outcome: ok ? 'success' : 'error',
      httpStatus,
      resultText: result?.text ?? null,
      commandId,
      taskBefore: before,
      taskAfter: after,
      cards,
      ...(ok ? {} : { error: result?.text ?? 'Task control failed', errorCode: code ?? 'control-rejected' }),
      durationMs: Date.now() - startedAt,
    };
    const auditEntry = await appendAuditSafe(entry);
    if (!ok) {
      throw new HeadlessError(httpStatus, result?.text ?? 'Task control failed', code ?? 'control-rejected', {
        result, commandId, auditEntry, currentRev: after?.rev ?? before?.rev ?? null, task: after, cards,
      });
    }
    return {
      ok: true,
      httpStatus,
      op: rawOp,
      commandOp: op,
      actor,
      sessionId,
      rev: after?.rev ?? rev ?? null,
      commandId,
      result,
      task: after,
      cards,
      audit: { path: audit.path, entry: auditEntry },
    };
  }

  async function createSession(input = {}, meta = {}) {
    const startedAt = Date.now();
    const actor = sanitizeActor(input.actor);
    if (actor === '') throw new HeadlessError(400, 'actor is required (who is creating the conversation)', 'missing-actor');
    const actorSource = meta.actorSource ?? 'request';
    const prompt = sanitizeText(typeof input.prompt === 'string' ? input.prompt : typeof input.text === 'string' ? input.text : '', 20000);
    const requested = {
      ...(typeof input.cwd === 'string' && input.cwd.trim() ? { cwd: input.cwd.trim() } : {}),
      ...(typeof input.workspaceId === 'string' && input.workspaceId.trim() ? { workspaceId: input.workspaceId.trim() } : {}),
      agentPreset: 'deep-ptc',
      ...(prompt ? { prompt } : {}),
    };
    const reject = async (status, error, extra = {}) => {
      await appendAuditSafe({ event: 'create', actor, actorSource, sessionId: extra.sessionId ?? null,
        requested, outcome: 'error', httpStatus: status, error: error?.message ?? String(error), errorCode: error?.code ?? null,
        durationMs: Date.now() - startedAt, ...(meta.remote ? { remote: meta.remote } : {}), ...(meta.principal ? { principal: meta.principal } : {}), ...extra });
      throw error;
    };
    await requireAudit();
    if (requested.cwd && requested.workspaceId) await reject(400, new HeadlessError(400, 'pass cwd or workspaceId, not both', 'invalid-target'));
    const controller = getController();
    if (!controller || typeof controller.create !== 'function') {
      await reject(503, new HeadlessError(503, 'session controller is unavailable', 'controller-unavailable'));
    }
    let created;
    try {
      created = await controller.create({
        ...(requested.cwd ? { cwd: requested.cwd } : {}),
        ...(requested.workspaceId ? { workspaceId: requested.workspaceId } : {}),
        agentPreset: 'deep-ptc',
      });
    } catch (error) {
      await reject(500, new HeadlessError(500, 'Could not create session: ' + (error?.message ?? error), 'create-failed'));
    }
    const sessionId = typeof created?.sessionId === 'string' && created.sessionId !== ''
      ? created.sessionId
      : typeof created?.id === 'string' ? created.id : '';
    if (sessionId === '') await reject(500, new HeadlessError(500, 'session creation returned no sessionId', 'create-failed'));
    let promptResult = null;
    if (prompt) {
      if (typeof controller.prompt !== 'function') {
        await reject(503, new HeadlessError(503, 'session prompt service is unavailable', 'prompt-unavailable'), { sessionId });
      }
      try {
        promptResult = await controller.prompt({
          requestId: randomUUID(), sessionId, mode: 'queue',
          content: [{ type: 'text', text: prompt }],
        }, meta.signal ?? new AbortController().signal);
      } catch (error) {
        await reject(500, new HeadlessError(500, 'session created but the prompt was rejected: ' + (error?.message ?? error), 'prompt-failed', { sessionId }), { sessionId });
      }
    }
    const agents = getAgents();
    let agent = null;
    try { agent = typeof agents?.get === 'function' ? agents.get(sessionId) : null; } catch { agent = null; }
    const entry = {
      event: 'create', actor, actorSource, sessionId, requested,
      agentPreset: created?.agentPreset ?? 'deep-ptc', outcome: 'success', httpStatus: 200,
      prompt: promptResult, durationMs: Date.now() - startedAt,
      ...(meta.remote ? { remote: meta.remote } : {}), ...(meta.principal ? { principal: meta.principal } : {}),
    };
    const auditEntry = await appendAuditSafe(entry);
    return {
      ok: true, sessionId, agentPreset: created?.agentPreset ?? 'deep-ptc',
      agent: agent ? agentInfo(agent) : null, prompt: promptResult,
      audit: { path: audit.path, entry: auditEntry },
    };
  }

  async function sendMessage(input = {}, meta = {}) {
    const startedAt = Date.now();
    const actor = sanitizeActor(input.actor);
    if (actor === '') throw new HeadlessError(400, 'actor is required (who is sending the message)', 'missing-actor');
    const actorSource = meta.actorSource ?? 'request';
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    const text = sanitizeText(typeof input.text === 'string' ? input.text : typeof input.message === 'string' ? input.message : '', 20000);
    const mode = input.mode === 'queue' ? 'queue' : 'steer';
    const requested = { text, mode, ...(typeof input.comment === 'string' && input.comment.trim() ? { comment: sanitizeText(input.comment, 600) } : {}) };
    const reject = async (status, error, extra = {}) => {
      await appendAuditSafe({ event: 'message', actor, actorSource, sessionId: sessionId || null, requested, mode,
        sourceKind: HEADLESS_SOURCE, outcome: 'error', httpStatus: status, error: error?.message ?? String(error), errorCode: error?.code ?? null,
        durationMs: Date.now() - startedAt, ...(meta.remote ? { remote: meta.remote } : {}), ...(meta.principal ? { principal: meta.principal } : {}), ...extra });
      throw error;
    };
    await requireAudit();
    if (sessionId === '') await reject(400, new HeadlessError(400, 'sessionId is required', 'missing-session'));
    if (text === '') await reject(400, new HeadlessError(400, 'text is required', 'missing-text'), { sessionId });
    let agent;
    try { agent = await agentOf(sessionId, { resume: input.resume !== false }); }
    catch (error) { await reject(error?.status ?? 500, error, { sessionId }); }
    if (!agent) await reject(404, new HeadlessError(404, 'session is not live', 'not-live'), { sessionId });
    const cardsBefore = waitingCardSummaries(agent);
    let message;
    try {
      const summary = sanitizeText(typeof input.summary === 'string' && input.summary.trim() ? input.summary : 'Headless message', 120);
      message = await buildMessage(text, { kind: HEADLESS_SOURCE, form: 'notice', summary, actor });
    } catch (error) {
      await reject(500, new HeadlessError(500, 'Could not build the message: ' + (error?.message ?? error), 'message-failed'), { sessionId });
    }
    try {
      if (mode === 'queue') {
        if (typeof agent.followup === 'function') agent.followup(message);
        else if (typeof agent.send === 'function') agent.send(message, 'next-turn', true);
        else throw new Error('followup is unavailable');
      } else {
        if (typeof agent.steer === 'function') agent.steer(message);
        else if (typeof agent.send === 'function') agent.send(message, 'next-step', true);
        else throw new Error('steer is unavailable');
      }
    } catch (error) {
      await reject(500, new HeadlessError(500, 'Could not deliver the message: ' + (error?.message ?? error), 'message-failed'), { sessionId, cardsBefore });
    }
    const cardsAfter = waitingCardSummaries(agent);
    let task = null;
    try {
      const api = getTaskApi();
      if (api && typeof api.read === 'function') task = taskSummaryFromView(taskView(api.read(agent.session)));
    } catch { /* task summary is informative only */ }
    const entry = {
      event: 'message', actor, actorSource, sessionId, requested, mode,
      messageId: message?.id ?? null, sourceKind: HEADLESS_SOURCE, outcome: 'success', httpStatus: 200,
      cardsBefore, cardsAfter, task, durationMs: Date.now() - startedAt,
      ...(meta.remote ? { remote: meta.remote } : {}), ...(meta.principal ? { principal: meta.principal } : {}),
    };
    const auditEntry = await appendAuditSafe(entry);
    return {
      ok: true, sessionId, mode, actor, messageId: message?.id ?? null, sourceKind: HEADLESS_SOURCE, accepted: true,
      cardsBefore, cardsAfter, task, audit: { path: audit.path, entry: auditEntry },
    };
  }

  async function groupStatus({ sessionId, resume = false } = {}) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new HeadlessError(400, 'sessionId is required', 'missing-session');
    const id = sessionId.trim();
    const api = getGroupApi();
    if (!api || typeof api !== 'object') return { ok: true, sessionId: id, enabled: false, state: null };
    let enabled = true;
    try { enabled = typeof api.enabled === 'function' ? api.enabled() !== false : true; } catch { enabled = false; }
    const agent = await agentOf(id, { resume: resume === true });
    if (!agent) throw new HeadlessError(404, 'session is not live; pass resume=1 to load a persisted session', 'not-live');
    const manager = api.manager;
    let state = null;
    if (manager && typeof manager.snapshotOf === 'function') {
      try { state = manager.snapshotOf(id); } catch (error) {
        throw new HeadlessError(500, 'Could not read Deep Group state: ' + (error?.message ?? error), 'group-unreadable');
      }
    }
    return { ok: true, sessionId: id, enabled, agent: agentInfo(agent), state };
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
      watch: watchStatus(),
      matrix: { rules: MATRIX_RULES.length },
      external: { hostApprovals: external.listHostApprovals().length, hostQuestions: external.listHostQuestions().length },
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
      if (disposed) return;
      const id = session?.id;
      if (!id) return;
      if (event?.type === LEDGER_EVENT) schedule(id);
      scheduleWatch(id);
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
    watchStartupTimer = setTimeout(() => {
      watchStartupTimer = null;
      if (!disposed) { try { scanWatch(); } catch (error) { logger?.warn?.('Deep PTC watch startup scan failed (%s)', error?.message ?? error); } }
    }, 200);
    watchStartupTimer.unref?.();
  }

  function dispose() {
    disposed = true;
    try { external.dispose(); } catch { /* ignore */ }
    try { offEvent?.(); } catch { /* already gone */ }
    offEvent = null;
    if (startupTimer) clearTimeout(startupTimer);
    startupTimer = null;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    if (watchStartupTimer) clearTimeout(watchStartupTimer);
    watchStartupTimer = null;
    for (const timer of watchTimers.values()) clearTimeout(timer);
    watchTimers.clear();
    for (const handle of resumed.values()) {
      try { Promise.resolve(handle?.dispose?.()).catch(() => {}); } catch { /* ignore */ }
    }
    resumed.clear();
  }

  return { listPending, show, decide, taskStatus, taskControl, createSession, sendMessage, groupStatus,
    health, auditEntries, evaluateAuto, start, dispose, expectedToken, audit, tokenInfo, dshHome, env,
    watchLog, watchPoll, watchStatus, scanWatch };
}
