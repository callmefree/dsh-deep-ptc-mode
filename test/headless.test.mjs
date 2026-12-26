import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { LEDGER_EVENT, archivedReason, waiting } from '../lib/interaction/ledger-state.mjs';
import { TASK_ADJUST, TASK_ASK, TASK_CONFIRM } from '../lib/tasks/task-bodies.mjs';
import { QUESTION_KIND } from '../lib/cards/card-questions.mjs';
import { CARD_KIND } from '../lib/interaction/bodies.mjs';
import { SLEEP_CONFIRM } from '../lib/sleep/sleep-body.mjs';
import { cardDigest, cardReviewText, cardSnapshot } from '../lib/headless/render.mjs';
import { loadHeadlessPolicy, matchAutoDecision } from '../lib/headless/policy.mjs';
import { createAuditLog } from '../lib/headless/audit.mjs';
import { createHeadlessService, ensureHeadlessToken, extractRequestToken, tokenMatches, HeadlessError } from '../lib/headless/service.mjs';
import { installHeadlessRoutes } from '../lib/headless/routes.mjs';
import { runCli } from '../lib/headless/cli.mjs';

const SID = 'session-test-0001';
const OTHER = 'session-test-0002';

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'ptc-headless-'));
}

function taskConfirmCard(overrides = {}) {
  return {
    id: 'taskconfirm-1',
    rev: 1,
    turn: 1,
    anchor: 1,
    posted: 1,
    kind: TASK_CONFIRM,
    phase: 'open',
    title: 'main.js 瘦身',
    mode: 'new',
    draft: 2,
    note: '基线 2,348,239 B',
    items: [
      { id: 'G1', section: 'goal', text: '回收至少 60KB 余量，不改玩法行为', quote: '瘦身回收至少 60KB 余量，不改玩法行为。', from: 'm11' },
      { id: 'C1', section: 'constraint', text: '热点冻结文件不改', quote: '热点冻结文件不改；', from: 'm11' },
      { id: 'C2', section: 'constraint', text: '热更发布带 changelog' },
      { id: 'A1', section: 'acceptance', text: '构建门禁全过、单测全过、真机冷启进庄园截图', inferred: true },
      { id: 'K1', section: 'context', text: '线上热更 da-20261226-1' },
    ],
    ...overrides,
  };
}

function stateOf(...versions) {
  return { v: 2, seq: Math.max(0, ...versions.map(v => v.rev ?? 0)), turn: 1, versions };
}

function storeOf(state, { enabled = () => true, onAppend } = {}) {
  return {
    enabled,
    read: () => state,
    append: async (sid, record) => { if (onAppend) onAppend(sid, record); },
  };
}

function fakeAgent(sid = SID, status = 'running') {
  return { id: sid, status, session: { id: sid, header: { cwd: '/workspace/demo', agentPreset: 'deep-ptc' } } };
}

function makeEnv(home, extra = {}) {
  return { DSH_HOME: home, ...extra };
}

test('task confirm card renders full G/C/A with quotes and note', () => {
  const card = taskConfirmCard();
  const text = cardReviewText(card, { sessionId: SID, actionable: true });
  for (const piece of ['G1', 'C1', 'C2', 'A1', 'K1', '回收至少 60KB 余量', '热点冻结文件不改', '热更发布带 changelog', '构建门禁全过', '线上热更 da-20261226-1', 'quote:', '基线 2,348,239 B', 'status: WAITING FOR REVIEW']) {
    assert.ok(text.includes(piece), 'missing ' + piece);
  }
  assert.ok(text.includes('## Goals (G)'));
  assert.ok(text.includes('## Constraints (C)'));
  assert.ok(text.includes('## Acceptance (A)'));
  const snapshot = cardSnapshot(card);
  assert.equal(snapshot.items.length, 5);
  assert.match(cardDigest(snapshot), /^[0-9a-f]{64}$/);
  const changed = cardDigest(cardSnapshot({ ...card, items: card.items.map(item => item.id === 'G1' ? { ...item, text: 'changed' } : item) }));
  assert.notEqual(changed, cardDigest(snapshot));
});

test('question, adjust, interactive, task-ask and sleep cards render their review content', () => {
  const question = { id: 'question-1', rev: 1, kind: QUESTION_KIND, phase: 'open', title: '选择方案', questions: [{ id: 'q1', prompt: '用哪个方案？', type: 'single', options: [{ value: 'a', label: '方案 A', hint: '快' }, { value: 'b', label: '方案 B' }], recommended: 'a' }] };
  const qtext = cardReviewText(question, { sessionId: SID, actionable: true });
  assert.ok(qtext.includes('q1 (single): 用哪个方案？'));
  assert.ok(qtext.includes('a «方案 A» [recommended]'));
  assert.ok(qtext.includes('b «方案 B»'));

  const ask = { id: 'taskask-1', rev: 1, kind: TASK_ASK, phase: 'open', title: '问任务', questions: [{ id: 'q1', prompt: '目标是什么？', type: 'text', group: 'goal' }] };
  assert.ok(cardReviewText(ask, { sessionId: SID }).includes('q1 (group: goal, text): 目标是什么？'));

  const adjust = { id: 'taskadjust-1', rev: 1, kind: TASK_ADJUST, phase: 'open', title: '调整', base: 1, reason: '范围变化', rows: [{ key: 'r1', op: 'edit', id: 'G1', before: '旧目标', after: '新目标', because: '用户要求' }] };
  const atext = cardReviewText(adjust, { sessionId: SID });
  assert.ok(atext.includes('r1 edit G1: «旧目标» → «新目标» (because: 用户要求)'));

  const interactive = { id: 'card-1', rev: 1, kind: CARD_KIND, phase: 'open', title: '选择部署', blocks: [{ type: 'text', text: '请选择部署方式' }, { type: 'choice', name: 'plan', label: '方案', options: [{ value: 'vps', label: 'VPS 自建' }, { value: 'saas', label: '托管' }] }], actions: [{ id: 'deploy', label: '部署', style: 'primary', reply: '部署 {plan}', effect: undefined }] };
  const ctext = cardReviewText(interactive, { sessionId: SID });
  assert.ok(ctext.includes('请选择部署方式'));
  assert.ok(ctext.includes('vps «VPS 自建»'));
  assert.ok(ctext.includes('[deploy] 部署'));

  const sleep = { id: 'sleep-confirm-1', rev: 1, kind: SLEEP_CONFIRM, phase: 'open', title: '深度睡眠', sleepObjective: '完成瘦身', sleepRounds: 32, quota: 2, summary: [{ label: '任务', value: 'main.js 瘦身' }] };
  const stext = cardReviewText(sleep, { sessionId: SID });
  assert.ok(stext.includes('Objective: 完成瘦身'));
  assert.ok(stext.includes('- 任务: main.js 瘦身'));
  assert.ok(stext.includes('Decisions: start [--quota N] | revise --note ...'));
});

test('policy is off by default, requires an explicit whitelist, and blocks unsafe cards', () => {
  const home = tempHome();
  try {
    const base = loadHeadlessPolicy({ env: {}, dshHome: home });
    assert.equal(base.enabled, false);
    assert.equal(base.active, false);
    assert.equal(base.reason, 'disabled');
    assert.equal(matchAutoDecision(base, SID, cardSnapshot(taskConfirmCard())), null);

    const enabledOnly = loadHeadlessPolicy({ env: { DEEP_PTC_AUTO_CONFIRM: '1' }, dshHome: home });
    assert.equal(enabledOnly.enabled, true);
    assert.equal(enabledOnly.active, false);
    assert.equal(enabledOnly.reason, 'no-whitelist');

    const whitelisted = loadHeadlessPolicy({ env: { DEEP_PTC_AUTO_CONFIRM: '1', DEEP_PTC_AUTO_CONFIRM_WHITELIST: SID }, dshHome: home });
    assert.equal(whitelisted.active, true);
    assert.equal(matchAutoDecision(whitelisted, OTHER, cardSnapshot(taskConfirmCard())), null);
    assert.deepEqual(matchAutoDecision(whitelisted, SID, cardSnapshot(taskConfirmCard())), { action: 'confirm', actor: 'policy:auto-confirm', ruleId: 'autoConfirm:' + SID });
    assert.equal(matchAutoDecision(whitelisted, SID, cardSnapshot(taskConfirmCard({ requiresHostShutdown: true }))).action, 'skip');
    assert.equal(matchAutoDecision(whitelisted, SID, cardSnapshot(taskConfirmCard({ items: taskConfirmCard().items.filter(i => i.section !== 'acceptance') }))).reason, 'missing-goal-or-acceptance');
    assert.equal(matchAutoDecision(whitelisted, SID, cardSnapshot(taskConfirmCard({ items: Array.from({ length: 101 }, (_, i) => ({ id: 'G' + (i + 1), section: 'goal', text: 'g' })) }))).reason, 'too-many-items');

    const offOverride = loadHeadlessPolicy({
      env: { DEEP_PTC_AUTO_CONFIRM: '0', DEEP_PTC_AUTO_CONFIRM_WHITELIST: SID },
      dshHome: home,
    });
    assert.equal(offOverride.enabled, false);
    assert.equal(offOverride.active, false);

    writeFileSync(join(home, 'deep-ptc-headless-policy.json'), JSON.stringify({
      autoConfirm: { enabled: true, whitelist: [{ sessionId: SID, actor: 'policy:file', maxItems: 5 }] },
      autoAnswer: [{ sessionId: SID, cardId: 'question-1', answers: { q1: 'a' }, actor: 'policy:answer' }],
    }));
    const filePolicy = loadHeadlessPolicy({ env: {}, dshHome: home });
    assert.equal(filePolicy.enabled, true);
    assert.equal(filePolicy.active, true);
    assert.equal(matchAutoDecision(filePolicy, SID, cardSnapshot(taskConfirmCard())).actor, 'policy:file');
    assert.equal(matchAutoDecision(filePolicy, SID, cardSnapshot(taskConfirmCard({ items: [...taskConfirmCard().items, { id: 'A2', section: 'acceptance', text: 'extra' }] }))).reason, 'too-many-items');
    const q = cardSnapshot({ id: 'question-1', rev: 1, kind: QUESTION_KIND, phase: 'open', title: 'Q', questions: [{ id: 'q1', prompt: 'p', type: 'single', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }] });
    assert.deepEqual(matchAutoDecision(filePolicy, SID, q), { action: 'answer', answers: { q1: 'a' }, actor: 'policy:answer', ruleId: 'autoAnswer:' + SID + ':question-1' });
    assert.equal(matchAutoDecision(filePolicy, SID, { ...q, id: 'question-2' }), null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('headless token file is created 0600, matches headers, and never leaks', () => {
  const home = tempHome();
  try {
    const env = makeEnv(home);
    const first = ensureHeadlessToken({ env, dshHome: home });
    assert.equal(first.source, 'file');
    assert.equal(first.token.length, 64);
    assert.equal(statSync(first.file).mode & 0o777, 0o600);
    const second = ensureHeadlessToken({ env, dshHome: home });
    assert.equal(second.token, first.token);
    assert.equal(tokenMatches(first.token, first.token), true);
    assert.equal(tokenMatches(first.token, 'wrong'), false);
    assert.equal(extractRequestToken({ headers: { authorization: 'Bearer abc123' } }), 'abc123');
    assert.equal(extractRequestToken({ headers: { 'x-deep-ptc-token': 'xyz' } }), 'xyz');
    assert.equal(extractRequestToken({ headers: {} }), '');
    const envToken = ensureHeadlessToken({ env: makeEnv(home, { DEEP_PTC_HEADLESS_TOKEN: 'from-env' }), dshHome: home });
    assert.equal(envToken.source, 'env');
    assert.equal(envToken.token, 'from-env');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('service shows full card and confirm goes through deep-ptc-card-act with audit', async () => {
  const home = tempHome();
  try {
    const card = taskConfirmCard();
    const state = stateOf(card);
    const store = storeOf(state);
    const agent = fakeAgent();
    const calls = [];
    const commands = { execute: async (target, line, attachments, signal) => {
      calls.push({ target, line, attachments });
      card.phase = 'answered';
      return { commandId: 'cmd-1', result: { kind: 'success', text: 'Answer sent to the model.' } };
    } };
    const service = createHeadlessService({}, { env: makeEnv(home), dshHome: home, store, agents: { get: id => id === SID ? agent : undefined, list: () => [agent] }, commands, logger: { info() {}, warn() {} } });

    const pending = service.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].cardId, 'taskconfirm-1');
    assert.equal(pending[0].itemCount, 5);

    const shown = await service.show({ sessionId: SID });
    assert.equal(shown.cards.length, 1);
    assert.ok(shown.cards[0].reviewText.includes('回收至少 60KB 余量'));
    assert.equal(shown.cards[0].actionable, true);
    assert.match(shown.cards[0].digest, /^[0-9a-f]{64}$/);

    const result = await service.decide({ sessionId: SID, cardId: 'taskconfirm-1', rev: 1, decision: 'confirm', actor: 'big-fat-fish', comment: 'G/C/A reviewed' });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].line.startsWith('/deep-ptc-card-act '));
    const payload = JSON.parse(calls[0].line.slice('/deep-ptc-card-act '.length));
    assert.deepEqual(payload, { action: 'answer', id: 'taskconfirm-1', rev: 1, via: 'headless', answers: { decision: 'confirm' } });
    assert.equal(result.actor, 'big-fat-fish');
    assert.equal(result.card.phase, 'answered');

    const entries = await service.auditEntries({ sessionId: SID });
    assert.equal(entries.length, 1);
    const entry = entries[0];
    assert.equal(entry.actor, 'big-fat-fish');
    assert.equal(entry.actorSource, 'request');
    assert.equal(entry.sessionId, SID);
    assert.equal(entry.cardId, 'taskconfirm-1');
    assert.equal(entry.rev, 1);
    assert.equal(entry.cardKind, TASK_CONFIRM);
    assert.equal(entry.outcome, 'success');
    assert.equal(entry.requested.comment, 'G/C/A reviewed');
    assert.equal(entry.snapshot.items.length, 5);
    assert.equal(entry.snapshot.items[0].text, '回收至少 60KB 余量，不改玩法行为');
    assert.equal(entry.cardDigest, shown.cards[0].digest);
    assert.equal(statSync(join(home, 'logs', 'deep-ptc-headless-audit.jsonl')).mode & 0o777, 0o600);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('service validates actor/rev/state and audits failed attempts', async () => {
  const home = tempHome();
  try {
    const card = taskConfirmCard();
    const state = stateOf(card);
    const store = storeOf(state);
    const agent = fakeAgent();
    let calls = 0;
    const commands = { execute: async () => { calls += 1; return { commandId: 'cmd', result: { kind: 'success', text: 'ok' } }; } };
    const service = createHeadlessService({}, { env: makeEnv(home), dshHome: home, store, agents: { get: () => agent, list: () => [agent] }, commands, logger: { info() {}, warn() {} } });

    await assert.rejects(() => service.decide({ sessionId: SID, cardId: 'taskconfirm-1', rev: 1, decision: 'confirm' }), error => error instanceof HeadlessError && error.status === 400 && error.code === 'missing-actor');
    await assert.rejects(() => service.decide({ sessionId: SID, cardId: 'taskconfirm-1', rev: 9, decision: 'confirm', actor: 'reviewer' }), error => error instanceof HeadlessError && error.status === 409 && error.extra.currentRev === 1);
    await assert.rejects(() => service.decide({ sessionId: SID, cardId: 'taskconfirm-1', rev: 1, decision: 'revise', actor: 'reviewer' }), error => error instanceof HeadlessError && error.status === 400 && error.code === 'missing-note');
    await assert.rejects(() => service.decide({ sessionId: SID, cardId: 'taskconfirm-1', rev: 1, decision: 'apply', actor: 'reviewer' }), error => error instanceof HeadlessError && error.status === 400 && error.code === 'wrong-card-kind');
    assert.equal(calls, 0);
    const entries = await service.auditEntries({ sessionId: SID });
    assert.equal(entries.length, 3);
    assert.ok(entries.every(entry => entry.outcome === 'error'));
    assert.equal(entries[0].actor, 'reviewer');
    assert.equal(entries[0].code ?? entries[0].errorCode, 'stale-revision');

    card.phase = 'answered';
    await assert.rejects(() => service.decide({ sessionId: SID, cardId: 'taskconfirm-1', rev: 1, decision: 'confirm', actor: 'reviewer' }), error => error instanceof HeadlessError && error.status === 409 && error.code === 'card-not-actionable');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('service maps revise, question answer, adjust, act, dismiss and sleep start payloads', async () => {
  const home = tempHome();
  try {
    const calls = [];
    const commands = { execute: async (agent, line) => { calls.push(JSON.parse(line.slice('/deep-ptc-card-act '.length))); return { commandId: 'cmd', result: { kind: 'success', text: 'ok' } }; } };
    const run = async (version, input) => {
      const state = stateOf(version);
      const store = storeOf(state);
      const agent = fakeAgent();
      const service = createHeadlessService({}, { env: makeEnv(home), dshHome: home, store, agents: { get: () => agent, list: () => [agent] }, commands, logger: { info() {}, warn() {} } });
      return service.decide({ sessionId: SID, cardId: version.id, rev: 1, actor: 'reviewer', ...input });
    };
    await run(taskConfirmCard(), { decision: 'revise', note: 'tighten C2', notes: { C2: '写明 changelog 路径' } });
    assert.deepEqual(calls.at(-1).answers, { decision: 'revise', note: 'tighten C2', notes: { C2: '写明 changelog 路径' } });

    const question = { id: 'question-1', rev: 1, turn: 1, anchor: 1, posted: 1, kind: QUESTION_KIND, phase: 'open', title: 'Q', questions: [{ id: 'q1', prompt: 'p', type: 'single', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }] };
    await run(question, { decision: 'answer', answers: { q1: 'a' } });
    assert.deepEqual(calls.at(-1), { action: 'answer', id: 'question-1', rev: 1, via: 'headless', answers: { q1: 'a' } });

    const adjust = { id: 'taskadjust-1', rev: 1, turn: 1, anchor: 1, posted: 1, kind: TASK_ADJUST, phase: 'open', title: 'A', base: 1, rows: [{ key: 'r1', op: 'edit', id: 'G1', before: 'x', after: 'y' }, { key: 'r2', op: 'drop' }] };
    await run(adjust, { decision: 'apply', skip: ['r2'], note: 'keep G1' });
    assert.deepEqual(calls.at(-1).answers, { decision: 'apply', skip: ['r2'], note: 'keep G1' });

    const interactive = { id: 'card-1', rev: 1, turn: 1, anchor: 1, posted: 1, kind: CARD_KIND, phase: 'open', title: 'C', actions: [{ id: 'go', label: 'Go', reply: 'go' }] };
    await run(interactive, { decision: 'act', key: 'go', values: { plan: 'vps' } });
    assert.deepEqual(calls.at(-1), { action: 'act', id: 'card-1', rev: 1, via: 'headless', key: 'go', values: { plan: 'vps' } });

    const taskAsk = { id: 'taskask-1', rev: 1, turn: 1, anchor: 1, posted: 1, kind: TASK_ASK, phase: 'open', title: 'Ask', questions: [{ id: 'q1', prompt: 'p', type: 'text', group: 'goal' }] };
    await run(taskAsk, { decision: 'answer', answers: { q1: 'do it' } });
    assert.deepEqual(calls.at(-1).answers, { q1: 'do it' });

    const sleep = { id: 'sleep-confirm-1', rev: 1, turn: 1, anchor: 1, posted: 1, kind: SLEEP_CONFIRM, phase: 'open', title: 'Sleep', task: 1, rows: [{ label: 'x', value: 'y' }], rounds: 32, quota: 2 };
    await run(sleep, { decision: 'start', quota: 3 });
    assert.deepEqual(calls.at(-1).answers, { decision: 'start', quota: 3 });

    const card = taskConfirmCard();
    await run(card, { decision: 'dismiss', said: 'not now' });
    assert.deepEqual(calls.at(-1), { action: 'dismiss', id: 'taskconfirm-1', rev: 1, via: 'headless', said: 'not now' });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('auto-confirm is off by default and only whitelisted cards run with via policy', async () => {
  const home = tempHome();
  try {
    const card = taskConfirmCard();
    const state = stateOf(card);
    const store = storeOf(state);
    const agent = fakeAgent();
    const calls = [];
    const commands = { execute: async (target, line) => { calls.push(line); return { commandId: 'cmd-policy', result: { kind: 'success', text: 'Answer sent to the model.' } }; } };
    const agents = { get: id => id === SID ? agent : undefined, list: () => [agent] };

    const offService = createHeadlessService({}, { env: makeEnv(home), dshHome: home, store, agents, commands, logger: { info() {}, warn() {} } });
    await offService.evaluateAuto(SID);
    assert.equal(calls.length, 0);

    const onService = createHeadlessService({}, { env: makeEnv(home, { DEEP_PTC_AUTO_CONFIRM: '1', DEEP_PTC_AUTO_CONFIRM_WHITELIST: OTHER }), dshHome: home, store, agents, commands, logger: { info() {}, warn() {} } });
    await onService.evaluateAuto(SID);
    assert.equal(calls.length, 0);

    const allowed = createHeadlessService({}, { env: makeEnv(home, { DEEP_PTC_AUTO_CONFIRM: '1', DEEP_PTC_AUTO_CONFIRM_WHITELIST: SID }), dshHome: home, store, agents, commands, logger: { info() {}, warn() {} } });
    await allowed.evaluateAuto(SID);
    assert.equal(calls.length, 1);
    const payload = JSON.parse(calls[0].slice('/deep-ptc-card-act '.length));
    assert.equal(payload.via, 'policy');
    assert.deepEqual(payload.answers, { decision: 'confirm' });
    const entries = await allowed.auditEntries({ sessionId: SID });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].actor, 'policy:auto-confirm');
    assert.equal(entries[0].actorSource, 'policy');
    assert.equal(entries[0].policyRule, 'autoConfirm:' + SID);
    assert.equal(entries[0].via, 'policy');
    assert.equal(entries[0].outcome, 'success');

    // A whitelisted card that requires host shutdown is skipped, never auto-confirmed.
    const blocked = taskConfirmCard({ id: 'taskconfirm-2', requiresHostShutdown: true });
    const blockedState = stateOf(blocked);
    const blockedService = createHeadlessService({}, { env: makeEnv(home, { DEEP_PTC_AUTO_CONFIRM: '1', DEEP_PTC_AUTO_CONFIRM_WHITELIST: SID }), dshHome: home, store: storeOf(blockedState), agents, commands, logger: { info() {}, warn() {} } });
    await blockedService.evaluateAuto(SID);
    assert.equal(calls.length, 1);
    const skipEntries = await blockedService.auditEntries({ sessionId: SID, cardId: 'taskconfirm-2' });
    assert.equal(skipEntries.length, 1);
    assert.equal(skipEntries[0].outcome, 'skipped');
    assert.equal(skipEntries[0].reason, 'requires-host-shutdown');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('auto-confirm listener reacts to ledger events only when policy is enabled', async () => {
  const home = tempHome();
  try {
    const card = taskConfirmCard();
    const store = storeOf(stateOf(card));
    const agent = fakeAgent();
    let calls = 0;
    const commands = { execute: async () => { calls += 1; return { commandId: 'cmd', result: { kind: 'success', text: 'ok' } }; } };
    let listener;
    const ctx = { on: (name, fn) => { if (name === 'session/event') listener = fn; return () => {}; }, get: () => undefined };
    const service = createHeadlessService(ctx, { env: makeEnv(home, { DEEP_PTC_AUTO_CONFIRM: '1', DEEP_PTC_AUTO_CONFIRM_WHITELIST: SID }), dshHome: home, store, agents: { get: () => agent, list: () => [agent] }, commands, logger: { info() {}, warn() {} } });
    service.start();
    assert.equal(typeof listener, 'function');
    listener({ id: SID }, { type: LEDGER_EVENT });
    const deadline = Date.now() + 1500;
    while (calls === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(calls, 1);
    service.dispose();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

function mockResponse() {
  return {
    statusCode: 0, headers: {}, body: '', headersSent: false, resolve: null,
    writeHead(code, headers = {}) { this.statusCode = code; this.headers = headers; this.headersSent = true; },
    end(chunk = '') { if (chunk) this.body += String(chunk); this.headersSent = true; if (this.resolve) this.resolve(); },
  };
}

function mockRequest({ method = 'GET', url = '/', headers = {}, body } = {}) {
  const req = body === undefined
    ? new Readable({ read() { this.push(null); } })
    : Readable.from([Buffer.from(JSON.stringify(body))]);
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.socket = { remoteAddress: '127.0.0.1' };
  return req;
}

async function invoke(handler, req) {
  const res = mockResponse();
  const done = new Promise(resolve => { res.resolve = resolve; });
  await handler(req, res, undefined);
  await done;
  let data = null;
  try { data = JSON.parse(res.body); } catch { data = null; }
  return { status: res.statusCode, headers: res.headers, data, raw: res.body };
}

test('HTTP routes require the headless token and expose health/pending/card/decide/audit', async () => {
  const home = tempHome();
  try {
    const card = taskConfirmCard();
    const store = storeOf(stateOf(card), { onAppend: () => { card.phase = 'answered'; } });
    const agent = fakeAgent();
    const calls = [];
    const commands = { execute: async (target, line) => { calls.push(line); return { commandId: 'cmd-http', result: { kind: 'success', text: 'Answer sent to the model.' } }; } };
    const service = createHeadlessService({}, { env: makeEnv(home), dshHome: home, store, agents: { get: () => agent, list: () => [agent] }, commands, logger: { info() {}, warn() {} } });
    const routes = new Map();
    const server = { register: route => { routes.set(route.path, route); return () => routes.delete(route.path); } };
    const ctx = { get: name => name === 'webServer' ? server : undefined, logger: { info() {}, warn() {} } };
    const dispose = installHeadlessRoutes(ctx, service, { logger: { warn() {} } });
    assert.deepEqual([...routes.keys()].sort(), ['/deep-ptc/headless/audit', '/deep-ptc/headless/card', '/deep-ptc/headless/create', '/deep-ptc/headless/decide', '/deep-ptc/headless/group', '/deep-ptc/headless/health', '/deep-ptc/headless/message', '/deep-ptc/headless/pending', '/deep-ptc/headless/task', '/deep-ptc/headless/watch'].sort());
    assert.ok([...routes.values()].every(route => route.auth === 'anonymous'));
    const token = service.expectedToken();
    const auth = { authorization: 'Bearer ' + token };

    const health = routes.get('/deep-ptc/headless/health');
    assert.equal((await invoke(health.handler, mockRequest({ url: '/deep-ptc/headless/health' }))).status, 401);
    const okHealth = await invoke(health.handler, mockRequest({ url: '/deep-ptc/headless/health', headers: auth }));
    assert.equal(okHealth.status, 200);
    assert.equal(okHealth.data.autoConfirm.enabled, false);
    assert.equal(okHealth.data.autoConfirm.active, false);

    const pending = await invoke(routes.get('/deep-ptc/headless/pending').handler, mockRequest({ url: '/deep-ptc/headless/pending', headers: auth }));
    assert.equal(pending.status, 200);
    assert.equal(pending.data.cards.length, 1);
    assert.equal(pending.data.cards[0].cardId, 'taskconfirm-1');

    const cardRes = await invoke(routes.get('/deep-ptc/headless/card').handler, mockRequest({ url: '/deep-ptc/headless/card?sessionId=' + encodeURIComponent(SID) + '&cardId=taskconfirm-1', headers: auth }));
    assert.equal(cardRes.status, 200);
    assert.ok(cardRes.data.card.reviewText.includes('热点冻结文件不改'));

    const decide = routes.get('/deep-ptc/headless/decide');
    assert.equal((await invoke(decide.handler, mockRequest({ method: 'POST', url: '/deep-ptc/headless/decide', headers: auth, body: { sessionId: SID, cardId: 'taskconfirm-1', rev: 1, decision: 'confirm' } }))).status, 400);
    assert.equal(calls.length, 0);
    const decided = await invoke(decide.handler, mockRequest({ method: 'POST', url: '/deep-ptc/headless/decide', headers: auth, body: { sessionId: SID, cardId: 'taskconfirm-1', rev: 1, decision: 'confirm', actor: 'big-fat-fish' } }));
    assert.equal(decided.status, 200);
    assert.equal(decided.data.ok, true);
    assert.equal(calls.length, 1);

    const audit = await invoke(routes.get('/deep-ptc/headless/audit').handler, mockRequest({ url: '/deep-ptc/headless/audit?sessionId=' + encodeURIComponent(SID), headers: auth }));
    assert.equal(audit.status, 200);
    assert.equal(audit.data.entries.length, 1);
    assert.equal(audit.data.entries[0].actor, 'big-fat-fish');
    assert.equal(audit.data.entries[0].remote, '127.0.0.1');
    assert.equal((await invoke(health.handler, mockRequest({ method: 'POST', url: '/deep-ptc/headless/health', headers: auth }))).status, 405);
    dispose();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('CLI reads a card and confirms the sole waiting card with actor', async () => {
  const home = tempHome();
  try {
    const token = 'cli-test-token';
    const card = taskConfirmCard();
    const detail = {
      ok: true,
      sessionId: SID,
      cards: [{
        sessionId: SID, cardId: 'taskconfirm-1', rev: 1, kind: TASK_CONFIRM, title: card.title,
        actionable: true, reviewText: cardReviewText(card, { sessionId: SID, actionable: true }), digest: 'abc',
      }],
    };
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
      if (url.includes('/deep-ptc/headless/card')) return new Response(JSON.stringify(detail), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.includes('/deep-ptc/headless/decide')) return new Response(JSON.stringify({ ok: true, decision: 'confirm', actor: 'big-fat-fish', sessionId: SID, cardId: 'taskconfirm-1', rev: 1, result: { kind: 'success', text: 'Answer sent to the model.' }, card: { phase: 'answered', kind: TASK_CONFIRM }, task: { status: 'confirmed', current: 1 }, audit: { path: '/tmp/a.jsonl', entry: { id: 'audit-1' } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ ok: false, error: 'not found' }), { status: 404 });
    };
    const env = { DEEP_PTC_HEADLESS_URL: 'http://127.0.0.1:1', DEEP_PTC_HEADLESS_TOKEN: token };
    let out = '';
    let err = '';
    const codeShow = await runCli(['show', '--session', SID, '--card', 'taskconfirm-1'], { env, stdout: s => { out += s; }, stderr: s => { err += s; }, fetchImpl });
    assert.equal(codeShow, 0, err);
    assert.ok(out.includes('## Goals (G)'));
    assert.ok(out.includes('回收至少 60KB 余量'));
    assert.equal(requests[0].init.headers.Authorization, 'Bearer ' + token);

    out = ''; err = '';
    const codeConfirm = await runCli(['confirm', '--session', SID, '--actor', 'big-fat-fish', '--comment', 'reviewed'], { env, stdout: s => { out += s; }, stderr: s => { err += s; }, fetchImpl });
    assert.equal(codeConfirm, 0, err);
    assert.ok(out.includes('OK: Answer sent to the model.'));
    const decideReq = requests.at(-1);
    assert.ok(decideReq.url.endsWith('/deep-ptc/headless/decide'));
    assert.deepEqual(decideReq.body, { sessionId: SID, cardId: 'taskconfirm-1', rev: 1, decision: 'confirm', actor: 'big-fat-fish', comment: 'reviewed' });

    out = ''; err = '';
    const codeMissing = await runCli(['confirm', '--session', SID], { env, stdout: s => { out += s; }, stderr: s => { err += s; }, fetchImpl });
    assert.equal(codeMissing, 2);
    assert.ok(err.includes('--actor'));
  } finally { rmSync(home, { recursive: true, force: true }); }
});
