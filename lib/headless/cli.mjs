// CLI for Big Fat Fish: read waiting Deep PTC cards (full G/C/A), then confirm, revise,
// answer, apply/reject, press a button, dismiss, or inspect the audit log over HTTP.

import { HeadlessClientError, headlessRequest, resolveClientConfig } from './client.mjs';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const USAGE = [
  'deep-ptc-headless [--url URL] [--token TOKEN | --token-file PATH] <command> [options]',
  '',
  'Read:',
  '  health                         Show service and auto-confirm policy state',
  '  pending [--session SID]             List waiting cards',
  '  show --session SID [--card ID] [--resume]   Print the full card review text (G/C/A, questions, buttons)',
  '  audit [--limit N] [--session SID] [--card ID]  Read the audit log',
  '  task status --session SID [--resume]      Task state, progress, evidence and verdicts (alias: status)',
  '  group --session SID [--resume]            Deep Group state for the conversation',
  '  watch [--after N] [--wait MS] [--session SID] [--json]   Poll the pending-card event feed (long poll with --wait)',
  '  watch --follow [--cursor-file PATH] [--inbox PATH]  Follow new pending cards (deep-ptc-watch alias)',
  '',
  'Operate (--actor is required; every write is audited):',
  '  task pause  --session SID --actor WHO [--reason TEXT]',
  '  task resume --session SID --actor WHO [--rev N]',
  '  task cancel --session SID --actor WHO [--rev N]   Post the cancel adjustment card',
  '  create  --actor WHO [--cwd PATH] [--workspace ID] [--prompt TEXT | --prompt-file PATH]',
  '  message --session SID --actor WHO (--text TEXT | --text-file PATH) [--mode steer|queue]',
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
  '  approve|allow|once|skip  --session SID --actor WHO [--card ID] [--source ledger|group|host-approval|host-question]   Non-ledger sources/decisions',
  '',
  'Global options: --url, --token, --token-file, --json, --help',
  'Environment: DEEP_PTC_HEADLESS_URL, DEEP_PTC_HEADLESS_TOKEN, DEEP_PTC_HEADLESS_TOKEN_FILE, DEEP_PTC_ACTOR, DSH_HOME',
].join('\n');

const LIST_FLAGS = new Set(['item-note', 'skip', 'set', 'custom']);
const BOOLEAN_FLAGS = new Set(['json', 'resume', 'help', 'follow']);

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
  if (wantedCard && wantedRev !== undefined) return { sessionId, cardId: wantedCard, rev: wantedRev, source: flags.get('source') || 'ledger' };
  const data = await headlessRequest({ ...config, method: 'GET', path: '/deep-ptc/headless/card', query: { sessionId }, fetchImpl });
  const cards = data.cards ?? [];
  if (wantedCard) {
    const match = cards.find(card => card.cardId === wantedCard);
    if (match) return { sessionId, cardId: match.cardId, rev: wantedRev ?? match.rev, source: flags.get('source') || match.source || 'ledger' };
    const detail = await headlessRequest({ ...config, method: 'GET', path: '/deep-ptc/headless/card', query: { sessionId, cardId: wantedCard }, fetchImpl });
    if (!detail.card?.actionable) throw new Error('Card ' + wantedCard + ' is not waiting (' + (detail.card?.archivedReason ?? 'not actionable') + ')');
    return { sessionId, cardId: wantedCard, rev: wantedRev ?? detail.card.rev, source: flags.get('source') || detail.card.source || 'ledger' };
  }
  if (cards.length === 0) throw new Error('No waiting card in session ' + sessionId);
  if (cards.length > 1) {
    throw new Error('Multiple waiting cards; pass --card ID [--rev N]: ' + cards.map(card => card.cardId + '@' + card.rev).join(', '));
  }
  return { sessionId, cardId: cards[0].cardId, rev: wantedRev ?? cards[0].rev, source: flags.get('source') || cards[0].source || 'ledger' };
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
  lines.push('actor: ' + result.actor + ' · session: ' + result.sessionId + ' · card: ' + result.cardId + ' rev ' + result.rev + (result.source && result.source !== 'ledger' ? ' · source: ' + result.source : ''));
  if (result.card) lines.push('card state: ' + (result.card.phase ?? result.card.status ?? '') + ' (kind ' + result.card.kind + ')');
  if (result.task) lines.push('task state: ' + result.task.status + ' · current v' + (result.task.current ?? '-') + (result.task.draftRev ? ' · draft r' + result.task.draftRev : ''));
  if (result.audit?.entry) lines.push('audit: ' + result.audit.entry.id + ' -> ' + result.audit.path);
  stdout(lines.join('\n') + '\n');
}

function printCards(cards, flags, stdout) {
  if (flags.get('json')) { stdout(JSON.stringify({ ok: true, cards }, null, 2) + '\n'); return; }
  if (!cards.length) { stdout('No pending cards.\n'); return; }
  for (const card of cards) {
    const line = [card.sessionId, card.cardId + ' rev ' + card.rev, card.kind, card.title, 'task=' + (card.taskStatus ?? '-'), (card.source && card.source !== 'ledger' ? 'source=' + card.source : ''), (card.matrix?.dispositionLabel ?? ''), (card.featureEnabled === false ? 'featureEnabled=false' : '')].filter(Boolean).join(' · ');
    stdout(line + '\n');
  }
}

function printTaskStatus(data, flags, stdout) {
  if (flags.get('json')) { stdout(JSON.stringify(data, null, 2) + '\n'); return; }
  const task = data.task ?? {};
  const lines = [];
  lines.push('task: ' + (task.status ?? 'unknown') + ' · rev ' + (task.rev ?? '-') + ' · ' + (task.current != null ? 'v' + task.current : 'no version') + (task.title ? ' · ' + task.title : ''));
  const execution = data.execution ?? {};
  const bits = ['execution: ' + (execution.state ?? 'unknown')];
  if (execution.holdReason) bits.push('hold=' + execution.holdReason + (execution.holdSource ? ' (' + execution.holdSource + ')' : ''));
  if (execution.needsReconfirm) bits.push('needs reconfirm');
  if (execution.waitingCount) bits.push('waiting cards=' + execution.waitingCount);
  lines.push(bits.join(' · '));
  const progress = task.progress ?? {};
  lines.push('checks: ' + (progress.done ?? 0) + '/' + (progress.total ?? 0) + ' done'
    + (progress.open?.length ? ' · open ' + progress.open.join(' ') : '')
    + (task.readyToComplete ? ' · READY TO COMPLETE' : ''));
  for (const item of task.items ?? []) {
    const verdict = item.section === 'goal' || item.section === 'acceptance' ? (item.done ? 'PASS' : 'OPEN') : (item.done ? 'DONE' : '');
    lines.push('- ' + item.id + ' [' + item.section + ']' + (verdict ? ' ' + verdict : '') + (item.done?.evidence ? ' — ' + item.done.evidence : '') + (item.text ? ' :: ' + item.text : ''));
  }
  if (task.hold) lines.push('hold: ' + JSON.stringify(task.hold));
  if (task.closed) lines.push('closed: ' + JSON.stringify(task.closed));
  if (task.draft) lines.push('draft: r' + (task.draft.rev ?? '-') + ' · ' + task.draft.itemCount + ' item(s)' + (task.draft.requiresHostShutdown ? ' · requiresHostShutdown' : ''));
  if (data.cards?.length) lines.push('waiting cards: ' + data.cards.map(card => card.cardId + '@' + card.rev + ' ' + card.kind + (card.to ? ' to=' + card.to : '')).join(', '));
  stdout(lines.join('\n') + '\n');
}

function printTaskControl(result, flags, stdout) {
  if (flags.get('json')) { stdout(JSON.stringify(result, null, 2) + '\n'); return; }
  const lines = [];
  lines.push('OK: ' + (result.result?.text ?? result.op));
  lines.push('actor: ' + result.actor + ' · session: ' + result.sessionId + ' · op: ' + result.op + ' · rev: ' + (result.rev ?? '-'));
  if (result.task) lines.push('task: ' + result.task.status + ' · rev ' + result.task.rev + (result.task.hold ? ' · hold=' + (result.task.hold.reason ?? 'paused') + ' (' + (result.task.hold.source ?? '-') + ')' : ''));
  if (result.cards?.length) lines.push('waiting cards: ' + result.cards.map(card => card.cardId + '@' + card.rev + ' ' + card.kind + (card.to ? ' to=' + card.to : '')).join(', '));
  if (result.audit?.entry) lines.push('audit: ' + result.audit.entry.id + ' -> ' + result.audit.path);
  stdout(lines.join('\n') + '\n');
}

function printCreate(result, flags, stdout) {
  if (flags.get('json')) { stdout(JSON.stringify(result, null, 2) + '\n'); return; }
  const lines = [];
  lines.push('OK: created session ' + result.sessionId + ' (agentPreset ' + result.agentPreset + ')');
  lines.push('prompt: ' + (result.prompt ? 'accepted' : 'not sent') + (result.agent ? ' · agent=' + result.agent.status : ''));
  if (result.audit?.entry) lines.push('audit: ' + result.audit.entry.id + ' -> ' + result.audit.path);
  stdout(lines.join('\n') + '\n');
}

function printMessage(result, flags, stdout) {
  if (flags.get('json')) { stdout(JSON.stringify(result, null, 2) + '\n'); return; }
  const lines = [];
  lines.push('OK: message accepted (' + result.mode + ') · id ' + (result.messageId ?? '-'));
  lines.push('actor: ' + result.actor + ' · session: ' + result.sessionId + ' · waiting cards before=' + (result.cardsBefore?.length ?? 0) + ' after=' + (result.cardsAfter?.length ?? 0));
  if (result.task) lines.push('task: ' + result.task.status + (result.task.hold ? ' · hold' : ''));
  if (result.audit?.entry) lines.push('audit: ' + result.audit.entry.id + ' -> ' + result.audit.path);
  stdout(lines.join('\n') + '\n');
}

function printGroup(data, flags, stdout) {
  if (flags.get('json')) { stdout(JSON.stringify(data, null, 2) + '\n'); return; }
  const state = data.state ?? {};
  const members = Object.entries(state.members ?? {}).map(([id, member]) => id + '=' + (member?.status ?? (member?.awake ? 'awake' : 'idle')));
  const lines = [];
  lines.push('group: enabled=' + data.enabled + ' · members: ' + (members.join(', ') || '(none)')
    + ' · cards: ' + (state.cards?.length ?? 0) + ' · pendingAuth: ' + (state.pendingAuth ?? 0));
  if (state.team) lines.push('team: ' + JSON.stringify({ leader: state.team.leader ?? null, status: state.team.status ?? null, items: state.team.items?.length ?? null, requests: state.team.requests?.length ?? null }));
  if (state.execution) lines.push('execution: ' + JSON.stringify({ state: state.execution.state ?? null, reason: state.execution.reason ?? null }));
  stdout(lines.join('\n') + '\n');
}

async function runWatch(args, flags, config, stdout, fetchImpl) {
  const follow = flags.get('follow') === true;
  const isJson = flags.get('json') === true;
  const cursorFile = flags.get('cursor-file');
  const inbox = flags.get('inbox');
  const maxBatchesRaw = flags.get('max-batches');
  const maxBatches = maxBatchesRaw === undefined ? Infinity : Number(maxBatchesRaw);
  let after = flags.get('after');
  if (after !== undefined) {
    after = Number(after);
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('--after must be a non-negative integer');
  }
  if (cursorFile && existsSync(cursorFile)) {
    const saved = readFileSync(cursorFile, 'utf8').trim();
    if (saved !== '') {
      const n = Number(saved);
      if (Number.isSafeInteger(n) && n >= 0) after = n;
    }
  }
  const wait = flags.get('wait') !== undefined ? Number(flags.get('wait')) : (follow ? 25000 : 0);
  if (!Number.isFinite(wait) || wait < 0) throw new Error('--wait must be a non-negative number of milliseconds');
  let batch = 0;
  for (;;) {
    const query = { sessionId: sessionIdOf(flags) || undefined, wait, limit: flags.get('limit') || undefined };
    if (after !== undefined) query.after = after;
    const data = await headlessRequest({ ...config, method: 'GET', path: '/deep-ptc/headless/watch', query, timeoutMs: wait + 5000, fetchImpl });
    const events = data.events ?? [];
    if (data.cursor !== undefined) {
      after = data.cursor;
      if (cursorFile) { mkdirSync(dirname(cursorFile), { recursive: true, mode: 0o700 }); writeFileSync(cursorFile, String(after) + '\n', { mode: 0o600 }); }
    }
    if (isJson) {
      if (follow) stdout(events.map(event => JSON.stringify(event)).join('\n') + (events.length ? '\n' : ''));
      else stdout(JSON.stringify(data, null, 2) + '\n');
    } else if (events.length === 0) {
      if (!follow) stdout('No new pending-card events (cursor ' + data.cursor + ', latestSeq ' + data.latestSeq + ').\n');
    } else {
      for (const event of events) {
        stdout('[' + event.seq + '] ' + event.type + ' ' + event.sessionId + ' ' + event.cardId + '@' + event.rev + ' ' + event.kind + ' ' + event.title + '\n');
        if (event.reviewText) stdout(event.reviewText + '\n');
        stdout('\n');
      }
    }
    if (inbox && events.length > 0) {
      mkdirSync(dirname(inbox), { recursive: true, mode: 0o700 });
      for (const event of events) appendFileSync(inbox, JSON.stringify({ ...event, receivedAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
    }
    batch += 1;
    if (!follow || batch >= maxBatches) break;
  }
  return 0;
}

export async function runCli(argv, io = {}) {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? (text => process.stdout.write(text));
  const stderr = io.stderr ?? (text => process.stderr.write(text));
  const fetchImpl = io.fetchImpl;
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
    let taskAction = null;
    if (command === 'task') {
      taskAction = args.positional.shift() ?? '';
      if (!['status', 'pause', 'resume', 'cancel'].includes(taskAction)) {
        throw new Error('unknown task action: ' + (taskAction || '(missing)') + ' (use status, pause, resume or cancel)');
      }
    } else if (['status', 'pause', 'resume', 'cancel'].includes(command)) {
      taskAction = command;
    }
    if (command === 'health') {
      const data = await headlessRequest({ ...config, method: 'GET', path: '/deep-ptc/headless/health', fetchImpl });
      if (isJson) { stdout(JSON.stringify(data, null, 2) + '\n'); return 0; }
      stdout('service: ' + data.service + '\n');
      stdout('autoConfirm: enabled=' + data.autoConfirm.enabled + ' active=' + data.autoConfirm.active + ' reason=' + data.autoConfirm.reason + ' whitelist=' + data.autoConfirm.whitelistCount + ' autoAnswer=' + data.autoConfirm.autoAnswerCount + '\n');
      stdout('token source: ' + data.token.source + ' · audit: ' + data.auditLog + ' · policy: ' + (data.policyFile ?? '(none)') + '\n');
      return 0;
    }
    if (command === 'watch') return await runWatch(args, flags, config, stdout, fetchImpl);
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
    if (taskAction === 'status') {
      const sessionId = sessionIdOf(flags);
      if (!sessionId) throw new Error('--session SID is required');
      const data = await headlessRequest({ ...config, method: 'GET', path: '/deep-ptc/headless/task', query: { sessionId, resume: flags.get('resume') ? 1 : undefined }, fetchImpl });
      printTaskStatus(data, flags, stdout);
      return 0;
    }
    if (taskAction !== null) {
      const actor = actorOf(flags, env);
      const sessionId = sessionIdOf(flags);
      if (!sessionId) throw new Error('--session SID is required');
      const body = { sessionId, op: taskAction, actor };
      if (taskAction !== 'pause') {
        const rev = parseRev(flags);
        if (rev !== undefined) body.rev = rev;
      } else if (flags.get('reason')) body.reason = flags.get('reason');
      if (flags.get('comment')) body.comment = flags.get('comment');
      const result = await headlessRequest({ ...config, method: 'POST', path: '/deep-ptc/headless/task', body, fetchImpl });
      printTaskControl(result, flags, stdout);
      return 0;
    }
    if (command === 'create') {
      const actor = actorOf(flags, env);
      const body = { actor };
      if (flags.get('cwd')) body.cwd = flags.get('cwd');
      if (flags.get('workspace')) body.workspaceId = flags.get('workspace');
      const promptFile = flags.get('prompt-file');
      const prompt = promptFile ? readFileSync(promptFile, 'utf8') : flags.get('prompt');
      if (prompt !== undefined && String(prompt).trim() !== '') body.prompt = String(prompt);
      const result = await headlessRequest({ ...config, method: 'POST', path: '/deep-ptc/headless/create', body, fetchImpl });
      printCreate(result, flags, stdout);
      return 0;
    }
    if (command === 'message' || command === 'steer') {
      const actor = actorOf(flags, env);
      const sessionId = sessionIdOf(flags);
      if (!sessionId) throw new Error('--session SID is required');
      const textFile = flags.get('text-file');
      const text = textFile ? readFileSync(textFile, 'utf8') : flags.get('text');
      if (text === undefined || String(text).trim() === '') throw new Error('message needs --text TEXT or --text-file PATH');
      const mode = flags.get('mode') ?? 'steer';
      if (!['steer', 'queue'].includes(mode)) throw new Error('--mode must be steer or queue');
      const body = { sessionId, actor, text: String(text), mode };
      if (flags.get('summary')) body.summary = flags.get('summary');
      if (flags.get('comment')) body.comment = flags.get('comment');
      const result = await headlessRequest({ ...config, method: 'POST', path: '/deep-ptc/headless/message', body, fetchImpl });
      printMessage(result, flags, stdout);
      return 0;
    }
    if (command === 'group' || command === 'group-status') {
      const sessionId = sessionIdOf(flags);
      if (!sessionId) throw new Error('--session SID is required');
      const data = await headlessRequest({ ...config, method: 'GET', path: '/deep-ptc/headless/group', query: { sessionId, resume: flags.get('resume') ? 1 : undefined }, fetchImpl });
      printGroup(data, flags, stdout);
      return 0;
    }
    const decisionCommands = new Set(['confirm', 'revise', 'answer', 'apply', 'reject', 'start', 'act', 'dismiss', 'approve', 'allow', 'once', 'skip']);
    if (!decisionCommands.has(command)) throw new Error('unknown command: ' + command + ' (try --help)');
    const actor = actorOf(flags, env);
    const target = await resolveTarget(config, flags, fetchImpl, stdout);
    const body = { sessionId: target.sessionId, cardId: target.cardId, rev: target.rev, decision: command, actor };
    const explicitSource = flags.get('source') || target.source || 'ledger';
    if (explicitSource !== 'ledger') body.source = explicitSource;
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
      if (answers === null || typeof answers !== 'object') throw new Error('--answers must be a JSON object or array');
      if (Array.isArray(answers)) {
        if ((args.lists.get('set')?.length ?? 0) || (args.lists.get('custom')?.length ?? 0)) throw new Error('--set/--custom cannot combine with an array --answers');
      } else {
        for (const entry of args.lists.get('set') ?? []) {
          const [id, raw] = splitAssignment(entry, 'set');
          answers[id] = raw.includes(',') ? raw.split(',').map(part => part.trim()).filter(Boolean) : raw;
        }
        for (const entry of args.lists.get('custom') ?? []) {
          const [id, text] = splitAssignment(entry, 'custom');
          answers[id] = { custom: text };
        }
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
