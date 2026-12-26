// Headless review rendering: turn a stored card version into the full text a reviewer
// (Big Fat Fish or a script) reads before confirming, revising, or answering it.
// Pure: no host service, no I/O.

import { createHash } from 'node:crypto';
import { TASK_ADJUST, TASK_ASK, TASK_CONFIRM } from '../tasks/task-bodies.mjs';
import { QUESTION_KIND } from '../cards/card-questions.mjs';
import { CARD_KIND } from '../interaction/bodies.mjs';
import { SLEEP_CONFIRM } from '../sleep/sleep-body.mjs';

const SECTION_TITLES = { goal: 'Goals (G)', constraint: 'Constraints (C)', acceptance: 'Acceptance (A)', context: 'Context (K)' };
const SECTION_ORDER = ['goal', 'constraint', 'acceptance', 'context'];

function quoted(value) {
  return '«' + String(value ?? '').replace(/\s+/gu, ' ').trim() + '»';
}

function copyItem(item) {
  const row = { id: item.id, section: item.section, text: item.text };
  if (item.quote) row.quote = item.quote;
  if (item.inferred === true) row.inferred = true;
  if (item.status) row.status = item.status;
  if (item.from) row.from = item.from;
  return row;
}

function copyQuestion(question) {
  const row = { id: question.id, prompt: question.prompt, type: question.type };
  if (question.group) row.group = question.group;
  if (question.options) {
    row.options = question.options.map(option => {
      const out = { value: option.value, label: option.label };
      if (option.hint) out.hint = option.hint;
      if (option.effect) out.effect = option.effect;
      return out;
    });
  }
  if (question.recommended !== undefined) row.recommended = question.recommended;
  if (question.optional === true) row.optional = true;
  if (question.placeholder) row.placeholder = question.placeholder;
  return row;
}

function copyRow(row) {
  const out = { key: row.key, op: row.op };
  if (row.id) out.id = row.id;
  if (row.section) out.section = row.section;
  if (row.before) out.before = row.before;
  if (row.after) out.after = row.after;
  if (row.because) out.because = row.because;
  return out;
}

function copyAction(action) {
  const out = { id: action.id };
  if (action.label) out.label = action.label;
  if (action.style) out.style = action.style;
  if (action.reply !== undefined) out.reply = action.reply;
  if (action.effect) out.effect = action.effect;
  if (action.run) {
    out.run = {};
    if (action.run.command) out.run.command = action.run.command;
    if (action.run.schedules) out.run.schedules = action.run.schedules.slice();
  }
  return out;
}

function copyBlocks(blocks) {
  if (!Array.isArray(blocks)) return undefined;
  return JSON.parse(JSON.stringify(blocks));
}

/** The reviewable, JSON-safe content of one stored card version. */
export function cardSnapshot(card) {
  const out = {
    id: card.id,
    rev: card.rev,
    kind: card.kind,
    title: card.title,
    phase: card.phase,
  };
  if (card.to === 'parent') out.to = 'parent';
  if (card.subtitle) out.subtitle = card.subtitle;
  if (card.mode) out.mode = card.mode;
  if (card.draft !== undefined) out.draft = card.draft;
  if (card.base !== undefined) out.base = card.base;
  if (card.task !== undefined) out.task = card.task;
  if (card.note) out.note = card.note;
  if (card.reason) out.reason = card.reason;
  if (card.blocked === true) out.blocked = true;
  if (card.requiresHostShutdown === true) out.requiresHostShutdown = true;
  if (card.coordinator) out.coordinator = card.coordinator;
  if (card.leaderRev !== undefined) out.leaderRev = card.leaderRev;
  if (card.review) out.review = card.review;
  if (card.author) out.author = card.author;
  if (card.sleep === true) out.sleep = true;
  if (card.sleepObjective) out.sleepObjective = card.sleepObjective;
  if (card.sleepRounds !== undefined) out.sleepRounds = card.sleepRounds;
  if (card.rounds !== undefined) out.rounds = card.rounds;
  if (card.quota !== undefined) out.quota = card.quota;
  if (card.briefing === true) out.briefing = true;
  if (card.series) out.series = card.series;
  if (card.seriesIndex !== undefined) out.seriesIndex = card.seriesIndex;
  if (card.seriesTotal !== undefined) out.seriesTotal = card.seriesTotal;
  if (Array.isArray(card.items)) out.items = card.items.map(copyItem);
  if (Array.isArray(card.questions)) out.questions = card.questions.map(copyQuestion);
  if (Array.isArray(card.rows)) out.rows = card.rows.map(copyRow);
  if (Array.isArray(card.summary)) out.summary = card.summary.map(row => ({ label: row.label, value: row.value }));
  if (Array.isArray(card.actions)) out.actions = card.actions.map(copyAction);
  const blocks = copyBlocks(card.blocks);
  if (blocks && blocks.length) out.blocks = blocks;
  return out;
}

/** Stable digest of what the reviewer saw; recorded in the audit log. */
export function cardDigest(snapshot) {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

function itemBasis(item) {
  if (item.inferred === true) return 'inferred';
  if (item.from) return 'user ' + item.from;
  return 'user';
}

function itemLines(items) {
  const lines = [];
  const known = new Set(SECTION_ORDER);
  for (const section of SECTION_ORDER) {
    const rows = items.filter(item => item.section === section);
    if (!rows.length) continue;
    lines.push('## ' + (SECTION_TITLES[section] ?? section));
    for (const item of rows) {
      let line = '- ' + item.id + ' [' + itemBasis(item) + '] ' + item.text;
      if (item.status) line += ' [' + item.status + ']';
      lines.push(line);
      if (item.quote && item.quote !== item.text) lines.push('    quote: ' + quoted(item.quote));
    }
    lines.push('');
  }
  const other = items.filter(item => !known.has(item.section));
  if (other.length) {
    lines.push('## Other items');
    for (const item of other) lines.push('- ' + item.id + ' [' + item.section + '] ' + item.text);
    lines.push('');
  }
  return lines;
}

function questionLines(questions, withGroup) {
  const lines = [];
  for (const question of questions) {
    const meta = [question.type];
    if (withGroup && question.group) meta.unshift('group: ' + question.group);
    if (question.optional === true) meta.push('optional');
    lines.push('- ' + question.id + ' (' + meta.join(', ') + '): ' + question.prompt);
    if (question.options) {
      const recommended = Array.isArray(question.recommended) ? question.recommended : question.recommended === undefined ? [] : [question.recommended];
      for (const option of question.options) {
        const tags = [];
        if (recommended.includes(option.value)) tags.push('recommended');
        if (option.effect === 'pause') tags.push('pause');
        lines.push('    - ' + option.value + ' ' + quoted(option.label) + (tags.length ? ' [' + tags.join(', ') + ']' : '') + (option.hint ? ' — ' + option.hint : ''));
      }
    }
    if (question.placeholder) lines.push('    placeholder: ' + question.placeholder);
  }
  return lines;
}

function adjustLines(rows) {
  const lines = [];
  for (const row of rows) {
    let line = '- ' + row.key + ' ' + row.op;
    if (row.id) line += ' ' + row.id;
    if (row.section) line += ' section=' + row.section;
    if (row.op === 'edit') line += ': ' + quoted(row.before) + ' → ' + quoted(row.after);
    else if (row.op === 'add') line += ': ' + quoted(row.after);
    else if (row.op === 'remove') line += ': ' + quoted(row.before);
    else if (row.op === 'drop') line += ': drop the whole task';
    if (row.because) line += ' (because: ' + row.because + ')';
    lines.push(line);
  }
  return lines;
}

function blockLines(blocks) {
  const lines = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') { lines.push(String(block)); continue; }
    const title = block.title ? ' (' + block.title + ')' : '';
    if (block.type === 'text' || block.type === 'callout') { lines.push(block.text ?? ''); continue; }
    if (block.type === 'rows' || block.type === 'stats') {
      for (const item of block.items ?? []) lines.push('- ' + item.label + ': ' + item.value + (item.delta ? ' (' + item.delta + ')' : ''));
      continue;
    }
    if (block.type === 'table') {
      lines.push((block.columns ?? []).join(' | '));
      for (const row of block.rows ?? []) lines.push(row.join(' | '));
      continue;
    }
    if (block.type === 'bars' || block.type === 'donut' || block.type === 'progress' || block.type === 'steps' || block.type === 'tags') {
      lines.push(block.type + title + ':');
      for (const item of block.items ?? []) lines.push('- ' + (item.label ?? '') + (item.value !== undefined ? ': ' + item.value : '') + (item.state ? ' [' + item.state + ']' : '') + (item.tone ? ' (' + item.tone + ')' : ''));
      continue;
    }
    if (block.type === 'line') { lines.push('line' + title + ': ' + JSON.stringify(block.points ?? [])); continue; }
    if (block.type === 'choice') {
      lines.push('choice ' + (block.name ?? '') + (block.label ? ' — ' + block.label : '') + (block.multiple ? ' [multiple]' : '') + ':');
      for (const option of block.options ?? []) lines.push('    - ' + option.value + ' ' + quoted(option.label) + (option.hint ? ' — ' + option.hint : ''));
      continue;
    }
    if (block.type === 'field') {
      lines.push('field ' + (block.name ?? '') + (block.label ? ' — ' + block.label : '') + ' (' + (block.kind ?? 'text') + ')');
      continue;
    }
    lines.push(JSON.stringify(block));
  }
  return lines;
}

function actionLines(actions) {
  const lines = [];
  for (const action of actions) {
    const parts = ['- [' + action.id + '] ' + (action.label ?? action.id)];
    if (action.style) parts.push('style=' + action.style);
    if (action.reply !== undefined) parts.push('reply=' + (typeof action.reply === 'string' ? quoted(action.reply) : 'yes'));
    if (action.effect === 'pause') parts.push('effect=pause');
    if (action.run?.command) parts.push('run=' + action.run.command);
    if (action.run?.schedules?.length) parts.push('schedules=' + action.run.schedules.join(','));
    lines.push(parts.join('  '));
  }
  return lines;
}

function taskLine(task) {
  if (!task || typeof task !== 'object') return null;
  const bits = ['Task state: ' + (task.status ?? 'unknown')];
  if (task.current !== null && task.current !== undefined) bits.push('current v' + task.current);
  else bits.push('current none');
  if (task.draftRev !== null && task.draftRev !== undefined) bits.push('draft r' + task.draftRev);
  if (task.requiresHostShutdown === true) bits.push('requiresHostShutdown');
  if (task.hold) bits.push('hold=' + (task.hold.reason ?? 'paused'));
  return bits.join(' · ');
}

/** Full human review text. Never truncates task items: G/C/A are all present. */
export function cardReviewText(card, meta = {}) {
  const sessionId = meta.sessionId ?? null;
  const lines = [];
  lines.push('# ' + (card.title ?? card.id));
  const header = ['card: ' + card.id, 'rev: ' + card.rev, 'kind: ' + card.kind];
  if (card.to === 'parent') header.push('to: parent (subagent question)');
  if (card.mode) header.push('mode: ' + card.mode);
  if (card.draft !== undefined) header.push('draft: ' + card.draft);
  if (card.base !== undefined) header.push('base: ' + card.base);
  if (card.task !== undefined) header.push('task: v' + card.task);
  lines.push(header.join(' · '));
  const statusBits = [];
  if (sessionId) statusBits.push('session: ' + sessionId);
  if (meta.agentStatus) statusBits.push('agent: ' + meta.agentStatus);
  if (meta.actionable === true) statusBits.push('status: WAITING FOR REVIEW');
  else if (meta.archivedReason) statusBits.push('status: NOT ACTIONABLE (' + meta.archivedReason + ')');
  else if (meta.actionable === false) statusBits.push('status: NOT WAITING');
  if (statusBits.length) lines.push(statusBits.join(' · '));
  const taskInfo = taskLine(meta.task);
  if (taskInfo) lines.push(taskInfo);
  if (card.subtitle) lines.push('Subtitle: ' + card.subtitle);
  if (card.note) lines.push('Note: ' + card.note);
  if (card.reason) lines.push('Reason: ' + card.reason);
  if (card.requiresHostShutdown === true) lines.push('WARNING: requiresHostShutdown — only revision is allowed, never confirm.');
  if (card.blocked === true) lines.push('Flagged: blocked');
  lines.push('');

  if (card.kind === TASK_CONFIRM) {
    lines.push(...itemLines(card.items ?? []));
  } else if (card.kind === TASK_ASK) {
    lines.push(...questionLines(card.questions ?? [], true));
    lines.push('');
  } else if (card.kind === QUESTION_KIND) {
    if (card.review) lines.push('Review purpose: ' + card.review);
    lines.push(...questionLines(card.questions ?? [], false));
    lines.push('');
  } else if (card.kind === TASK_ADJUST) {
    if (card.reason) lines.push('Adjustment reason: ' + card.reason);
    lines.push(...adjustLines(card.rows ?? []));
    lines.push('');
  } else if (card.kind === SLEEP_CONFIRM) {
    lines.push('Objective: ' + (card.sleepObjective ?? ''));
    lines.push('Rounds: ' + (card.rounds ?? card.sleepRounds ?? ''));
    if (card.quota !== undefined) lines.push('Virtual DSH uses: ' + card.quota);
    for (const row of card.summary ?? []) lines.push('- ' + row.label + ': ' + row.value);
    lines.push('');
  } else if (card.kind === CARD_KIND) {
    if (card.blocks?.length) lines.push(...blockLines(card.blocks), '');
    if (card.actions?.length) lines.push('## Buttons', ...actionLines(card.actions), '');
  } else {
    lines.push(JSON.stringify(card, null, 2), '');
  }

  if (card.kind === TASK_CONFIRM) {
    lines.push('Decisions: confirm (start work) | revise (request changes; --note / --item-note ID=text)');
  } else if (card.kind === QUESTION_KIND || card.kind === TASK_ASK) {
    lines.push('Decision: answer (--answers JSON or --set qid=value / --custom qid=text)');
  } else if (card.kind === TASK_ADJUST) {
    lines.push('Decisions: apply [--skip r2 ...] | reject');
  } else if (card.kind === SLEEP_CONFIRM) {
    lines.push('Decisions: start [--quota N] | revise --note ...');
  } else if (card.kind === CARD_KIND) {
    lines.push('Decision: act --key <buttonId> [--values JSON] | dismiss');
  }
  if (sessionId && card.id && card.rev !== undefined) {
    lines.push('Card reference: --session ' + sessionId + ' --card ' + card.id + ' --rev ' + card.rev);
  }
  return lines.join('\n');
}
