// The card type × disposition matrix: code-to-doc consistency and classification coverage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MATRIX_RULES, DISPOSITIONS, classifyCard, matrixAutoConfirmAllowed, matrixFooter } from '../lib/headless/matrix.mjs';
import { TASK_ASK, TASK_ADJUST, TASK_CONFIRM } from '../lib/tasks/task-bodies.mjs';
import { QUESTION_KIND } from '../lib/cards/card-questions.mjs';
import { CARD_KIND } from '../lib/interaction/bodies.mjs';
import { SLEEP_CONFIRM } from '../lib/sleep/sleep-body.mjs';

test('docs/card-matrix.md is generated from MATRIX_RULES and lists every rule, label and judgment field', () => {
  const doc = readFileSync(new URL('../docs/card-matrix.md', import.meta.url), 'utf8');
  for (const rule of MATRIX_RULES) {
    assert.ok(doc.includes(rule.id), 'missing rule id ' + rule.id);
    assert.ok(doc.includes(DISPOSITIONS[rule.disposition]), 'missing disposition for ' + rule.id);
    for (const field of rule.judgmentFields) assert.ok(doc.includes(field), 'missing judgment field ' + field + ' for ' + rule.id);
  }
  const labels = new Set(MATRIX_RULES.map(r => DISPOSITIONS[r.disposition]));
  assert.deepEqual([...labels].sort(), ['Muse 可自答', '必须问用户', '默认拒绝'].sort());
});

test('classifyCard covers every card kind and the 3.2.0 pause-capable question card', () => {
  assert.equal(classifyCard({ kind: TASK_CONFIRM }).ruleId, 'ledger-confirm');
  assert.equal(classifyCard({ kind: TASK_CONFIRM }).disposition, 'muse-self');
  assert.equal(classifyCard({ kind: TASK_CONFIRM, requiresHostShutdown: true }).ruleId, 'ledger-confirm-host-shutdown');
  assert.equal(classifyCard({ kind: TASK_CONFIRM, requiresHostShutdown: true }).disposition, 'default-deny');
  assert.equal(classifyCard({ kind: TASK_CONFIRM, coordinator: 'codex' }).ruleId, 'ledger-confirm-external-or-blocked');
  assert.equal(classifyCard({ kind: TASK_ASK }).ruleId, 'ledger-task-ask');
  const pauseQuestion = { kind: QUESTION_KIND, questions: [{ id: 'q1', prompt: 'pause?', type: 'single', options: [{ value: 'a', label: 'A', effect: 'pause' }, { value: 'b', label: 'B' }] }] };
  assert.equal(classifyCard(pauseQuestion).ruleId, 'ledger-question-pause');
  assert.equal(classifyCard(pauseQuestion).disposition, 'ask-user');
  assert.equal(classifyCard({ kind: QUESTION_KIND, review: 'project', questions: [] }).ruleId, 'ledger-question-project-review');
  assert.equal(classifyCard({ kind: QUESTION_KIND, review: 'brief', questions: [] }).ruleId, 'ledger-question-brief');
  assert.equal(classifyCard({ kind: QUESTION_KIND, to: 'parent', questions: [] }).ruleId, 'ledger-question');
  assert.equal(classifyCard({ kind: TASK_ADJUST, rows: [{ key: 'r1', op: 'drop' }] }).ruleId, 'ledger-adjust-risky');
  assert.equal(classifyCard({ kind: TASK_ADJUST, rows: [{ key: 'r1', op: 'remove', id: 'A1' }] }).ruleId, 'ledger-adjust-risky');
  assert.equal(classifyCard({ kind: TASK_ADJUST, rows: [{ key: 'r1', op: 'edit', id: 'G1', before: 'a', after: 'b' }] }).ruleId, 'ledger-adjust');
  assert.equal(classifyCard({ kind: CARD_KIND, actions: [{ id: 'a', label: 'Run', run: { command: 'echo hi' } }] }).ruleId, 'ledger-card-button-run');
  assert.equal(classifyCard({ kind: CARD_KIND, actions: [{ id: 'a', label: 'pause', effect: 'pause' }] }).ruleId, 'ledger-card-button-pause');
  assert.equal(classifyCard({ kind: CARD_KIND, actions: [{ id: 'a', label: 'Yes', reply: true }] }).ruleId, 'ledger-card-interactive');
  assert.equal(classifyCard({ kind: CARD_KIND, actions: [] }).ruleId, 'ledger-card-display');
  assert.equal(classifyCard({ kind: CARD_KIND, actions: [] }).waitsFor, false);
  assert.equal(classifyCard({ kind: SLEEP_CONFIRM }).disposition, 'ask-user');
  assert.equal(classifyCard({ source: 'group', kind: 'cli_approval' }).disposition, 'default-deny');
  assert.equal(classifyCard({ source: 'group', kind: 'task_delegation', from: 'user' }).ruleId, 'group-delegation-from-user');
  assert.equal(classifyCard({ source: 'group', kind: 'task_delegation', from: 'dsh' }).ruleId, 'group-delegation');
  assert.equal(classifyCard({ source: 'host-approval', kind: 'host-approval' }).disposition, 'default-deny');
  assert.equal(classifyCard({ source: 'host-question', kind: 'host-question', intents: ['approval'] }).ruleId, 'host-question-approval');
  assert.equal(classifyCard({ source: 'host-question', kind: 'host-question', intents: ['plan-review'] }).ruleId, 'host-question-plan-review');
  assert.equal(classifyCard({ source: 'host-question', kind: 'host-question', intents: [] }).ruleId, 'host-question');
  assert.equal(classifyCard({ source: 'ledger', kind: 'never-heard-of-it' }).ruleId, 'unknown-fallback');
  assert.equal(classifyCard({ source: 'ledger', kind: 'never-heard-of-it' }).disposition, 'ask-user');
});

test('matrixAutoConfirmAllowed is the policy hard floor and matrixFooter is readable', () => {
  assert.equal(matrixAutoConfirmAllowed({ kind: TASK_CONFIRM }), true);
  assert.equal(matrixAutoConfirmAllowed({ kind: TASK_CONFIRM, requiresHostShutdown: true }), false);
  assert.equal(matrixAutoConfirmAllowed({ kind: TASK_CONFIRM, coordinator: 'other' }), false);
  assert.equal(matrixAutoConfirmAllowed({ kind: QUESTION_KIND }), false);
  assert.equal(matrixAutoConfirmAllowed({ source: 'group', kind: 'cli_approval' }), false);
  const footer = matrixFooter({ source: 'ledger', kind: TASK_CONFIRM });
  assert.match(footer, /Guard matrix: Muse 可自答/u);
  assert.match(footer, /ledger-confirm/u);
});