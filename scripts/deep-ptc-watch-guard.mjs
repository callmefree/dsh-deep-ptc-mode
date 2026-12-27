#!/usr/bin/env node
// Deep PTC pending-card watch guard — container-resident daemon (大肥鱼侧巡检脚本).
//
// It long-polls GET /deep-ptc/headless/watch and appends every new pending-card event to the
// local notification queue (inbox.jsonl) for Big Fat Fish. It never decides anything: a
// decision still goes through POST /deep-ptc/headless/decide with actor + audit.
//
// State (default $DSH_HOME/deep-ptc-watch):
//   cursor.json       last delivered watch seq
//   inbox.jsonl       one notification per line (the full watch event + receivedAt)
//   guard.state.json  last poll / last error / counts
//   guard.pid         pid of this daemon
// Log: $DSH_HOME/logs/deep-ptc-watch-guard.log

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import http from 'node:http';

// Own agent: the container sets NODE_USE_ENV_PROXY=1 for its external proxy; a keep-alive
// agent on the loopback API avoids that proxy path (same workaround as headless client.mjs).
const HTTP_AGENT = new http.Agent({ keepAlive: false });

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const STATE_DIR = process.env.DEEP_PTC_WATCH_STATE_DIR || join(DSH_HOME, 'deep-ptc-watch');
const LOG_FILE = process.env.DEEP_PTC_WATCH_GUARD_LOG || join(DSH_HOME, 'logs', 'deep-ptc-watch-guard.log');
const CURSOR_FILE = join(STATE_DIR, 'cursor.json');
const INBOX_FILE = join(STATE_DIR, 'inbox.jsonl');
const STATE_FILE = join(STATE_DIR, 'guard.state.json');
const PID_FILE = join(STATE_DIR, 'guard.pid');
const URL_BASE = (process.env.DEEP_PTC_HEADLESS_URL || 'http://172.27.0.2:56870').replace(/\/+$/u, '');
const WAIT_MS = Number(process.env.DEEP_PTC_WATCH_WAIT_MS || 25000);

function log(line) {
  const text = '[' + new Date().toISOString() + '] ' + line + '\n';
  try { mkdirSync(dirname(LOG_FILE), { recursive: true, mode: 0o700 }); appendFileSync(LOG_FILE, text); } catch { /* best effort */ }
}

function ensureDir(path) { try { mkdirSync(path, { recursive: true, mode: 0o700 }); } catch { /* ignore */ } }

function readToken() {
  if (process.env.DEEP_PTC_HEADLESS_TOKEN && process.env.DEEP_PTC_HEADLESS_TOKEN.trim() !== '') return process.env.DEEP_PTC_HEADLESS_TOKEN.trim();
  const file = process.env.DEEP_PTC_HEADLESS_TOKEN_FILE || join(DSH_HOME, 'deep-ptc-headless.token');
  try { return readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

function getJson(pathname) {
  return new Promise((resolve, reject) => {
    const url = new URL(URL_BASE + pathname);
    const request = http.request(url, { method: 'GET', headers: { Accept: 'application/json', Authorization: 'Bearer ' + readToken() }, agent: HTTP_AGENT }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const status = response.statusCode || 0;
        if (status < 200 || status >= 300) return reject(new Error('HTTP ' + status + ': ' + text.slice(0, 300)));
        try { resolve(JSON.parse(text)); } catch { reject(new Error('invalid JSON response')); }
      });
    });
    request.setTimeout(45000, () => request.destroy(new Error('request timeout')));
    request.on('error', reject);
    request.end();
  });
}

function readCursor() {
  try { const j = JSON.parse(readFileSync(CURSOR_FILE, 'utf8')); if (Number.isSafeInteger(j.cursor)) return j.cursor; } catch { /* first run */ }
  return 0;
}

function writeCursor(cursor) {
  ensureDir(STATE_DIR);
  writeFileSync(CURSOR_FILE, JSON.stringify({ cursor, updatedAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
}

function readState() { try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { return {}; } }

function writeState(patch) {
  ensureDir(STATE_DIR);
  const state = { ...readState(), ...patch, pid: process.pid, updatedAt: new Date().toISOString() };
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  return state;
}

function appendInbox(event) {
  ensureDir(STATE_DIR);
  const line = JSON.stringify({ ...event, receivedAt: new Date().toISOString(), deliveredBy: 'deep-ptc-watch-guard' });
  appendFileSync(INBOX_FILE, line + '\n', { mode: 0o600 });
}

async function runOnce(waitMs, { quiet = false } = {}) {
  const cursor = readCursor();
  const query = '/deep-ptc/headless/watch?after=' + encodeURIComponent(String(cursor)) + '&wait=' + encodeURIComponent(String(waitMs));
  const data = await getJson(query);
  const events = Array.isArray(data.events) ? data.events : [];
  for (const event of events) appendInbox(event);
  const next = Number.isSafeInteger(data.cursor) ? data.cursor : cursor;
  if (next !== cursor) writeCursor(next);
  const prevState = readState();
  const byKind = { ...(prevState.byKind || {}) };
  for (const event of events) { const k = String(event.source || 'ledger') + ':' + String(event.kind || event.type); byKind[k] = (byKind[k] || 0) + 1; }
  const state = writeState({ ok: true, lastPollAt: new Date().toISOString(), lastError: null, cursor: next, latestSeq: data.latestSeq ?? null, lastBatch: events.length, lastEventTime: events.length ? events[events.length - 1].time ?? null : undefined, eventsTotal: (prevState.eventsTotal || 0) + events.length, byKind });
  if (!quiet) log('polled cursor=' + cursor + ' -> ' + next + ' events=' + events.length + ' latestSeq=' + (data.latestSeq ?? '-'));
  return { data, events };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--status')) { process.stdout.write(JSON.stringify(readState(), null, 2) + '\n'); return; }
  if (args.includes('--once')) { const i = args.indexOf('--wait'); const wait = i >= 0 ? Number(args[i + 1]) : 0; const r = await runOnce(Number.isFinite(wait) ? wait : 0); process.stdout.write(JSON.stringify({ ok: true, events: r.events.length, cursor: r.data.cursor }) + '\n'); return; }
  ensureDir(STATE_DIR);
  try { writeFileSync(PID_FILE, String(process.pid) + '\n'); } catch { /* ignore */ }
  writeState({ ok: true, startedAt: new Date().toISOString(), lastError: null, cursor: readCursor() });
  log('deep-ptc-watch-guard started pid=' + process.pid + ' state=' + STATE_DIR);
  let stopped = false;
  process.on('SIGTERM', () => { stopped = true; log('SIGTERM received, exiting'); process.exit(0); });
  process.on('SIGINT', () => { stopped = true; process.exit(0); });
  while (!stopped) {
    try { await runOnce(WAIT_MS, { quiet: true }); }
    catch (error) { writeState({ ok: false, lastError: String(error?.message ?? error), lastErrorAt: new Date().toISOString() }); log('poll error: ' + (error?.message ?? error)); await new Promise(resolve => setTimeout(resolve, 1500)); }
  }
}

main().catch(error => { log('fatal: ' + (error?.stack ?? error)); process.exit(1); });
