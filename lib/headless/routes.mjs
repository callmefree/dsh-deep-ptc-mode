// HTTP routes for the headless card channel. They bypass the browser cookie login with
// auth: "anonymous" because Big Fat Fish calls them server-to-server, but every route
// requires the dedicated headless Bearer token (0600 file or env). The host's
// trusted-Host fence still applies before these handlers run.

import { readJsonBody, sendJson } from '../core/http-json.mjs';
import { HeadlessError, extractRequestToken, tokenMatches } from './service.mjs';

const PREFIX = '/deep-ptc/headless';

function methodNotAllowed(res, allow) {
  res.writeHead(405, { Allow: allow });
  res.end();
}

function queryOf(req) {
  try { return new URL(req.url ?? '/', 'http://localhost').searchParams; } catch { return new URLSearchParams(); }
}

function remoteOf(req) {
  const address = req?.socket?.remoteAddress;
  return typeof address === 'string' && address !== '' ? address : null;
}

function principalOf(peer) {
  if (!peer) return null;
  return { id: peer.id ?? null, kind: peer.principal?.kind ?? null };
}

function authorize(req, res, service) {
  const expected = service.expectedToken();
  if (typeof expected !== 'string' || expected === '') {
    sendJson(res, 503, { ok: false, error: 'headless token is not configured', code: 'token-unavailable' });
    return false;
  }
  const provided = extractRequestToken(req);
  if (!tokenMatches(expected, provided)) {
    sendJson(res, 401, { ok: false, error: 'unauthorized', code: 'unauthorized' });
    return false;
  }
  return true;
}

export function installHeadlessRoutes(ctx, service, { logger = ctx.logger } = {}) {
  const server = ctx.get?.('webServer');
  if (typeof server?.register !== 'function') return () => {};
  const disposers = [];
  const fail = (res, error) => {
    if (res.headersSent) { try { res.end(); } catch { /* already closed */ } return; }
    if (error instanceof HeadlessError) {
      sendJson(res, error.status, { ok: false, error: error.message, code: error.code, ...error.extra });
      return;
    }
    logger?.warn?.('Deep PTC headless: request failed (%s)', error?.message ?? error);
    sendJson(res, 500, { ok: false, error: 'internal error', code: 'internal-error' });
  };

  const route = (path, methods, handler) => {
    const allowed = Array.isArray(methods) ? methods : [methods];
    disposers.push(server.register({ kind: 'exact', path: PREFIX + path, auth: 'anonymous', handler: (req, res, peer) => {
      if (!allowed.includes(req.method)) return methodNotAllowed(res, allowed.join(', '));
      if (!authorize(req, res, service)) return;
      Promise.resolve().then(() => handler(req, res, peer)).catch(error => fail(res, error));
    } }));
  };
  const bodyOf = async req => {
    let body;
    try { body = await readJsonBody(req); } catch { throw new HeadlessError(400, 'invalid JSON body', 'invalid-body'); }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new HeadlessError(400, 'JSON object body required', 'invalid-body');
    return body;
  };
  const actorOf = (req, body) => {
    const actorHeader = req.headers?.['x-deep-ptc-actor'];
    return typeof body.actor === 'string' && body.actor.trim() !== '' ? body.actor : (typeof actorHeader === 'string' ? actorHeader : '');
  };

  route('/health', 'GET', (req, res) => {
    sendJson(res, 200, service.health());
  });

  route('/pending', 'GET', (req, res) => {
    const params = queryOf(req);
    const sessionId = params.get('sessionId') || undefined;
    sendJson(res, 200, { ok: true, cards: service.listPending({ sessionId }) });
  });

  // Pending-card watch channel: cursor-based event feed with optional long poll.
  // GET /deep-ptc/headless/watch?after=<seq>&wait=<ms>&sessionId=<sid>
  route('/watch', 'GET', async (req, res) => {
    const params = queryOf(req);
    const afterRaw = params.get('after');
    let after;
    if (afterRaw !== null && afterRaw !== '') {
      after = Number(afterRaw);
      if (!Number.isSafeInteger(after) || after < 0) throw new HeadlessError(400, 'after must be a non-negative integer', 'invalid-after');
    }
    const waitRaw = params.get('wait');
    let waitMs = 0;
    if (waitRaw !== null && waitRaw !== '') {
      waitMs = Number(waitRaw);
      if (!Number.isFinite(waitMs) || waitMs < 0) throw new HeadlessError(400, 'wait must be a non-negative number of milliseconds', 'invalid-wait');
      if (waitMs > 30000) waitMs = 30000;
    }
    const limitRaw = params.get('limit');
    const limit = limitRaw === null || limitRaw === '' ? undefined : Number(limitRaw);
    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on?.('close', onClose);
    try {
      const data = await service.watchPoll({
        after, waitMs, limit,
        sessionId: params.get('sessionId') || undefined,
        signal: ac.signal,
      });
      sendJson(res, 200, data);
    } finally { res.off?.('close', onClose); }
  });

  route('/card', 'GET', async (req, res) => {
    const params = queryOf(req);
    const sessionId = params.get('sessionId') ?? '';
    const cardId = params.get('cardId') ?? undefined;
    const resume = ['1', 'true', 'yes'].includes((params.get('resume') ?? '').toLowerCase());
    const data = await service.show({ sessionId, cardId, resume });
    sendJson(res, 200, data);
  });

  route('/decide', 'POST', async (req, res, peer) => {
    const body = await bodyOf(req);
    const data = await service.decide({
      ...body,
      actor: actorOf(req, body),
      cardId: body.cardId ?? body.id,
      rev: body.rev ?? body.revision,
    }, { remote: remoteOf(req), principal: principalOf(peer) });
    sendJson(res, 200, data);
  });

  route('/task', ['GET', 'POST'], async (req, res, peer) => {
    if (req.method === 'GET') {
      const params = queryOf(req);
      const sessionId = params.get('sessionId') ?? '';
      const resume = ['1', 'true', 'yes'].includes((params.get('resume') ?? '').toLowerCase());
      sendJson(res, 200, await service.taskStatus({ sessionId, resume }));
      return;
    }
    const body = await bodyOf(req);
    sendJson(res, 200, await service.taskControl({
      ...body,
      actor: actorOf(req, body),
      rev: body.rev ?? body.revision,
    }, { remote: remoteOf(req), principal: principalOf(peer) }));
  });

  route('/create', 'POST', async (req, res, peer) => {
    const body = await bodyOf(req);
    sendJson(res, 200, await service.createSession({ ...body, actor: actorOf(req, body) },
      { remote: remoteOf(req), principal: principalOf(peer) }));
  });

  route('/message', 'POST', async (req, res, peer) => {
    const body = await bodyOf(req);
    sendJson(res, 200, await service.sendMessage({ ...body, actor: actorOf(req, body) },
      { remote: remoteOf(req), principal: principalOf(peer) }));
  });

  route('/group', 'GET', async (req, res) => {
    const params = queryOf(req);
    const sessionId = params.get('sessionId') ?? '';
    const resume = ['1', 'true', 'yes'].includes((params.get('resume') ?? '').toLowerCase());
    sendJson(res, 200, await service.groupStatus({ sessionId, resume }));
  });

  route('/audit', 'GET', async (req, res) => {
    const params = queryOf(req);
    const entries = await service.auditEntries({
      limit: params.get('limit') ?? 50,
      sessionId: params.get('sessionId') || undefined,
      cardId: params.get('cardId') || undefined,
    });
    sendJson(res, 200, { ok: true, entries });
  });

  return () => { for (const dispose of disposers) { try { dispose?.(); } catch { /* already gone */ } } };
}
