// Non-ledger pending surfaces: host approval/request, host user-questions/request (incl. intent approval,
// plan-review, continued), Deep Group pending_auth cards, and feature-disabled ledger waiting cards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHeadlessService } from '../lib/headless/service.mjs';
import { classifyCard } from '../lib/headless/matrix.mjs';

const SID = 'session-ext-test-1';
const quiet = { info() {}, warn() {}, debug() {} };
const tempHome = () => mkdtempSync(join(tmpdir(), 'ptc-ext-'));

function fakeAgent() { return { id: SID, status: 'running', session: { id: SID, header: { cwd: '/workspace/demo', agentPreset: 'deep-ptc' } } }; }

function makeHarness(home, { agent = fakeAgent(), state = { v: 2, seq: 1, turn: 1, versions: [] }, enabled = () => true, group, userQuestions } = {}) {
  const handlers = new Map();
  const agents = { get: id => id === SID ? agent : undefined, list: () => [agent] };
  const services = { agents, ...(userQuestions ? { userQuestions } : {}) };
  const ctx = {
    on(name, fn, options) { fn.__options = options; const list = handlers.get(name) ?? []; list.push(fn); handlers.set(name, list); return () => {}; },
    get(name) { return services[name]; },
    logger: quiet,
  };
  const store = { enabled, read: () => state, append: async () => {} };
  const service = createHeadlessService(ctx, { env: { DSH_HOME: home }, dshHome: home, store, agents, commands: { execute: async () => ({ commandId: 'c', result: { kind: 'success', text: 'ok' } }) }, group, logger: quiet });
  return { service, handlers, agent };
}

function grab(handlers, name) {
  const list = handlers.get(name);
  assert.ok(list && list.length === 1, 'one ' + name + ' listener');
  return list[0];
}

test('host approval/request waterfall: pending-card full text, decide approve -> allowed-once, browser answer still works', async () => {
  const home = tempHome();
  try {
    const { service, handlers, agent } = makeHarness(home);
    const handler = grab(handlers, 'approval/request');
    const p = handler({ agent, toolName: 'run_code', callId: 'call-1', reason: 'escalate to danger-full-access', displayReason: '工具 run_code 请求越权执行' }, () => new Promise(() => {}));
    const events = service.watchLog.all();
    assert.equal(events.length, 1);
    const ev = events[0];
    assert.equal(ev.type, 'pending-card'); assert.equal(ev.source, 'host-approval'); assert.equal(ev.kind, 'host-approval');
    assert.match(ev.reviewText, /run_code/u); assert.match(ev.reviewText, /escalate to danger-full-access/u); assert.match(ev.reviewText, /Guard matrix: 默认拒绝/u);
    assert.equal(ev.matrix.disposition, 'default-deny');
    const dec = await service.decide({ sessionId: SID, cardId: ev.cardId, rev: 1, decision: 'approve', actor: 'muse-test', source: 'host-approval' });
    assert.equal(dec.ok, true); assert.equal(dec.source, 'host-approval');
    assert.equal(await p, 'allowed-once');
    assert.equal(service.watchLog.all().at(-1).type, 'card-cleared');
    const audit = await service.auditEntries({ limit: 20 });
    assert.ok(audit.some(e => e.cardId === ev.cardId && e.outcome === 'success' && e.source === 'host-approval'));
    // Browser path (next) wins the race when Muse does not answer.
    const p2 = handler({ agent, toolName: 'bash', callId: 'call-2', reason: 'x' }, () => Promise.resolve('rejected'));
    assert.equal(await p2, 'rejected');
    assert.equal(service.watchLog.all().filter(e => e.type === 'pending-card').length, 2);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('host user-questions/request: pending-card full text, answer maps option labels, intent approval reject maps label, skip works', async () => {
  const home = tempHome();
  try {
    const { service, handlers, agent } = makeHarness(home);
    const handler = grab(handlers, 'user-questions/request');
    const questions = [{ id: 'q1', question: '选哪个方案？', header: '方案', detail: '说明', options: [{ label: 'Alpha', description: '先做 A' }, { label: 'Beta' }], multiSelect: false }];
    const p = handler({ agent, questions }, () => new Promise(() => {}));
    const ev = service.watchLog.all()[0];
    assert.equal(ev.source, 'host-question'); assert.match(ev.reviewText, /选哪个方案？/u); assert.match(ev.reviewText, /Alpha/u);
    const dec = await service.decide({ sessionId: SID, cardId: ev.cardId, rev: 1, decision: 'answer', answers: { q1: 'Alpha' }, actor: 'muse-test', source: 'host-question' });
    assert.equal(dec.ok, true);
    assert.deepEqual(await p, { answers: [{ id: 'q1', selected: ['Alpha'] }] });

    const intentQ = [{ id: 'q1', question: '是否允许？', detail: '审批详情', intent: { kind: 'approval', approve: '允许', reject: '拒绝' }, options: [{ label: '允许' }, { label: '拒绝' }] }];
    const p2 = handler({ agent, questions: intentQ }, () => new Promise(() => {}));
    const ev2 = service.watchLog.all().filter(e => e.type === 'pending-card').at(-1);
    assert.equal(classifyCard(ev2.card).ruleId, 'host-question-approval');
    const dec2 = await service.decide({ sessionId: SID, cardId: ev2.cardId, rev: 1, decision: 'reject', actor: 'muse-test', source: 'host-question' });
    assert.equal(dec2.ok, true);
    assert.deepEqual(await p2, { answers: [{ id: 'q1', selected: ['拒绝'] }] });

    const p3 = handler({ agent, questions: [{ id: 'q1', question: 'free text?' }] }, () => new Promise(() => {}));
    const ev3 = service.watchLog.all().filter(e => e.type === 'pending-card').at(-1);
    await service.decide({ sessionId: SID, cardId: ev3.cardId, rev: 1, decision: 'skip', actor: 'muse-test', source: 'host-question' });
    assert.deepEqual(await p3, { answers: [{ id: 'q1', selected: [] }] });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('host user-questions continued: read from userQuestions.continued and answered through userQuestions.answer', async () => {
  const home = tempHome();
  try {
    const answered = []; let pending = true;
    const userQuestions = { continued: () => pending ? [{ callId: 'call-9', questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '是' }, { label: '否' }] }] }] : [], answer: (a, callId, answer) => { answered.push({ a, callId, answer }); pending = false; return true; } };
    const { service } = makeHarness(home, { userQuestions });
    assert.equal(service.scanWatch(SID), 1);
    const ev = service.watchLog.all()[0];
    assert.equal(ev.source, 'host-question'); assert.equal(ev.mode, 'continued'); assert.equal(ev.cardId, 'hqc-call-9');
    const dec = await service.decide({ sessionId: SID, cardId: 'hqc-call-9', rev: 1, decision: 'answer', answers: [{ id: 'q1', selected: ['是'] }], actor: 'muse-test', source: 'host-question' });
    assert.equal(dec.ok, true);
    assert.equal(answered.length, 1); assert.equal(answered[0].callId, 'call-9');
    assert.deepEqual(answered[0].answer, { answers: [{ id: 'q1', selected: ['是'] }] });
    assert.equal(service.watchLog.all().at(-1).type, 'card-cleared');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('Deep Group pending_auth cards: cli_approval is watched with full repro and decided once/reject via source=group', async () => {
  const home = tempHome();
  try {
    const cards = [{ id: 'ga-1', kind: 'cli_approval', status: 'pending_auth', title: 'Codex · 请求在沙箱外运行命令', from: 'codex', to: 'user', severity: 'command', summary: 'need run', repro: '$ rm -rf /tmp/x\ncwd: /tmp', items: [], epoch: 2 }];
    const calls = [];
    const group = { enabled: () => true, manager: { snapshotOf: () => ({ cards }), decideDelegation: async (s, cardId, decision) => { calls.push({ s, cardId, decision }); const c = cards.find(x => x.id === cardId); if (c) c.status = decision === 'reject' ? 'rejected' : 'approved'; return {}; } } };
    const { service } = makeHarness(home, { group });
    assert.equal(service.scanWatch(SID), 1);
    const ev = service.watchLog.all()[0];
    assert.equal(ev.source, 'group'); assert.equal(ev.kind, 'cli_approval');
    assert.match(ev.reviewText, /rm -rf \/tmp\/x/u); assert.match(ev.reviewText, /Guard matrix: 默认拒绝/u);
    assert.equal(service.listPending()[0].source, 'group');
    const dec = await service.decide({ sessionId: SID, cardId: 'ga-1', rev: 1, decision: 'once', actor: 'muse-test', source: 'group' });
    assert.equal(dec.ok, true);
    assert.equal(calls.length, 1); assert.equal(calls[0].cardId, 'ga-1'); assert.equal(calls[0].decision, 'once');
    assert.equal(service.watchLog.all().at(-1).type, 'card-cleared');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('feature-disabled ledger waiting card is still announced (no silent hang) with featureEnabled=false', async () => {
  const home = tempHome();
  try {
    const version = { id: 'question-7', rev: 1, turn: 1, anchor: 1, posted: 1, kind: 'question', phase: 'open', title: '问题卡', questions: [{ id: 'q1', prompt: 'pick', type: 'text' }] };
    const state = { v: 2, seq: 1, turn: 1, versions: [version] };
    const { service } = makeHarness(home, { state, enabled: kind => kind !== 'question' });
    assert.equal(service.scanWatch(SID), 1);
    const ev = service.watchLog.all()[0];
    assert.equal(ev.type, 'pending-card'); assert.equal(ev.kind, 'question');
    assert.match(ev.reviewText, /featureEnabled=false/u);
    assert.equal(service.listPending()[0].featureEnabled, false);
    await assert.rejects(() => service.decide({ sessionId: SID, cardId: 'question-7', rev: 1, decision: 'answer', answers: { q1: 'x' }, actor: 'muse-test' }), error => error.status === 409);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('waterfall listeners prepend the remote answerer, and unavailable/no-provider delegate does not settle before Muse', async () => {
  const home = tempHome();
  try {
    const { service, handlers, agent } = makeHarness(home);
    const approval = grab(handlers, 'approval/request');
    assert.equal(approval.__options.global, true);
    assert.equal(approval.__options.prepend, true);
    const questions = grab(handlers, 'user-questions/request');
    assert.equal(questions.__options.global, true);
    assert.equal(questions.__options.prepend, true);

    // No browser answerer: next() resolves unavailable. Muse must still be able to answer.
    let settled = false;
    const p = approval({ agent, toolName: 'run_code', callId: 'call-u', reason: 'r' }, () => Promise.resolve('unavailable')).then(v => { settled = true; return v; });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(settled, false, 'unavailable is not an answer');
    const ev = service.watchLog.all().find(e => e.type === 'pending-card' && e.kind === 'host-approval');
    assert.ok(ev);
    await service.decide({ sessionId: SID, cardId: ev.cardId, rev: 1, decision: 'reject', actor: 'muse-test', source: 'host-approval' });
    assert.equal(await p, 'rejected');

    // No user-questions answerer: next() rejects NO_PROVIDER. Muse can still answer.
    let settledQ = false;
    const pq = questions({ agent, questions: [{ id: 'q1', question: 'Q?', options: [{ label: 'A' }] }] }, () => Promise.reject(Object.assign(new Error('no provider'), { code: 'NO_PROVIDER' }))).then(v => { settledQ = true; return v; });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(settledQ, false, 'NO_PROVIDER is not an answer');
    const evq = service.watchLog.all().filter(e => e.type === 'pending-card' && e.kind === 'host-question').at(-1);
    await service.decide({ sessionId: SID, cardId: evq.cardId, rev: 1, decision: 'answer', answers: { q1: 'A' }, actor: 'muse-test', source: 'host-question' });
    assert.deepEqual(await pq, { answers: [{ id: 'q1', selected: ['A'] }] });
  } finally { rmSync(home, { recursive: true, force: true }); }
});
