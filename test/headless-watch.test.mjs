// Pending-card watch channel: durable cursor event log + long poll + service scan.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createWatchLog } from '../lib/headless/watch.mjs';
import { createHeadlessService } from '../lib/headless/service.mjs';
import { runCli } from '../lib/headless/cli.mjs';
import { installHeadlessRoutes } from '../lib/headless/routes.mjs';
import { cardDigest, cardSnapshot } from '../lib/headless/render.mjs';
import { TASK_CONFIRM } from '../lib/tasks/task-bodies.mjs';

const SID = 'session-watch-test-1';

function tempHome() { return mkdtempSync(join(tmpdir(), 'ptc-watch-')); }

function taskConfirmCard(overrides = {}) {
  return {
    id: 'taskconfirm-1', rev: 1, turn: 1, anchor: 1, posted: 1,
    kind: TASK_CONFIRM, phase: 'open', title: 'main.js 瘦身', mode: 'new', draft: 2,
    items: [
      { id: 'G1', section: 'goal', text: '回收至少 60KB 余量', quote: '瘦身回收至少 60KB 余量' },
      { id: 'C1', section: 'constraint', text: '热点冻结文件不改' },
      { id: 'A1', section: 'acceptance', text: '构建门禁全过、单测全过' },
    ],
    ...overrides,
  };
}

function stateOf(...versions) { return { v: 2, seq: Math.max(0, ...versions.map(v => v.rev ?? 0)), turn: 1, versions }; }

function fakeAgent(sid = SID) { return { id: sid, status: 'running', session: { id: sid, header: { cwd: '/workspace/demo', agentPreset: 'deep-ptc' } } }; }

function makeService(home, state, agent) {
  const store = { enabled: () => true, read: () => state, append: async () => {} };
  return createHeadlessService({}, { env: { DSH_HOME: home }, dshHome: home, store, agents: { get: id => id === SID ? agent : undefined, list: () => [agent] }, commands: { execute: async () => ({ commandId: 'c', result: { kind: 'success', text: 'ok' } }) }, logger: { info() {}, warn() {} } });
}

test('watch log appends monotonic events, persists 0600 and reloads from file', () => {
  const home = tempHome();
  try {
    const file = join(home, 'logs', 'deep-ptc-headless-watch.jsonl');
    const log = createWatchLog({ file });
    const a = log.append({ type: 'pending-card', sessionId: SID, cardId: 'taskconfirm-1', rev: 1, title: 'T' });
    const b = log.append({ type: 'card-cleared', sessionId: SID, cardId: 'taskconfirm-1', rev: 1, title: 'T' });
    assert.equal(a.seq, 1); assert.equal(b.seq, 2); assert.equal(a.v, 1); assert.ok(a.time);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const reloaded = createWatchLog({ file });
    assert.equal(reloaded.latestSeq(), 2);
    assert.deepEqual(reloaded.read(0).map(e => e.seq), [1, 2]);
    assert.deepEqual(reloaded.read(1, { sessionId: SID }).map(e => e.type), ['card-cleared']);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('watch log long poll wakes when the next event is appended (and times out cleanly)', async () => {
  const home = tempHome();
  try {
    const log = createWatchLog({ file: join(home, 'w.jsonl') });
    const pending = log.waitFor(0, { timeoutMs: 1000 });
    setTimeout(() => log.append({ type: 'pending-card', sessionId: SID, cardId: 'taskconfirm-1', rev: 1 }), 20);
    const got = await pending;
    assert.equal(got.events.length, 1); assert.equal(got.cursor, 1);
    const empty = await log.waitFor(1, { timeoutMs: 30 });
    assert.equal(empty.events.length, 0); assert.equal(empty.cursor, 1);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('scanWatch emits a pending-card event with full reviewText and digest, then card-cleared', () => {
  const home = tempHome();
  try {
    const card = taskConfirmCard();
    const state = stateOf(card);
    const service = makeService(home, state, fakeAgent());
    assert.equal(service.scanWatch(SID), 1);
    const events = service.watchLog.all();
    assert.equal(events.length, 1);
    const event = events[0];
    assert.equal(event.type, 'pending-card'); assert.equal(event.sessionId, SID); assert.equal(event.cardId, 'taskconfirm-1');
    assert.equal(event.rev, 1); assert.equal(event.kind, TASK_CONFIRM);
    assert.ok(event.reviewText.includes('G1')); assert.ok(event.reviewText.includes('回收至少 60KB 余量')); assert.ok(event.reviewText.includes('A1'));
    assert.equal(event.digest, cardDigest(cardSnapshot(card)));
    assert.equal(event.card.items.length, 3);
    assert.equal(service.scanWatch(SID), 0);
    card.phase = 'answered';
    assert.equal(service.scanWatch(SID), 1);
    const cleared = service.watchLog.all().at(-1);
    assert.equal(cleared.type, 'card-cleared');
    assert.equal(service.watchStatus().activeCount, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('watchPoll: default tail, after=0 replay, filter, invalid args', async () => {
  const home = tempHome();
  try {
    const card = taskConfirmCard();
    const state = stateOf(card);
    const service = makeService(home, state, fakeAgent());
    service.scanWatch(SID);
    const tail = await service.watchPoll({});
    assert.deepEqual(tail.events, []); assert.equal(tail.cursor, 1); assert.equal(tail.latestSeq, 1);
    const all = await service.watchPoll({ after: 0 });
    assert.equal(all.events.length, 1); assert.equal(all.events[0].cardId, 'taskconfirm-1');
    const filtered = await service.watchPoll({ after: 0, sessionId: 'session-other' });
    assert.equal(filtered.events.length, 0);
    await assert.rejects(() => service.watchPoll({ after: -1 }), error => error.constructor.name === 'HeadlessError' && error.status === 400);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

function mockResponse() { return { statusCode: 0, headers: {}, body: '', headersSent: false, resolve: null, writeHead(code, headers = {}) { this.statusCode = code; this.headers = headers; this.headersSent = true; }, end(chunk = '') { if (chunk) this.body += String(chunk); this.headersSent = true; if (this.resolve) this.resolve(); } }; }
function mockRequest({ url = '/', headers = {} } = {}) { const req = new Readable({ read() { this.push(null); } }); req.method = 'GET'; req.url = url; req.headers = headers; req.socket = { remoteAddress: '127.0.0.1' }; return req; }
async function invoke(handler, req) { const res = mockResponse(); const done = new Promise(resolve => { res.resolve = resolve; }); await handler(req, res, undefined); await done; let data = null; try { data = JSON.parse(res.body); } catch { data = null; } return { status: res.statusCode, data }; }

test('HTTP /deep-ptc/headless/watch route: bearer required, returns cursor+events', async () => {
  const home = tempHome();
  try {
    const card = taskConfirmCard();
    const state = stateOf(card);
    const service = makeService(home, state, fakeAgent());
    service.scanWatch(SID);
    const routes = new Map();
    const server = { register: route => { routes.set(route.path, route); return () => routes.delete(route.path); } };
    installHeadlessRoutes({ get: n => n === 'webServer' ? server : undefined, logger: { info() {}, warn() {} } }, service, { logger: { warn() {} } });
    assert.ok(routes.has('/deep-ptc/headless/watch'));
    const ro = routes.get('/deep-ptc/headless/watch');
    assert.equal(ro.auth, 'anonymous');
    assert.equal((await invoke(ro.handler, mockRequest({ url: '/deep-ptc/headless/watch' }))).status, 401);
    const auth = { authorization: 'Bearer ' + service.expectedToken() };
    const got = await invoke(ro.handler, mockRequest({ url: '/deep-ptc/headless/watch?after=0', headers: auth }));
    assert.equal(got.status, 200); assert.equal(got.data.events.length, 1); assert.equal(got.data.cursor, 1);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('CLI watch command reads the watch feed and emits full event JSON', async () => {
  const out = []; const err = [];
  const fetchImpl = async (url) => {
    assert.ok(String(url).includes('/deep-ptc/headless/watch'));
    assert.ok(String(url).includes('after=0'));
    return new Response(JSON.stringify({ ok: true, cursor: 1, latestSeq: 1, waitedMs: 0, events: [{ seq: 1, type: 'pending-card', sessionId: SID, cardId: 'taskconfirm-1', rev: 1, kind: TASK_CONFIRM, title: 'T', reviewText: 'FULL REVIEW TEXT' }] }), { status: 200 });
  };
  const code = await runCli(['watch', '--after', '0', '--json'], { env: { DEEP_PTC_HEADLESS_TOKEN: 'test-token' }, stdout: s => out.push(s), stderr: s => err.push(s), fetchImpl });
  assert.equal(code, 0); assert.ok(out.join('').includes('FULL REVIEW TEXT')); assert.equal(err.join(''), '');
});
