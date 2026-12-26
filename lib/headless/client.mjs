// Minimal HTTP client and option resolution for the headless card API.
// No dependencies beyond Node built-ins so Big Fat Fish can call it from anywhere.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';

export class HeadlessClientError extends Error {
  constructor(status, message, data) {
    super(message);
    this.name = 'HeadlessClientError';
    this.status = status;
    this.data = data;
  }
}

function dshHomeOf(env) {
  return typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== '' ? env.DSH_HOME.trim() : join(homedir(), '.dsh');
}

export function resolveClientConfig({ env = process.env, url, token, tokenFile, dshHome = dshHomeOf(env) } = {}) {
  const baseUrl = String(url || env.DEEP_PTC_HEADLESS_URL || 'http://172.27.0.2:56870').replace(/\/+$/u, '');
  const tokenPath = tokenFile || env.DEEP_PTC_HEADLESS_TOKEN_FILE || join(dshHome, 'deep-ptc-headless.token');
  let resolvedToken = typeof token === 'string' && token.trim() !== '' ? token.trim() : '';
  if (resolvedToken === '' && typeof env.DEEP_PTC_HEADLESS_TOKEN === 'string' && env.DEEP_PTC_HEADLESS_TOKEN.trim() !== '') resolvedToken = env.DEEP_PTC_HEADLESS_TOKEN.trim();
  if (resolvedToken === '' && existsSync(tokenPath)) {
    try { resolvedToken = readFileSync(tokenPath, 'utf8').trim(); } catch { resolvedToken = ''; }
  }
  if (resolvedToken === '') {
    throw new HeadlessClientError(0, 'headless token not found; pass --token, set DEEP_PTC_HEADLESS_TOKEN, or let the plugin create ' + tokenPath, null);
  }
  return { baseUrl, token: resolvedToken, tokenFile: tokenPath };
}

function nodeFetch(url, init = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === 'https:' ? https : http;
    const agent = target.protocol === 'https:' ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false });
    const request = transport.request(target, { method: init.method ?? 'GET', headers: init.headers ?? {}, agent }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const status = response.statusCode ?? 0;
        resolve({ ok: status >= 200 && status < 300, status, text: async () => text });
      });
    });
    request.setTimeout(typeof init.timeoutMs === 'number' && init.timeoutMs > 0 ? init.timeoutMs : 15000, () => request.destroy(new Error('request timeout')));
    request.on('error', reject);
    if (init.body !== undefined) request.write(init.body);
    request.end();
  });
}

export async function headlessRequest({ baseUrl, token, method = 'GET', path, query, body, timeoutMs, fetchImpl = nodeFetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new HeadlessClientError(0, 'fetch is unavailable in this Node runtime', null);
  const url = new URL(String(baseUrl).replace(/\/+$/u, '') + path);
  if (query && typeof query === 'object') {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }
  }
  const headers = { Accept: 'application/json', Authorization: 'Bearer ' + token };
  const init = { method, headers };
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) init.timeoutMs = timeoutMs;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let response;
  try { response = await fetchImpl(url.toString(), init); } catch (error) {
    throw new HeadlessClientError(0, 'request failed: ' + (error?.message ?? error), null);
  }
  const text = await response.text();
  let data = null;
  if (text.trim() !== '') { try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 1000) }; } }
  if (!response.ok) {
    const message = data?.error || data?.message || ('HTTP ' + response.status);
    throw new HeadlessClientError(response.status, message, data);
  }
  return data;
}
