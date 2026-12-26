// CLI for Big Fat Fish: read waiting Deep PTC cards (full G/C/A), then confirm, revise,
// answer, apply/reject, press a button, dismiss, or inspect the audit log over HTTP.

import { HeadlessClientError, headlessRequest, resolveClientConfig } from './client.mjs';

const USAGE = [
  'deep-ptc-headless [--url URL] [--token TOKEN | --token-file PATH] <command> [options]',
  '',
  'Read:',
  '  health                         Show service and auto-confirm policy state',
  '  pending [--session SID]             List waiting cards',
  '  show --session SID [--card ID] [--resume]   Print the full card review text (G/C/A, questions, buttons)',
  '  audit [--limit N] [--session SID] [--card ID]  Read the audit log',
  '',
  'Decide (--actor is required; --card/--rev default to the sole waiting card):',
  '  confirm  --session SID --actor WHO [--card ID] [--rev N] [--comment TEXT]',
  '  revise   --session SID --actor WHO (--note TEXT | --item-note ID=TEXT ...)',
  '  answer   --session SID --actor WHO (--answers JSON | --set QID=VALUE ... | --custom QID=TEXT ...)',
  '  apply    --session SID --actor WHO [--skip r2 ...] [--note TEXT]',
  '  reject   --session SID --actor WHO [--note TEXT]',
  '  start    --session SID --actor WHO [--quota N]',
  '  act      --session SID --actor WHO --key BUTTON [--values JSON]',
  '  dismiss  --session SID --actor WHO [--said TEXT]',
  '',
  'Global options: --url, --token, --token-file, --json, --help',
  'Environment: DEEP_PTC_HEADLESS_URL, DEEP_PTC_HEADLESS_TOKEN, DEEP_PTC_HEADLESS_TOKEN_FILE, DEEP_PTC_ACTOR, DSH_HOME',
].join('\n');

const LIST_FLAGS = new Set(['item-note', 'skip', 'set', 'custom']);
const BOOLEAN_FLAGS = new Set(['json', 'resume', 'help']);

function parseArgs(argv) {
  const flags = new Map();
  const lists = new Map();
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') { flags.set('help', true); continue; }
    if (arg.startsWith('--')) {
      let name = arg.slice(2);
      let value;
      const equals = name.indexOf('=');
      if (equals >= 0) { value = name.slice(equals + 1); name = name.slice(0, equals); }
      if (BOOLEAN_FLAGS.has(name)) { flags.set(name, true); continue; }
      if (value === undefined) {
        index += 1;
        value = argv[index];
        if (value === undefined) throw new Error('missing value for --' + name);
      }
      if (LIST_FLAGS.has(name)) {
        const list = lists.get(name) ?? [];
        list.push(value);
        lists.set(name, list);
      } else {
        flags.set(name, value);
      }
      continue;
    }
    positional.push(arg);
  }
  return { command: positional.shift() ?? '', positional, flags, lists };
}

function sessionIdOf(flags) {
  return flags.get('session') || flags.get('sid') || flags.get('session') || '';
}

function parseJsonFlag(flags, name) {
  const raw = flags.get(name);
  if (raw === undefined) return undefined;
  try { return JSON.parse(raw); } catch { throw new Error('--' + name + ' must be valid JSON'); }
}

function splitAssignment(text, flag) {
  const index = text.indexOf('=');
  if (index <= 0) throw new Error('--' + flag + ' expects ID=TEXT');
  return [text.slice(0, index), text.slice(index + 1)];
}

function parseRev(flags) {
  const raw = flags.get('rev');
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('--rev must be a positive integer');
  return value;
}

async function resolveTarget(config, flags, fetchImpl, stdout) {
  const sessionId = sessionIdOf(flags);
  if (!sessionId) throw new Error('--session SID is required');
  const wantedCard = flags.get('card');
  const wantedRev = parseRev(flags);
  if (wantedCard && wantedRev !== undefined) return { sessionId, cardId: wantedCard, rev: wantedRev };
  const data = await headlessRequest({ ...config, method: 'GET', path: '/deep-ptc/headless/card', query: { sessionId }, fetchImpl });
  const cards = data.cards ?? [];
  if (wantedCard) {
    const match = cards.find(card => card.cardId === wantedCard);
    if (match) return { sessionId, cardId: match.cardId, rev: wantedRev ?? match.rev };
    const detail = await headlessRequest({ ...config, method: 'GET', path: '/deep-ptc/headless/card', query: { sessionId, cardId: wantedCard }, fetchImpl });
    if (!detail.card?.actionable) throw new Error('Card ' + wantedCard + ' is not waiting (' + (detail.card?.archivedReason ?? 'not actionable') + ')');
    return { sessionId, cardId: wantedCard, rev: wantedRev ?? detail.card.rev };
  }
  if (cards.length === 0) throw new Error('No waiting card in session ' + sessionId);
  if (cards.length > 1) {
    throw new Error('Multiple waiting cards; pass --card ID [--rev N]: ' + cards.map(card => card.cardId + '@' + card.rev).join(', '));
  }
  return { sessionId, cardId: cards[0].cardId, rev: wantedRev ?? cards[0].rev };
}

function actorOf(flags, env) {
  const actor = String(flags.get('actor') || env.DEEP_PTC_ACTOR || '').trim();
  if (actor === '') throw new Error('--actor WHO is required (or set DEEP_PTC_ACTOR)');
  return actor;
}

function printDecision(result, flags, stdout) {
  if (flags.get('json')) { stdout(JSON.stringify(result, null, 2) + '\n'); return; }
  const lines = [];
  lines.push('OK: ' + (result.result?.text ?? result.decision));
  lines.push('actor: ' + result.actor + ' · session: ' + result.sessionId + ' · card: ' + result.cardId + ' rev ' + result.rev);
  if (result.card) lines.push('card state: ' + result.card.phase + ' (kind ' + result.card.kind + ')');
  if (result.task) lines.push('task state: ' + result.task.status + ' · current v' + (result.task.current ?? '-') + (result.task.draftRev ? ' · draft r' + result.task.draftRev : ''));
  if (result.audit?.entry) lines.push('audit: ' + result.audit.entry.id + ' -> ' + result.audit.path);
  stdout(lines.join('\n') + '\n');
}

function printCards(cards, flags, stdout) {
  if (flags.get('json')) { stdout(JSON.stringify({ ok: true, cards }, null, 2) + '\n'); return; }
  if (!cards.length) { stdout('No pending cards.\n'); return; }
  for (const card of cards) {
    const line = [card.sessionId, card.cardId + ' rev ' + card.rev, card.kind, card.title, 'task=' + (card.taskStatus ?? '-')].join(' · ');
    stdout(line + '\n');
  }
}

export async function runCli(argv, io = {}) {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? (text => process.stdout.write(text));
  const stderr = io.stderr ?? (text => process.stderr.write(text));
  const fetchImpl = io.fetchImpl ?? globalThis.fetch;
  let args;
  try { args = parseArgs(argv); } catch (error) {
    stderr('Error: ' + error.message + '\n');
    return 2;
  }
  if (args.flags.get('help') || args.command === '' || args.command === 'help') {
    stdout(USAGE + '\n');
    return args.flags.get('help') || args.command === 'help' ? 0 : 2;
  }
  let config;
  try {
    config = resolveClientConfig({
      env,
      url: args.flags.get('url'),
      token: args.flags.get('token'),
      tokenFile: args.flags.get('token-file'),
    });
  } catch (error) {
    stderr('Error: ' + error.message + '\n');
    return 2;
  }
  const flags = args.flags;
  const command = args.command;
  const isJson = flags.get('json') === true;
  try {
    if (command === 'health') {
      const data = await headlessRequest({ ...config, method: 'GET', path: '/deep-ptc/headless/health', fetchImpl });
      if (isJson) { stdout(JSON.stringify(data, null, 2) + '\n'); return 0; }
      stdout('service: ' + data.service + '\n');
      stdout('autoConfirm: enabled=' + data.autoConfirm.enabled + ' active=' + data.autoConfirm.active + ' reason=' + data.autoConfirm.reason + ' whitelist=' + data.autoConfirm.whitelistCount + ' autoAnswer=' + data.autoConfirm.autoAnswerCount + '\n');
      stdout('token source: ' + data.token.source + ' · audit: ' + data.auditLog + ' · policy: ' + (data.policyFile ?? '(none)') + '\n');
      return 0;
    }
    if (command === 'pending') {
      const sessionId = sessionIdOf(flags);
      const data = await headlessRequest({ ...config, method: 'GET', path: '/deep-ptc/headless/pending', query: { sessionId: sessionId || undefined }, fetchImpl });
      printCards(data.cards ?? [], flags, stdout);
      return 0;
    }
    if (command === 'show') {
      const sessionId = sessionIdOf(flags);
      if (!sessionId) throw new Error('--session SID is required');
      const cardId = flags.get('card');
      const data = await headlessRequest({ ...config, method: 'GET', path: '/deep-ptc/headless/card', query: { sessionId, cardId: cardId || undefined, resume: flags.get('resume') ? 1 : undefined }, fetchImpl });
      if (isJson) { stdout(JSON.stringify(data, null, 2) + '\n'); return 0; }
      if (data.card) { stdout(data.card.reviewText + '\n'); return 0; }
      const cards = data.cards ?? [];
      if (!cards.length) { stdout('No waiting cards in session ' + sessionId + '.\n'); return 0; }
      cards.forEach((card, index) => {
        if (index > 0) stdout('\n' + '-'.repeat(72) + '\n\n');
        stdout(card.reviewText + '\n');
      });
      return 0;
    }
    if (command === 'audit') {
      const limit = flags.get('limit') ?? 50;
      const data = await headlessRequest({ ...config, method: 'GET', path: '/deep-ptc/headless/audit', query: { limit, sessionId: sessionIdOf(flags) || undefined, cardId: flags.get('card') || undefined }, fetchImpl });
      if (isJson) { stdout(JSON.stringify(data, null, 2) + '\n'); return 0; }
      const entries = data.entries ?? [];
      if (!entries.length) { stdout('No audit entries.\n'); return 0; }
      for (const entry of entries) {
        stdout([entry.time, 'actor=' + entry.actor + ' (' + (entry.actorSource ?? 'request') + ')', entry.sessionId, entry.cardId + '@' + entry.rev, entry.decision ?? entry.event, '-> ' + entry.outcome, entry.policyRule ? 'rule=' + entry.policyRule : '', entry.error ? 'error=' + entry.error : ''].filter(Boolean).join(' · ') + '\n');
      }
      return 0;
    }
    const decisionCommands = new Set(['confirm', 'revise', 'answer', 'apply', 'reject', 'start', 'act', 'dismiss']);
    if (!decisionCommands.has(command)) throw new Error('unknown command: ' + command + ' (try --help)');
    const actor = actorOf(flags, env);
    const target = await resolveTarget(config, flags, fetchImpl, stdout);
    const body = { sessionId: target.sessionId, cardId: target.cardId, rev: target.rev, decision: command, actor };
    const comment = flags.get('comment');
    if (comment) body.comment = comment;
    if (command === 'revise') {
      const note = flags.get('note');
      const notes = {};
      for (const entry of args.lists.get('item-note') ?? []) {
        const [id, text] = splitAssignment(entry, 'item-note');
        notes[id] = text;
      }
      if (note) body.note = note;
      if (Object.keys(notes).length) body.notes = notes;
      if (!note && !Object.keys(notes).length) throw new Error('revise needs --note TEXT or --item-note ID=TEXT');
    } else if (command === 'answer') {
      let answers = parseJsonFlag(flags, 'answers');
      if (answers === undefined) answers = {};
      if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) throw new Error('--answers must be a JSON object');
      for (const entry of args.lists.get('set') ?? []) {
        const [id, raw] = splitAssignment(entry, 'set');
        answers[id] = raw.includes(',') ? raw.split(',').map(part => part.trim()).filter(Boolean) : raw;
      }
      for (const entry of args.lists.get('custom') ?? []) {
        const [id, text] = splitAssignment(entry, 'custom');
        answers[id] = { custom: text };
      }
      if (Object.keys(answers).length === 0) throw new Error('answer needs --answers JSON or --set QID=VALUE');
      body.answers = answers;
    } else if (command === 'apply') {
      const skip = (args.lists.get('skip') ?? []).flatMap(entry => entry.split(',')).map(part => part.trim()).filter(Boolean);
      if (skip.length) body.skip = skip;
      if (flags.get('note')) body.note = flags.get('note');
    } else if (command === 'reject') {
      if (flags.get('note')) body.note = flags.get('note');
    } else if (command === 'start') {
      if (flags.get('quota') !== undefined) {
        const quota = Number(flags.get('quota'));
        if (!Number.isSafeInteger(quota) || quota < 0) throw new Error('--quota must be a non-negative integer');
        body.quota = quota;
      }
    } else if (command === 'act') {
      const key = flags.get('key');
      if (!key) throw new Error('act needs --key BUTTON');
      body.key = key;
      const values = parseJsonFlag(flags, 'values');
      if (values !== undefined) {
        if (values === null || typeof values !== 'object' || Array.isArray(values)) throw new Error('--values must be a JSON object');
        body.values = values;
      }
    } else if (command === 'dismiss') {
      if (flags.get('said')) body.said = flags.get('said');
    }
    const result = await headlessRequest({ ...config, method: 'POST', path: '/deep-ptc/headless/decide', body, fetchImpl });
    printDecision(result, flags, stdout);
    return 0;
  } catch (error) {
    if (error instanceof HeadlessClientError) {
      stderr('Error (HTTP ' + error.status + '): ' + error.message + '\n');
      if (error.data?.currentRev) stderr('Hint: current revision is ' + error.data.currentRev + '; re-read the card with show.\n');
      return 1;
    }
    stderr('Error: ' + (error?.message ?? error) + '\n');
    return 2;
  }
}
