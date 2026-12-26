// Pending-card watch channel: a durable cursor-based event queue plus in-process long poll.
//
// The headless card endpoints are pull-only: a caller must already know a card is waiting.
// This module records every transition into "waiting for the user" in an append-only JSONL
// file (the file queue) and lets a long-poll reader block on the same event log:
//
//   pending-card : a card version became waiting. The record carries the complete review text
//                  (reviewText) plus the same snapshot GET /card returns: Session, cardId, rev,
//                  kind, title, digest, card, task.
//   card-cleared : a waiting card was settled, superseded or archived (no longer actionable).
//
// The event `seq` is a global monotonic cursor. Consumers pass the last seq they saw as `after`.
// Nothing here decides anything by itself: decisions still go through POST /decide with actor +
// audit. Auto-confirm stays off by default.

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const WATCH_EVENT_VERSION = 1;
export const WATCH_PENDING = 'pending-card';
export const WATCH_CLEARED = 'card-cleared';

export function watchFileOf(env = process.env, dshHome) {
  const value = env && typeof env.DEEP_PTC_WATCH_LOG === 'string' ? env.DEEP_PTC_WATCH_LOG.trim() : '';
  if (value !== '') return value;
  return join(dshHome, 'logs', 'deep-ptc-headless-watch.jsonl');
}

function parseLine(line) {
  try {
    const record = JSON.parse(line);
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
    if (!Number.isSafeInteger(record.seq) || record.seq < 0) return null;
    if (typeof record.type !== 'string' || record.type === '') return null;
    return record;
  } catch { return null; }
}

/** Append-only watch event log with waiters for long-poll. */
export function createWatchLog({ file, logger = {} } = {}) {
  const events = [];
  let seq = 0;
  const waiters = new Set();

  if (file && existsSync(file)) {
    try {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (line.trim() === '') continue;
        const record = parseLine(line);
        if (!record) continue;
        events.push(record);
        if (record.seq > seq) seq = record.seq;
      }
    } catch (error) { logger?.warn?.('Deep PTC watch: could not read event log (%s)', error?.message ?? error); }
  }

  function append(input = {}) {
    const record = { v: WATCH_EVENT_VERSION, seq: seq + 1, time: new Date().toISOString(), ...input };
    seq += 1;
    events.push(record);
    if (file) {
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
        try { chmodSync(file, 0o600); } catch { /* best effort */ }
      } catch (error) { logger?.warn?.('Deep PTC watch: could not write event log (%s)', error?.message ?? error); }
    }
    for (const check of [...waiters]) { try { check(); } catch { /* a waiter must never break append */ } }
    return record;
  }

  function all() { return events.slice(); }

  function read(after = 0, { sessionId, limit = 200 } = {}) {
    const out = [];
    for (const event of events) {
      if (event.seq <= after) continue;
      if (sessionId && event.sessionId !== sessionId) continue;
      out.push(event);
      if (out.length >= limit) break;
    }
    return out;
  }

  function waitFor(after = 0, { timeoutMs = 0, sessionId, limit = 200, signal } = {}) {
    const startedAt = Date.now();
    const pick = () => read(after, { sessionId, limit });
    const immediate = pick();
    if (immediate.length > 0 || timeoutMs <= 0 || signal?.aborted) {
      return Promise.resolve({ events: immediate, cursor: immediate.length ? immediate[immediate.length - 1].seq : after, waitedMs: Date.now() - startedAt });
    }
    return new Promise(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        waiters.delete(check);
        try { signal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
        const list = pick();
        resolve({ events: list, cursor: list.length ? list[list.length - 1].seq : after, waitedMs: Date.now() - startedAt });
      };
      const check = () => { if (pick().length > 0) finish(); };
      const onAbort = () => finish();
      const timer = setTimeout(finish, Math.max(1, Math.min(timeoutMs, 30000)));
      timer.unref?.();
      waiters.add(check);
      try { signal?.addEventListener?.('abort', onAbort, { once: true }); } catch { /* ignore */ }
    });
  }

  function status() { return { file: file ?? null, latestSeq: seq, eventCount: events.length, waiters: waiters.size }; }

  return { file: file ?? null, append, all, read, waitFor, latestSeq: () => seq, status };
}
