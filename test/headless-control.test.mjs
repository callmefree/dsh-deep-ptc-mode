import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createHeadlessService, HeadlessError } from '../lib/headless/service.mjs';
import { installHeadlessRoutes } from '../lib/headless/routes.mjs';
import { runCli } from '../lib/headless/cli.mjs';
import { TASK_EVENT, blankTask, foldTask, records, taskStatus } from '../lib/tasks/task-state.mjs';
import { blankLedger, foldLedger, records as ledgerRecords } from '../lib/interaction/ledger-state.mjs';
import { installGate } from '../lib/interaction/gate.mjs';
import { HEADLESS_SOURCE, isAdmittedInput } from '../lib/interaction/headless-input.mjs';
import { createControl } from '../lib/tasks/execution-control.mjs';

const SID = 'session-test-control';
const PARENT = 'session-test-parent';
const quiet = { info() {}, warn() {}, debug() {} };
const tempHome = () => mkdtempSync(join(tmpdir(), 'ptc-headless-ctl-'));
const envOf = home => ({ DSH_HOME: home });

const ITEMS = [
  { id: 'G1', section: 'goal', text: 'Ship the change' },
  { id: 'C1', section: 'constraint', text: 'Do not touch frozen files' },
  { id: 'A1', section: 'acceptance', text: 'Tests pass' },
  { id: 'A2', section: 'acceptance', text: 'Report written' },
];

function taskState({ hold = null, progress = true } = {}) {
  let state = blankTask();
  state = foldTask(state, { type: TASK_EVENT, seq: 1, data: records.confirm(ITEMS, 'new') });
  if (progress) state = foldTask(state, { type: TASK_EVENT, seq: 2, data: records.progress([{ id: 'A1', evidence: 'npm test: 0 fail' }]) });
  if (hold) state = foldTask(state, { type: TASK_EVENT, seq: 3, data: records.hold({ source: hold.source ?? 'panel', reason: hold.reason ?? 'paused by the user' }) });
  return state;
}

function fakeAgent(id = SID, header = {}) {
  return { id, status: 'idle', session: { id, header: { cwd: '/workspace/demo', agentPreset: 'deep-ptc', ...header } } };
}

function storeOf(ledger) {
  return { enabled: () => true, read: () => ledger, append: async () => {} };
}

function makeService(home, { agent = fakeAgent(), ledger = blankLedger(), tasks, commands, controller, group, agentsList } = {}) {
  const agents = {
    get: id => (id === agent.session?.id ? agent : undefined),
    list: () => agentsList ?? [agent],
  };
  return createHeadlessService({}, {
    env: envOf(home), dshHome: home, store: storeOf(ledger), agents, tasks, commands, sessionController: controller, group, logger: quiet,
  });
}

test('task status reads progress, evidence, verdicts and the headless hold', async () => {
  const home = tempHome();
  try {
    const state = taskState({ hold: { source: 'headless', reason: 'paused via headless' } });
    const service = makeService(home, { tasks: { read: () => state } });
    const data = await service.taskStatus({ sessionId: SID });
    assert.equal(data.task.status, 'confirmed');
    assert.equal(data.task.rev, 3);
    assert.equal(data.task.hold.source, 'headless');
    assert.equal(data.task.hold.reason, 'paused via headless');
    assert.equal(data.task.checks.find(row => row.id === 'A1').pass, true);
    assert.equal(data.task.checks.find(row => row.id === 'A1').evidence, 'npm test: 0 fail');
    assert.equal(data.task.checks.find(row => row.id === 'A2').pass, false);
    assert.deepEqual(data.task.progress, { done: 1, total: 3, open: ['G1', 'A2'], goals: { done: 0, total: 1 }, acceptance: { done: 1, total: 2 } });
    assert.equal(data.execution.state, 'paused');
    assert.equal(data.execution.holdSource, 'headless');
    assert.equal(data.task.items.find(row => row.id === 'C1').done, undefined);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('task control calls deep-ptc-taskcontrol with via headless, requires actor and audits', async () => {
  const home = tempHome();
  try {
    const state = taskState();
    const calls = [];
    const commands = { execute: async (agent, line) => {
      calls.push({ agent, line });
      const payload = JSON.parse(line.slice('/deep-ptc-task-control '.length));
      return { commandId: 'cmd-' + payload.op, result: { kind: 'success', text: payload.op === 'pause' ? '[dpt:task:held] Paused.' : payload.op === 'resume' ? '[dpt:task:resumed] Resumed.' : '[dpt:task:confirm-drop] Confirm cancel.' } };
    } };
    const service = makeService(home, { tasks: { read: () => state }, commands });
    await assert.rejects(() => service.taskControl({ sessionId: SID, op: 'pause' }), error => error instanceof HeadlessError && error.status === 400 && error.code === 'missing-actor');
    assert.equal(calls.length, 0);
    const paused = await service.taskControl({ sessionId: SID, op: 'pause', actor: 'big-fat-fish', reason: 'waiting for build' });
    assert.equal(paused.ok, true);
    assert.equal(paused.op, 'pause');
    assert.equal(paused.commandId, 'cmd-pause');
    assert.deepEqual(JSON.parse(calls[0].line.slice('/deep-ptc-task-control '.length)), { op: 'pause', sessionId: SID, via: 'headless', reason: 'waiting for build' });
    const resumed = await service.taskControl({ sessionId: SID, op: 'resume', actor: 'big-fat-fish' });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.rev, 2);
    assert.deepEqual(JSON.parse(calls[1].line.slice('/deep-ptc-task-control '.length)), { op: 'resume', sessionId: SID, via: 'headless', rev: 2 });
    const cancelled = await service.taskControl({ sessionId: SID, op: 'cancel', actor: 'big-fat-fish' });
    assert.equal(cancelled.commandOp, 'request-drop');
    assert.deepEqual(JSON.parse(calls[2].line.slice('/deep-ptc-task-control '.length)), { op: 'request-drop', sessionId: SID, via: 'headless', rev: 2 });
    const entries = await service.auditEntries({ sessionId: SID });
    assert.equal(entries.length, 3);
    assert.ok(entries.every(entry => entry.event === 'task-control' && entry.actor === 'big-fat-fish' && entry.outcome === 'success'));
    assert.deepEqual(entries.map(entry => entry.op), ['pause', 'resume', 'cancel']);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('task control maps stale errors to 409 with currentRev and audits the failure', async () => {
  const home = tempHome();
  try {
    const state = taskState();
    const commands = { execute: async () => ({ commandId: 'cmd-stale', result: { kind: 'error', text: '[dpt:task-control:stale] The task changed.' } }) };
    const service = makeService(home, { tasks: { read: () => state }, commands });
    await assert.rejects(
      () => service.taskControl({ sessionId: SID, op: 'resume', actor: 'big-fat-fish', rev: 1 }),
      error => error instanceof HeadlessError && error.status === 409 && error.code === 'task-control:stale' && error.extra.currentRev === 2,
    );
    const entries = await service.auditEntries({ sessionId: SID });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].outcome, 'error');
    assert.equal(entries[0].httpStatus, 409);
    assert.equal(entries[0].errorCode, 'task-control:stale');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('the real task control command accepts via headless and records a headless hold and release', async () => {
  let state = taskState();
  let seq = 10;
  const api = { read: () => state, append: async (_sid, record) => { state = foldTask(state, { type: TASK_EVENT, seq: seq++, data: record }); } };
  const control = createControl({ tasks: { api }, kick: async () => false });
  const agent = { session: { id: SID } };
  const paused = await control({ agent, rawInput: JSON.stringify({ op: 'pause', sessionId: SID, via: 'headless', reason: 'from api' }) });
  assert.equal(paused.kind, 'success');
  assert.equal(state.hold.source, 'headless');
  assert.equal(state.hold.reason, 'from api');
  const resumed = await control({ agent, rawInput: JSON.stringify({ op: 'resume', sessionId: SID, rev: state.rev, via: 'headless' }) });
  assert.equal(resumed.kind, 'success');
  assert.equal(state.hold, undefined);
  assert.equal(state.resumed.via, 'headless');
});

test('create session makes a deep-ptc conversation and sends the first prompt; actor is required and audited', async () => {
  const home = tempHome();
  try {
    const created = [];
    const prompts = [];
    const controller = {
      create: async request => { created.push(request); return { sessionId: 'session-new-1', agentPreset: 'deep-ptc' }; },
      prompt: async (request, signal) => { prompts.push({ request, hasSignal: signal instanceof AbortSignal }); return { accepted: true }; },
    };
    const newAgent = fakeAgent('session-new-1');
    const agents = { get: id => id === newAgent.id ? newAgent : undefined, list: () => [] };
    const service = createHeadlessService({}, { env: envOf(home), dshHome: home, store: storeOf(blankLedger()), agents, sessionController: controller, logger: quiet });
    await assert.rejects(() => service.createSession({ prompt: 'do it' }), error => error instanceof HeadlessError && error.code === 'missing-actor');
    const result = await service.createSession({ actor: 'big-fat-fish', cwd: '/workspace/demo', prompt: 'Build the report' });
    assert.equal(result.ok, true);
    assert.equal(result.sessionId, 'session-new-1');
    assert.equal(result.agentPreset, 'deep-ptc');
    assert.deepEqual(created, [{ cwd: '/workspace/demo', agentPreset: 'deep-ptc' }]);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].request.sessionId, 'session-new-1');
    assert.equal(prompts[0].request.mode, 'queue');
    assert.deepEqual(prompts[0].request.content, [{ type: 'text', text: 'Build the report' }]);
    assert.equal(prompts[0].hasSignal, true);
    const entries = await service.auditEntries({ sessionId: 'session-new-1' });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].event, 'create');
    assert.equal(entries[0].actor, 'big-fat-fish');
    assert.equal(entries[0].outcome, 'success');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('message sends a headless supplement that does not retire waiting cards and does not demote the task', async () => {
  const home = tempHome();
  try {
    let ledger = blankLedger();
    ledger = foldLedger(ledger, { seq: 1, type: 'plugin:dsh-deep-ptc-mode/cards', data: ledgerRecords.show(ledger, 'q1', { kind: 'question', title: 'Q', questions: [{ id: 'q1', prompt: 'pick', type: 'text' }] }) });
    const agent = fakeAgent();
    const steered = [];
    const followups = [];
    agent.steer = message => { steered.push(message); };
    agent.followup = message => { followups.push(message); };
    const state = taskState();
    const service = makeService(home, { agent, ledger, tasks: { read: () => state } });
    const result = await service.sendMessage({ sessionId: SID, actor: 'big-fat-fish', text: 'also check the changelog' });
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'steer');
    assert.equal(result.cardsBefore.length, 1);
    assert.equal(result.cardsAfter.length, 1);
    assert.equal(steered.length, 1);
    assert.equal(steered[0].source.kind, HEADLESS_SOURCE);
    assert.equal(steered[0].content[0].text, 'also check the changelog');
    assert.equal(followups.length, 0);
    assert.equal(result.task.status, 'confirmed');
    const queued = await service.sendMessage({ sessionId: SID, actor: 'big-fat-fish', text: 'later note', mode: 'queue' });
    assert.equal(queued.mode, 'queue');
    assert.equal(followups.length, 1);
    const entries = await service.auditEntries({ sessionId: SID });
    assert.equal(entries.length, 2);
    assert.ok(entries.every(entry => entry.event === 'message' && entry.sourceKind === HEADLESS_SOURCE && entry.actor === 'big-fat-fish'));

    // Fold semantics: a headless supplement is quoted on the card but neither demotes nor locks it.
    const message = { role: 'user', content: [{ type: 'text', text: 'supplement' }], source: { kind: HEADLESS_SOURCE } };
    const event = { type: 'user/message', seq: 9, data: message };
    const folded = foldTask(state, event);
    assert.equal(taskStatus(folded), 'confirmed');
    assert.equal(folded.messages.at(-1).text, 'supplement');
    const cards = foldLedger(ledger, event);
    assert.equal(cards.versions.find(card => card.id === 'q1').phase, 'open');
    const userEvent = { type: 'user/message', seq: 10, data: { ...message, source: { kind: 'user' } } };
    assert.equal(taskStatus(foldTask(state, userEvent)), 'was-confirmed');
    assert.equal(foldLedger(ledger, userEvent).versions.find(card => card.id === 'q1').phase, 'unanswered');
    assert.equal(isAdmittedInput(message), true);
    assert.equal(isAdmittedInput({ source: { kind: 'job' } }), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('the gate releases on a headless supplement while a card waits', async () => {
  const handlers = {};
  const ctx = { on: (name, fn) => { handlers[name] = fn; }, effect() {}, logger: quiet };
  installGate(ctx, { awaiting: () => true, held: () => false, applies: () => true, outbox: { drain: () => [] }, pollMs: 10 });
  const agent = { id: 'gate-agent', session: { id: 'gate-agent' }, inbox: { nextStep: [], nextTurn: [], claim: () => [] } };
  const message = { role: 'user', content: [{ type: 'text', text: 'supplement' }], source: { kind: HEADLESS_SOURCE } };
  const payload = { agent, messages: [message], step: 1, turn: 1, signal: new AbortController().signal };
  let entered = null;
  const decision = await handlers['agent/pre-step'](payload,
    async () => { entered = payload.messages; return { kind: 'enter', messages: payload.messages }; });
  assert.equal(decision.kind, 'enter');
  assert.equal(entered.length, 1);
  assert.equal(entered[0].source.kind, HEADLESS_SOURCE);
});

test('subagent question cards are listed, marked to parent, rendered and answerable headlessly', async () => {
  const home = tempHome();
  try {
    const version = { id: 'question-9', rev: 1, turn: 1, anchor: 1, posted: 5, kind: 'question', phase: 'open', title: '子代理问题', to: 'parent',
      questions: [{ id: 'q1', prompt: 'choose', type: 'single', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }] };
    const ledger = { v: 2, seq: 1, turn: 1, versions: [version], delegated: true, own: 0 };
    const child = fakeAgent('session-child', { parentSession: PARENT, origin: 'subagent' });
    const calls = [];
    const commands = { execute: async (target, line) => { calls.push({ target, line }); return { commandId: 'cmd-child', result: { kind: 'success', text: 'Answer sent to the model.' } }; } };
    const service = makeService(home, { agent: child, ledger, commands });
    const pending = service.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].cardId, 'question-9');
    assert.equal(pending[0].to, 'parent');
    assert.equal(pending[0].parentsessionId, PARENT);
    const shown = await service.show({ sessionId: child.id });
    assert.equal(shown.cards[0].to, 'parent');
    assert.match(shown.cards[0].reviewText, /to: parent \(subagent question\)/u);
    const decided = await service.decide({ sessionId: child.id, cardId: 'question-9', rev: 1, decision: 'answer', answers: { q1: 'a' }, actor: 'big-fat-fish' });
    assert.equal(decided.ok, true);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].line.startsWith('/deep-ptc-card-act '));
    const payload = JSON.parse(calls[0].line.slice('/deep-ptc-card-act '.length));
    assert.equal(payload.via, 'headless');
    assert.deepEqual(payload.answers, { q1: 'a' });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('closed task status exposes the last completion verdicts from the session log', async () => {
  const home = tempHome();
  try {
    let state = taskState();
    state = foldTask(state, { type: TASK_EVENT, seq: 20, data: records.progress([{ id: 'G1', evidence: 'goal met' }, { id: 'A1', evidence: 'tests pass' }, { id: 'A2', evidence: 'report written' }]) });
    state = foldTask(state, { type: TASK_EVENT, seq: 21, data: records.close({ status: 'done', title: 'Ship the change', summary: 'all checks passed', v: 1, at: 21 }) });
    const agent = fakeAgent();
    agent.session.snapshotEvents = () => [
      { seq: 1, type: TASK_EVENT, data: records.progress([{ id: 'G1', evidence: 'goal met' }]) },
      { seq: 2, type: TASK_EVENT, data: records.progress([{ id: 'G1', evidence: 'goal met' }, { id: 'A1', evidence: 'tests pass' }, { id: 'A2', evidence: 'report written' }]) },
      { seq: 3, type: TASK_EVENT, data: records.close({ status: 'done', title: 'Ship the change', summary: 'all checks passed', v: 1, at: 21 }) },
    ];
    const service = makeService(home, { agent, tasks: { read: () => state } });
    const data = await service.taskStatus({ sessionId: SID });
    assert.equal(data.task.status, 'done');
    assert.equal(data.task.closed.summary, 'all checks passed');
    assert.equal(data.task.closedVerdicts.length, 3);
    assert.equal(data.task.closedVerdicts.find(row => row.id === 'A2').evidence, 'report written');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('group status reads Deep Group state through the runtime and degrades when disabled', async () => {
  const home = tempHome();
  try {
    const snapshot = { sessionId: SID, members: { dsh: { status: 'idle' } }, cards: [], pendingAuth: 0, team: { leader: 'dsh' } };
    const group = { enabled: () => true, manager: { snapshotOf: id => ({ ...snapshot, sessionId: id }) } };
    const service = makeService(home, { group });
    const data = await service.groupStatus({ sessionId: SID });
    assert.equal(data.ok, true);
    assert.equal(data.enabled, true);
    assert.equal(data.state.team.leader, 'dsh');
    assert.equal(data.state.members.dsh.status, 'idle');
    const off = makeService(home, { group: null });
    const disabled = await off.groupStatus({ sessionId: SID });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.state, null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

function mockResponse() {
  return { statusCode: 0, headers: {}, body: '', headersSent: false, resolve: null,
    writeHead(code, headers = {}) { this.statusCode = code; this.headers = headers; this.headersSent = true; },
    end(chunk = '') { if (chunk) this.body += String(chunk); this.headersSent = true; if (this.resolve) this.resolve(); } };
}
function mockRequest({ method = 'GET', url = '/', headers = {}, body } = {}) {
  const req = body === undefined ? new Readable({ read() { this.push(null); } }) : Readable.from([Buffer.from(JSON.stringify(body))]);
  req.method = method; req.url = url; req.headers = headers; req.socket = { remoteAddress: '127.0.0.1' };
  return req;
}
async function invoke(handler, req) {
  const res = mockResponse();
  const done = new Promise(resolve => { res.resolve = resolve; });
  await handler(req, res, undefined);
  await done;
  let data = null;
  try { data = JSON.parse(res.body); } catch { data = null; }
  return { status: res.statusCode, data, raw: res.body };
}

test('HTTP routes expose task/create/message/group behind the headless token', async () => {
  const home = tempHome();
  try {
    const state = taskState();
    const calls = [];
    const commands = { execute: async (agent, line) => { calls.push(line); return { commandId: 'cmd-http', result: { kind: 'success', text: '[dpt:task:held] Paused.' } }; } };
    const controller = { create: async () => ({ sessionId: 'session-http-new', agentPreset: 'deep-ptc' }), prompt: async () => ({ accepted: true }) };
    const group = { enabled: () => true, manager: { snapshotOf: id => ({ sessionId: id, members: {}, cards: [], pendingAuth: 0 }) } };
    const agent = fakeAgent();
    agent.steer = () => {};
    const service = makeService(home, { agent, tasks: { read: () => state }, commands, controller, group });
    const routes = new Map();
    const server = { register: route => { routes.set(route.path, route); return () => routes.delete(route.path); } };
    const ctx = { get: name => name === 'webServer' ? server : undefined, logger: quiet };
    const dispose = installHeadlessRoutes(ctx, service, { logger: quiet });
    const token = service.expectedToken();
    const auth = { authorization: 'Bearer ' + token };
    const taskRoute = routes.get('/deep-ptc/headless/task');
    assert.equal((await invoke(taskRoute.handler, mockRequest({ url: '/deep-ptc/headless/task?sessionId=' + encodeURIComponent(SID) }))).status, 401);
    const status = await invoke(taskRoute.handler, mockRequest({ url: '/deep-ptc/headless/task?sessionId=' + encodeURIComponent(SID), headers: auth }));
    assert.equal(status.status, 200);
    assert.equal(status.data.task.rev, 2);
    const missingActor = await invoke(taskRoute.handler, mockRequest({ method: 'POST', url: '/deep-ptc/headless/task', headers: auth, body: { sessionId: SID, op: 'pause' } }));
    assert.equal(missingActor.status, 400);
    assert.equal(calls.length, 0);
    const paused = await invoke(taskRoute.handler, mockRequest({ method: 'POST', url: '/deep-ptc/headless/task', headers: auth, body: { sessionId: SID, op: 'pause', actor: 'big-fat-fish' } }));
    assert.equal(paused.status, 200);
    assert.equal(paused.data.ok, true);
    assert.equal(calls.length, 1);
    const created = await invoke(routes.get('/deep-ptc/headless/create').handler, mockRequest({ method: 'POST', url: '/deep-ptc/headless/create', headers: auth, body: { actor: 'big-fat-fish', prompt: 'hi' } }));
    assert.equal(created.status, 200);
    assert.equal(created.data.sessionId, 'session-http-new');
    const message = await invoke(routes.get('/deep-ptc/headless/message').handler, mockRequest({ method: 'POST', url: '/deep-ptc/headless/message', headers: auth, body: { actor: 'big-fat-fish', sessionId: SID, text: 'note' } }));
    assert.equal(message.status, 200);
    assert.equal(message.data.sourceKind, HEADLESS_SOURCE);
    const groupRes = await invoke(routes.get('/deep-ptc/headless/group').handler, mockRequest({ url: '/deep-ptc/headless/group?sessionId=' + encodeURIComponent(SID), headers: auth }));
    assert.equal(groupRes.status, 200);
    assert.equal(groupRes.data.enabled, true);
    assert.equal((await invoke(taskRoute.handler, mockRequest({ method: 'PUT', url: '/deep-ptc/headless/task', headers: auth }))).status, 405);
    dispose();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('CLI task/create/message/group commands send the right HTTP requests', async () => {
  const home = tempHome();
  try {
    const token = 'cli-token';
    const requests = [];
    const fetchImpl = async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      requests.push({ url, method: init.method, body });
      if (url.includes('/deep-ptc/headless/task') && init.method === 'GET') return new Response(JSON.stringify({ ok: true, sessionId: SID, task: { status: 'confirmed', rev: 7, current: 2, title: 'T', items: [{ id: 'A1', section: 'acceptance', text: 'pass', done: { evidence: 'ok' } }], checks: [{ id: 'A1', section: 'acceptance', pass: true, evidence: 'ok' }], progress: { done: 1, total: 1, open: [] } }, execution: { state: 'paused', holdReason: 'paused', holdSource: 'panel', waitingCount: 0 }, cards: [] }), { status: 200 });
      if (url.includes('/deep-ptc/headless/task') && init.method === 'POST') return new Response(JSON.stringify({ ok: true, op: body.op, actor: body.actor, sessionId: SID, rev: 8, result: { kind: 'success', text: '[dpt:task:held] Paused.' }, task: { status: 'confirmed', rev: 8 }, cards: [], audit: { path: '/tmp/a.jsonl', entry: { id: 'audit-1' } } }), { status: 200 });
      if (url.includes('/deep-ptc/headless/create')) return new Response(JSON.stringify({ ok: true, sessionId: 'session-new-cli', agentPreset: 'deep-ptc', prompt: { accepted: true }, audit: { path: '/tmp/a.jsonl', entry: { id: 'audit-2' } } }), { status: 200 });
      if (url.includes('/deep-ptc/headless/message')) return new Response(JSON.stringify({ ok: true, mode: body.mode, actor: body.actor, sessionId: SID, messageId: 'm-1', sourceKind: HEADLESS_SOURCE, cardsBefore: [], cardsAfter: [], audit: { path: '/tmp/a.jsonl', entry: { id: 'audit-3' } } }), { status: 200 });
      if (url.includes('/deep-ptc/headless/group')) return new Response(JSON.stringify({ ok: true, enabled: true, state: { members: { dsh: { status: 'idle' } }, cards: [], pendingAuth: 0 } }), { status: 200 });
      return new Response(JSON.stringify({ ok: false, error: 'not found' }), { status: 404 });
    };
    const env = { DEEP_PTC_HEADLESS_URL: 'http://127.0.0.1:1', DEEP_PTC_HEADLESS_TOKEN: token };
    let out = ''; let err = '';
    const run = async argv => { out = ''; err = ''; const code = await runCli(argv, { env, stdout: s => { out += s; }, stderr: s => { err += s; }, fetchImpl }); return { code, out, err }; };
    let result = await run(['task', 'status', '--session', SID]);
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /task: confirmed · rev 7 · v2/u);
    assert.match(result.out, /A1 \[acceptance\] PASS — ok/u);
    result = await run(['pause', '--session', SID, '--actor', 'big-fat-fish', '--reason', 'wait']);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(requests.at(-1).body, { sessionId: SID, op: 'pause', actor: 'big-fat-fish', reason: 'wait' });
    result = await run(['task', 'resume', '--session', SID, '--actor', 'big-fat-fish', '--rev', '8']);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(requests.at(-1).body, { sessionId: SID, op: 'resume', actor: 'big-fat-fish', rev: 8 });
    result = await run(['task', 'cancel', '--session', SID, '--actor', 'big-fat-fish']);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(requests.at(-1).body, { sessionId: SID, op: 'cancel', actor: 'big-fat-fish' });
    result = await run(['create', '--actor', 'big-fat-fish', '--cwd', '/workspace/demo', '--prompt', 'do it']);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(requests.at(-1).body, { actor: 'big-fat-fish', cwd: '/workspace/demo', prompt: 'do it' });
    result = await run(['message', '--session', SID, '--actor', 'big-fat-fish', '--text', 'note', '--mode', 'queue']);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(requests.at(-1).body, { sessionId: SID, actor: 'big-fat-fish', text: 'note', mode: 'queue' });
    result = await run(['group', '--session', SID]);
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /group: enabled=true/u);
    result = await run(['task', 'pause', '--session', SID]);
    assert.equal(result.code, 2);
    assert.match(result.err, /--actor/u);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
