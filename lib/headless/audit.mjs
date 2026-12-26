// Append-only audit log for headless card decisions. JSONL, mode 0600.
// Every state-changing decision writes one record with actor, card snapshot, digest and outcome.

import { appendFile, chmod, mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

function normalizeLimit(value) {
  const number = Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : 50;
  return Math.min(500, Math.max(1, number));
}

export function createAuditLog({ path, logger } = {}) {
  if (typeof path !== 'string' || path === '') throw new Error('audit log path is required');
  let chain = Promise.resolve();

  async function ready() {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await appendFile(path, '', { mode: 0o600 });
    await chmod(path, 0o600);
    return path;
  }

  function append(entry) {
    const record = { v: 1, id: 'audit-' + randomUUID(), time: new Date().toISOString(), ...entry };
    const next = chain.catch(() => {}).then(async () => {
      await ready();
      await appendFile(path, JSON.stringify(record) + '\n', { mode: 0o600 });
      return record;
    });
    chain = next.catch(() => {});
    return next;
  }

  async function read({ limit = 50, sessionId, cardId } = {}) {
    if (!existsSync(path)) return [];
    let text;
    try { text = await readFile(path, 'utf8'); } catch (error) {
      logger?.warn?.('Deep PTC headless: audit log unreadable (%s)', error?.message ?? error);
      return [];
    }
    const rows = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (sessionId && row.sessionId !== sessionId) continue;
        if (cardId && row.cardId !== cardId) continue;
        rows.push(row);
      } catch { /* skip malformed line */ }
    }
    return rows.slice(-normalizeLimit(limit));
  }

  return { path, ready, append, read };
}
