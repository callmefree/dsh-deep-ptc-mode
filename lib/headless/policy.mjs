// Headless auto-confirm policy: OFF by default. When enabled, only explicitly whitelisted
// conversations/cards are eligible; everything else still waits for a reviewer (Big Fat Fish).
// Pure: reads the optional policy file and environment, no host service.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TASK_ASK, TASK_CONFIRM } from '../tasks/task-bodies.mjs';
import { QUESTION_KIND } from '../cards/card-questions.mjs';
import { matrixAutoConfirmAllowed } from './matrix.mjs';

const DEFAULT_POLICY_FILE = 'deep-ptc-headless-policy.json';
const DEFAULT_MAX_ITEMS = 100;
const DEFAULT_ACTOR = 'policy:auto-confirm';

function envFlag(value) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim().toLowerCase();
  if (text === '') return undefined;
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return undefined;
}

function cleanId(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 200) : undefined;
}

function readPolicyFile(file, errors) {
  if (!file || !existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push('policy file must contain a JSON object');
      return {};
    }
    return parsed;
  } catch (error) {
    errors.push('policy file unreadable: ' + (error?.message ?? error));
    return {};
  }
}

function normalizeEntry(raw, errors, source) {
  if (typeof raw === 'string') {
    const sessionId = cleanId(raw);
    if (!sessionId) { errors.push(source + ': empty sessionId'); return undefined; }
    return { sessionId, actor: DEFAULT_ACTOR, cardKinds: [TASK_CONFIRM], maxItems: DEFAULT_MAX_ITEMS };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { errors.push(source + ': whitelist entry must be a string or object'); return undefined; }
  const sessionId = cleanId(raw.sessionId);
  if (!sessionId) { errors.push(source + ': sessionId required'); return undefined; }
  const actor = typeof raw.actor === 'string' && raw.actor.trim() !== '' ? raw.actor.trim().slice(0, 120) : DEFAULT_ACTOR;
  const cardKinds = Array.isArray(raw.cardKinds) && raw.cardKinds.length > 0
    ? raw.cardKinds.filter(kind => typeof kind === 'string' && kind !== '')
    : [TASK_CONFIRM];
  const maxItems = Number.isSafeInteger(raw.maxItems) && raw.maxItems > 0 ? raw.maxItems : DEFAULT_MAX_ITEMS;
  return { sessionId, actor, cardKinds, maxItems };
}

function normalizePolicy(raw, errors) {
  const whitelist = new Map();
  const autoAnswer = [];
  const autoConfirm = raw?.autoConfirm && typeof raw.autoConfirm === 'object' && !Array.isArray(raw.autoConfirm) ? raw.autoConfirm : {};
  const listed = Array.isArray(autoConfirm.whitelist) ? autoConfirm.whitelist : Array.isArray(autoConfirm.sessions) ? autoConfirm.sessions : [];
  listed.forEach((row, index) => {
    const entry = normalizeEntry(row, errors, 'autoConfirm.whitelist[' + index + ']');
    if (entry) whitelist.set(entry.sessionId, entry);
  });
  const answers = Array.isArray(raw?.autoAnswer) ? raw.autoAnswer : [];
  answers.forEach((row, index) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) { errors.push('autoAnswer[' + index + ']: expected an object'); return; }
    const sessionId = cleanId(row.sessionId);
    const cardId = typeof row.cardId === 'string' && row.cardId.trim() !== '' ? row.cardId.trim().slice(0, 64) : undefined;
    const answersObject = row.answers && typeof row.answers === 'object' && !Array.isArray(row.answers) ? row.answers : undefined;
    if (!sessionId || !cardId || !answersObject) { errors.push('autoAnswer[' + index + ']: sessionId, cardId and answers are required'); return; }
    const actor = typeof row.actor === 'string' && row.actor.trim() !== '' ? row.actor.trim().slice(0, 120) : 'policy:auto-answer';
    autoAnswer.push({ sessionId, cardId, answers: answersObject, actor, ruleId: 'autoAnswer:' + sessionId + ':' + cardId });
  });
  return { whitelist, autoAnswer, fileEnabled: autoConfirm.enabled === true };
}

/** Load the effective headless policy. Enabled requires an explicit env/file switch AND a whitelist. */
export function loadHeadlessPolicy({ env = process.env, dshHome } = {}) {
  const errors = [];
  const file = typeof env.DEEP_PTC_POLICY_FILE === 'string' && env.DEEP_PTC_POLICY_FILE.trim() !== ''
    ? env.DEEP_PTC_POLICY_FILE.trim()
    : typeof env.DEEP_PTC_AUTO_CONFIRM_POLICY === 'string' && env.DEEP_PTC_AUTO_CONFIRM_POLICY.trim() !== ''
      ? env.DEEP_PTC_AUTO_CONFIRM_POLICY.trim()
      : dshHome ? join(dshHome, DEFAULT_POLICY_FILE) : undefined;
  const raw = readPolicyFile(file, errors);
  const normalized = normalizePolicy(raw, errors);
  const envEnabled = envFlag(env.DEEP_PTC_AUTO_CONFIRM);
  const enabled = envEnabled === false ? false : envEnabled === true ? true : normalized.fileEnabled;
  const envList = typeof env.DEEP_PTC_AUTO_CONFIRM_WHITELIST === 'string'
    ? env.DEEP_PTC_AUTO_CONFIRM_WHITELIST.split(',').map(part => part.trim()).filter(Boolean)
    : [];
  envList.forEach((value, index) => {
    const entry = normalizeEntry(value, errors, 'DEEP_PTC_AUTO_CONFIRM_WHITELIST[' + index + ']');
    if (entry && !normalized.whitelist.has(entry.sessionId)) normalized.whitelist.set(entry.sessionId, entry);
  });
  const active = enabled && (normalized.whitelist.size > 0 || normalized.autoAnswer.length > 0);
  const reason = !enabled ? 'disabled' : !active ? 'no-whitelist' : 'enabled';
  return {
    enabled,
    active,
    reason,
    whitelist: normalized.whitelist,
    autoAnswer: normalized.autoAnswer,
    errors,
    file: file ?? null,
  };
}

/**
 * Decide whether one waiting card is eligible for automatic handling.
 * Returns null (not eligible / policy off), { action: 'skip', reason, ... } or
 * { action: 'confirm' | 'answer', actor, ruleId, ... }.
 */
export function matchAutoDecision(policy, sessionId, card) {
  if (!policy || policy.active !== true || !sessionId || !card) return null;
  if (card.kind === QUESTION_KIND || card.kind === TASK_ASK) {
    const rule = policy.autoAnswer.find(row => row.sessionId === sessionId && row.cardId === card.id);
    if (!rule) return null;
    return { action: 'answer', answers: rule.answers, actor: rule.actor, ruleId: rule.ruleId };
  }
  const entry = policy.whitelist.get(sessionId);
  if (!entry) return null;
  if (!entry.cardKinds.includes(card.kind)) return null;
  const ruleId = 'autoConfirm:' + sessionId;
  if (card.kind !== TASK_CONFIRM) return { action: 'skip', reason: 'kind-not-auto-confirmable', actor: entry.actor, ruleId };
  if (card.requiresHostShutdown === true) return { action: 'skip', reason: 'requires-host-shutdown', actor: entry.actor, ruleId };
  if (card.coordinator && card.coordinator !== 'dsh') return { action: 'skip', reason: 'external-coordinator', actor: entry.actor, ruleId };
  if (!matrixAutoConfirmAllowed({ source: 'ledger', ...card })) return { action: 'skip', reason: 'matrix-not-auto-confirmable', actor: entry.actor, ruleId };
  const items = Array.isArray(card.items) ? card.items : [];
  if (items.length === 0) return { action: 'skip', reason: 'empty-card', actor: entry.actor, ruleId };
  if (items.length > entry.maxItems) return { action: 'skip', reason: 'too-many-items', actor: entry.actor, ruleId };
  if (!items.some(item => item.section === 'goal') || !items.some(item => item.section === 'acceptance')) {
    return { action: 'skip', reason: 'missing-goal-or-acceptance', actor: entry.actor, ruleId };
  }
  return { action: 'confirm', actor: entry.actor, ruleId };
}
