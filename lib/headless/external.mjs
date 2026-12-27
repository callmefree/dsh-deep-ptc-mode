// Non-ledger pending surfaces for the headless channel (new in 3.2.1-fork).
//
// The ledger only knows its six card kinds. Four real waiting surfaces lived outside it and were
// invisible to the 3.0.5 watch guard (silent hangs):
//   host-approval  ctx.approval.request -> the approval/request waterfall (sandbox escalation)
//   host-question  user-questions/request waterfall (ask_user_question, approval intent, plan-review)
//   group          Deep Group cli_approval / task_delegation with status == 'pending_auth'
//   continued      a timed host question that became continued in the userQuestions projection
//
// This module records them, exposes snapshots for the same watch feed and #decide channel, and
// races a Muse decision against the normal browser answerer (next()) so neither loses the card.

import { randomUUID } from 'node:crypto';
import { cardDigest } from './render.mjs';
import { classifyCard, matrixFooter } from './matrix.mjs';

const APPROVAL_OUTCOMES = new Set(['allowed-once', 'rejected', 'cancelled']);

function textOf(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try { return JSON.stringify(value); } catch { return String(value); }
}

function copyQuestion(q) {
  const out = { id: String(q?.id ?? ''), question: String(q?.question ?? q?.prompt ?? '') };
  if (q?.header !== undefined) out.header = String(q.header);
  if (q?.detail !== undefined) out.detail = String(q.detail);
  if (q?.prompt !== undefined && q?.question === undefined) out.question = String(q.prompt);
  if (Array.isArray(q?.options)) out.options = q.options.map(o => ({ label: String(o?.label ?? o?.value ?? ''), ...(o?.description !== undefined ? { description: String(o.description) } : {}), ...(o?.value !== undefined ? { value: String(o.value) } : {}) }));
  if (q?.multiSelect === true) out.multiSelect = true;
  if (q?.intent && typeof q.intent === 'object') out.intent = JSON.parse(JSON.stringify(q.intent));
  return out;
}

function hasPause(card) {
  return (Array.isArray(card?.questions) && card.questions.some(q => Array.isArray(q?.options) && q.options.some(o => o?.effect === 'pause')))
    || (Array.isArray(card?.actions) && card.actions.some(a => a?.effect === 'pause'));
}

// ---- host approval/request ----------------------------------------------------------------

export function hostApprovalSnapshot(entry) {
  return {
    id: entry.cardId, rev: 1, kind: 'host-approval', source: 'host-approval', phase: 'open',
    title: 'Host approval: ' + (entry.toolName || 'tool'),
    toolName: entry.toolName, callId: entry.callId, reason: entry.reason, displayReason: entry.displayReason,
    sessionId: entry.sessionId, startedAt: entry.startedAt,
  };
}

export function hostApprovalReviewText(entry) {
  const s = hostApprovalSnapshot(entry);
  const lines = [
    '# Host approval: ' + (entry.toolName || 'tool') + ' requests privileged execution',
    'card: ' + s.id + ' · rev: 1 · kind: host-approval · source: host-approval',
    'session: ' + entry.sessionId + ' · status: WAITING FOR REVIEW',
    'toolName: ' + entry.toolName,
    'callId: ' + (entry.callId ?? '(none)'),
    'reason: ' + textOf(entry.reason),
    'displayReason: ' + textOf(entry.displayReason),
    '',
    'Decisions: approve -> allowed-once | reject -> rejected | cancel -> cancelled',
    'Card reference: --session ' + entry.sessionId + ' --card ' + s.id + ' --rev 1 --source host-approval',
  ].join('\n');
  return lines + matrixFooter({ source: 'host-approval', kind: 'host-approval', toolName: entry.toolName, callId: entry.callId, reason: entry.reason, displayReason: entry.displayReason });
}

// ---- host user-questions/request ---------------------------------------------------------

export function hostQuestionSnapshot(entry) {
  return {
    id: entry.cardId, rev: 1, kind: 'host-question', source: 'host-question', phase: 'open',
    mode: entry.mode || 'open', callId: entry.callId ?? null, title: entry.title || 'Host question',
    questions: (entry.questions || []).map(copyQuestion),
    intents: entry.intents || [],
  };
}

export function hostQuestionReviewText(entry) {
  const s = hostQuestionSnapshot(entry);
  const lines = [
    '# ' + (entry.title || 'Host question'),
    'card: ' + s.id + ' · rev: 1 · kind: host-question · source: host-question' + (s.mode === 'continued' ? ' · mode: continued' : ' · mode: open'),
    'session: ' + entry.sessionId + ' · status: WAITING FOR REVIEW',
  ];
  for (const q of s.questions) {
    lines.push('- ' + q.id + (q.multiSelect ? ' (multi)' : '') + ': ' + q.question);
    if (q.detail) lines.push('    detail: ' + q.detail);
    if (q.options) for (const o of q.options) lines.push('    - ' + o.label + (o.description ? ' — ' + o.description : ''));
    if (q.intent) lines.push('    intent: ' + JSON.stringify(q.intent));
  }
  lines.push('', 'Decisions: answer (--answers JSON or --set qid=optionLabel ...) | skip | approve / reject (intent.kind=approval only)');
  lines.push('Card reference: --session ' + entry.sessionId + ' --card ' + s.id + ' --rev 1 --source host-question');
  return lines.join('\n') + matrixFooter({ source: 'host-question', kind: 'host-question', intents: s.intents, mode: s.mode, questions: s.questions });
}

// ---- Deep Group pending_auth cards --------------------------------------------------------

export function groupCardSnapshot(card) {
  const out = {
    id: card.id, rev: 1, kind: card.kind, source: 'group', phase: 'open', title: card.title,
    status: card.status, from: card.from, to: card.to, severity: card.severity, priority: card.priority,
    summary: card.summary, repro: card.repro, items: Array.isArray(card.items) ? card.items : [],
    epoch: card.epoch, taskVersion: card.taskVersion, leaderRev: card.leaderRev,
    createdAt: card.createdAt, updatedAt: card.updatedAt,
  };
  return out;
}

export function groupCardReviewText(card) {
  const s = groupCardSnapshot(card);
  const lines = [
    '# Deep Group ' + card.kind + ': ' + (card.title || card.id),
    'card: ' + s.id + ' · rev: 1 · kind: ' + card.kind + ' · source: group · status: ' + (card.status || 'pending_auth'),
    'from: ' + String(card.from ?? '') + ' -> to: ' + String(card.to ?? '') + (s.severity ? ' · severity: ' + s.severity : ''),
    'summary: ' + textOf(card.summary),
  ];
  if (card.repro) { lines.push('repro:'); lines.push(String(card.repro)); }
  if (Array.isArray(card.items) && card.items.length) for (const it of card.items) lines.push('- [' + (it.section || 'item') + '] ' + (it.text || JSON.stringify(it)));
  if (card.taskVersion !== undefined) lines.push('taskVersion: ' + card.taskVersion + (card.leaderRev !== undefined ? ' · leaderRev: ' + card.leaderRev : ''));
  lines.push('', card.kind === 'cli_approval' ? 'Decisions: once | reject (session needs explicit user grant)' : 'Decisions: once | session | reject');
  lines.push('Card reference: --session ' + (card.__sessionId || '<sid>') + ' --card ' + s.id + ' --rev 1 --source group');
  return lines.join('\n') + matrixFooter({ source: 'group', kind: card.kind, from: card.from, to: card.to, status: card.status, severity: card.severity, summary: card.summary, repro: card.repro });
}

// ---- answer normalization for host questions ---------------------------------------------

export function normalizeHostQuestionAnswers(entry, input = {}) {
  const qs = entry.questions || [];
  const decision = typeof input.decision === 'string' ? input.decision : 'answer';
  if (decision === 'skip') return qs.map(q => ({ id: q.id, selected: [] }));
  if (decision === 'reject' || decision === 'approve') {
    if (!qs.every(q => q?.intent && q.intent.kind === 'approval')) throw Object.assign(new Error('approve/reject is only valid for an approval-intent host question'), { status: 400, code: 'wrong-card-kind' });
    const key = decision === 'approve' ? 'approve' : 'reject';
    return qs.map(q => ({ id: q.id, selected: [String(q.intent[key])] }));
  }
  let raw = input.answers;
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.answers)) raw = raw.answers;
  if (Array.isArray(raw)) {
    const map = new Map();
    for (const a of raw) { if (!a || typeof a !== 'object') continue; map.set(String(a.id), a); }
    return qs.map(q => {
      const a = map.get(q.id);
      const selected = Array.isArray(a?.selected) ? a.selected.map(String) : [];
      const custom = typeof a?.custom === 'string' && a.custom.trim() !== '' ? a.custom.slice(0, 2000) : undefined;
      return { id: q.id, selected, ...(custom !== undefined ? { custom } : {}) };
    });
  }
  if (raw && typeof raw === 'object') {
    return qs.map(q => {
      let v = raw[q.id];
      if (v === undefined) return { id: q.id, selected: [] };
      if (typeof v === 'string') return { id: q.id, selected: [v] };
      if (Array.isArray(v)) return { id: q.id, selected: v.map(String) };
      if (v && typeof v === 'object') return { id: q.id, selected: Array.isArray(v.selected) ? v.selected.map(String) : [], ...(typeof v.custom === 'string' && v.custom.trim() !== '' ? { custom: v.custom.slice(0, 2000) } : {}) };
      return { id: q.id, selected: [] };
    });
  }
  throw Object.assign(new Error('answers must be an object or an array'), { status: 400, code: 'missing-answers' });
}

export function validateHostAnswers(entry, answers) {
  const qs = entry.questions || [];
  if (!Array.isArray(answers) || answers.length !== qs.length) throw Object.assign(new Error('answers must name each question exactly once'), { status: 400, code: 'bad-answers' });
  const byId = new Map(qs.map(q => [q.id, q]));
  for (const a of answers) {
    const q = byId.get(a.id);
    if (!q) throw Object.assign(new Error('unknown question id: ' + a.id), { status: 400, code: 'bad-answers' });
    if (!Array.isArray(a.selected)) throw Object.assign(new Error('selected must be an array'), { status: 400, code: 'bad-answers' });
    if (a.selected.length > 0 && Array.isArray(q.options) && q.options.length > 0) {
      const labels = new Set(q.options.map(o => String(o.label)));
      for (const s of a.selected) if (!labels.has(String(s))) throw Object.assign(new Error('selected label is not an option label: ' + s), { status: 400, code: 'bad-answers' });
    }
  }
  return answers;
}

// ---- tracker ----------------------------------------------------------------------------

export function createExternalSources({ ctx = null, logger = {}, notifyChange = () => {} } = {}) {
  const approvals = new Map();
  const questions = new Map();
  const disposers = [];
  let disposed = false;
  let sequence = 0;

  const sidOf = agent => agent?.session?.id ?? agent?.id ?? null;
  const nextId = prefix => prefix + '-' + String(++sequence).padStart(4, '0') + '-' + randomUUID().slice(0, 8);

  function fireChange(sid) { try { if (sid) notifyChange(sid); } catch (error) { logger?.warn?.('Deep PTC headless: external change scan failed (%s)', error?.message ?? error); } }

  async function onApprovalRequest(req, next) {
    if (disposed || !req || typeof next !== 'function') return next();
    const agent = req.agent;
    const sid = sidOf(agent);
    if (!sid || !req.toolName) return next();
    const gate = Promise.withResolvers();
    const cardId = nextId('ha');
    const entry = { cardId, sessionId: sid, agent, toolName: String(req.toolName), callId: req.callId ?? null, reason: req.reason ?? null, displayReason: req.displayReason ?? null, signal: req.signal ?? null, startedAt: Date.now(), gate, state: 'open' };
    approvals.set(cardId, entry);
    fireChange(sid);
    let onAbort = null;
    const aborted = new Promise(resolve => {
      if (req.signal?.aborted) resolve({ from: 'abort' });
      else if (req.signal?.addEventListener) { onAbort = () => resolve({ from: 'abort' }); req.signal.addEventListener('abort', onAbort, { once: true }); }
    });
    try {
      // A downstream answerer (the web UI) must keep working; if there is none or it reports
      // unavailable, that is NOT an answer: keep waiting for Muse or an abort.
      const delegated = Promise.resolve().then(() => next()).then(
        value => ({ from: 'delegate', ok: true, value }),
        error => ({ from: 'delegate', ok: false, error }),
      ).then(result => result.ok && result.value !== 'unavailable' ? result : new Promise(() => {}));
      const mine = gate.promise.then(value => ({ from: 'muse', ok: true, value }));
      const winner = await Promise.race([delegated, mine, aborted]);
      if (winner.from === 'abort') return 'cancelled';
      if (!winner.ok) throw winner.error;
      return winner.value;
    } finally {
      try { if (onAbort) req.signal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
      if (approvals.delete(cardId)) fireChange(sid);
    }
  }

  async function onUserQuestionsRequest(req, next) {
    if (disposed || !req || typeof next !== 'function' || !Array.isArray(req.questions) || req.questions.length === 0) return next();
    const agent = req.agent;
    const sid = sidOf(agent);
    if (!sid) return next();
    const gate = Promise.withResolvers();
    const cardId = nextId('hq');
    const intents = [...new Set(req.questions.map(q => q?.intent?.kind).filter(k => typeof k === 'string' && k !== ''))];
    const entry = { cardId, sessionId: sid, agent, questions: req.questions.map(copyQuestion), intents, callId: req.wait?.callId ?? null, wait: req.wait ?? null, timeout: req.timeout ?? null, mode: 'open', signal: req.signal ?? null, startedAt: Date.now(), gate, state: 'open' };
    questions.set(cardId, entry);
    fireChange(sid);
    let onAbort = null;
    const aborted = new Promise(resolve => {
      if (req.signal?.aborted) resolve({ from: 'abort' });
      else if (req.signal?.addEventListener) { onAbort = () => resolve({ from: 'abort' }); req.signal.addEventListener('abort', onAbort, { once: true }); }
    });
    try {
      const validAnswer = result => result?.ok === true && result.value && Array.isArray(result.value.answers);
      const delegated = Promise.resolve().then(() => next()).then(
        value => ({ from: 'delegate', ok: true, value }),
        error => ({ from: 'delegate', ok: false, error }),
      ).then(result => validAnswer(result) ? result : new Promise(() => {}));
      const mine = gate.promise.then(value => ({ from: 'muse', ok: true, value }));
      const winner = await Promise.race([delegated, mine, aborted]);
      if (winner.from === 'abort') throw (req.signal?.reason ?? Object.assign(new Error('user question aborted'), { code: 'ASK_ABORTED' }));
      if (!winner.ok) throw winner.error;
      return winner.value;
    } finally {
      try { if (onAbort) req.signal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
      if (questions.delete(cardId)) fireChange(sid);
    }
  }

  if (ctx && typeof ctx.on === 'function') {
    // prepend: true puts these listeners before the remote/browser answerer in the waterfall, so
    // the browser still receives every request through next() while Muse may answer in parallel.
    try { const off = ctx.on('approval/request', onApprovalRequest, { global: true, prepend: true }); if (typeof off === 'function') disposers.push(off); } catch (error) { logger?.warn?.('Deep PTC headless: approval listener unavailable (%s)', error?.message ?? error); }
    try { const off = ctx.on('user-questions/request', onUserQuestionsRequest, { global: true, prepend: true }); if (typeof off === 'function') disposers.push(off); } catch (error) { logger?.warn?.('Deep PTC headless: user-questions listener unavailable (%s)', error?.message ?? error); }
  }

  function listHostApprovals(sid) {
    return [...approvals.values()].filter(e => !sid || e.sessionId === sid).map(e => ({ source: 'host-approval', cardId: e.cardId, rev: 1, kind: 'host-approval', title: hostApprovalSnapshot(e).title, sessionId: e.sessionId, snapshot: hostApprovalSnapshot(e), reviewText: hostApprovalReviewText(e), digest: cardDigest(hostApprovalSnapshot(e)), agent: e.agent }));
  }

  function listHostQuestions(sid) {
    const out = [...questions.values()].filter(e => !sid || e.sessionId === sid).map(e => ({ source: 'host-question', cardId: e.cardId, rev: 1, kind: 'host-question', title: hostQuestionSnapshot(e).title, sessionId: e.sessionId, snapshot: hostQuestionSnapshot(e), reviewText: hostQuestionReviewText(e), digest: cardDigest(hostQuestionSnapshot(e)), agent: e.agent, mode: 'open' }));
    return out;
  }

  function listContinuedQuestions(agentList, sid) {
    const uq = (() => { try { return ctx?.get?.('userQuestions'); } catch { return undefined; } })();
    if (!uq || typeof uq.continued !== 'function') return [];
    const list = Array.isArray(agentList) ? agentList : [];
    const out = [];
    for (const agent of list) {
      const asid = sidOf(agent);
      if (!asid || (sid && asid !== sid)) continue;
      try {
        for (const item of uq.continued(agent) || []) {
          const key = 'hqc-' + String(item.callId);
          if (questions.has(key)) continue;
          const entry = { cardId: key, sessionId: asid, agent, questions: (item.questions || []).map(copyQuestion), intents: [], callId: item.callId, mode: 'continued', startedAt: Date.now() };
          out.push({ source: 'host-question', cardId: entry.cardId, rev: 1, kind: 'host-question', title: 'Host question (continued)', sessionId: asid, snapshot: hostQuestionSnapshot(entry), reviewText: hostQuestionReviewText(entry), digest: cardDigest(hostQuestionSnapshot(entry)), agent, mode: 'continued', callId: item.callId });
        }
      } catch { /* projection unreadable for this agent */ }
    }
    return out;
  }

  function listGroupItems(sid, groupApi) {
    try {
      if (!groupApi || typeof groupApi !== 'object') return [];
      const enabled = typeof groupApi.enabled === 'function' ? groupApi.enabled() !== false : true;
      if (!enabled) return [];
      const state = groupApi.manager?.snapshotOf?.(sid);
      const cards = Array.isArray(state?.cards) ? state.cards : [];
      return cards.filter(c => (c?.kind === 'cli_approval' || c?.kind === 'task_delegation') && c?.status === 'pending_auth').map(c => ({
        source: 'group', cardId: c.id, rev: 1, kind: c.kind, title: c.title || c.id, sessionId: sid,
        snapshot: groupCardSnapshot(c), reviewText: groupCardReviewText(c), digest: cardDigest(groupCardSnapshot(c)), groupCard: c,
      }));
    } catch { return []; }
  }

  function findHostApproval(cardId) { return approvals.get(cardId); }
  function findHostQuestion(cardId) { return questions.get(cardId); }
  function findContinued(cardId) {
    const n = String(cardId);
    if (!n.startsWith('hqc-')) return undefined;
    const callId = n.slice(4);
    const uq = (() => { try { return ctx?.get?.('userQuestions'); } catch { return undefined; } })();
    if (!uq) return undefined;
    const agents = (() => { try { const a = ctx?.get?.('agents'); return a?.list?.() ?? []; } catch { return []; } })();
    for (const agent of agents) {
      try { const hit = (uq.continued(agent) || []).find(x => String(x.callId) === callId); if (hit) return { agent, item: hit }; } catch { /* skip */ }
    }
    return undefined;
  }

  function settleApproval(cardId, action) {
    const entry = approvals.get(cardId);
    if (!entry || entry.state !== 'open') return null;
    let outcome;
    if (action === 'approve' || action === 'allow' || action === 'allowed-once') outcome = 'allowed-once';
    else if (action === 'reject' || action === 'rejected') outcome = 'rejected';
    else if (action === 'cancel' || action === 'cancelled') outcome = 'cancelled';
    else return null;
    if (!APPROVAL_OUTCOMES.has(outcome)) return null;
    entry.state = 'settled';
    approvals.delete(cardId);
    entry.gate.resolve(outcome);
    fireChange(entry.sessionId);
    return outcome;
  }

  function settleQuestion(cardId, answers) {
    const entry = questions.get(cardId);
    if (!entry || entry.state !== 'open') return false;
    entry.state = 'settled';
    questions.delete(cardId);
    entry.gate.resolve({ answers });
    fireChange(entry.sessionId);
    return true;
  }

  function dispose() {
    disposed = true;
    for (const off of disposers.splice(0)) { try { off?.(); } catch { /* ignore */ } }
    for (const [, e] of approvals) { try { e.gate?.resolve('cancelled'); } catch { /* ignore */ } }
    approvals.clear();
    questions.clear();
  }

  return { listHostApprovals, listHostQuestions, listContinuedQuestions, listGroupItems, findHostApproval, findHostQuestion, findContinued, settleApproval, settleQuestion, dispose };
}