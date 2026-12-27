// Card type × disposition matrix: the single machine-readable source of truth.
//
// Every waiting card surface the headless guard can meet is listed in MATRIX_RULES. The watch
// guard and the review text call classifyCard(); the auto-confirm policy calls
// matrixAutoConfirmAllowed() as its hard safety floor. docs/card-matrix.md is generated from
// MATRIX_RULES (a test keeps the document in step with this file).
//
// Disposition labels (three-way rule for the Muse reviewer):
//   muse-self     Muse 可自答 — the reviewer may decide this item itself from the full text.
//   ask-user      必须问用户 — the reviewer must relay the full text to the user and wait.
//   default-deny  默认拒绝 — without the user's explicit prior authorization, the answer is no.
//
// Judgment fields are exact field names present in the card snapshot / reviewText / watch event.

export const DISPOSITIONS = Object.freeze({
  'muse-self': 'Muse 可自答',
  'ask-user': '必须问用户',
  'default-deny': '默认拒绝',
});

const hasPauseEffect = card => (Array.isArray(card?.questions) && card.questions.some(q => Array.isArray(q?.options) && q.options.some(o => o?.effect === 'pause')))
  || (Array.isArray(card?.actions) && card.actions.some(a => a?.effect === 'pause'));

const hasRunAction = card => Array.isArray(card?.actions) && card.actions.some(a => a?.run !== undefined && (a.run.command !== undefined || (Array.isArray(a.run.schedules) && a.run.schedules.length > 0)));

const sectionOfRow = row => {
  if (typeof row?.section === 'string' && row.section !== '') return row.section;
  const first = String(row?.id ?? '').trim().charAt(0).toUpperCase();
  return first === 'G' ? 'goal' : first === 'A' ? 'acceptance' : first === 'C' ? 'constraint' : first === 'K' ? 'context' : '';
};

const riskyAdjustRow = row => row?.op === 'drop' || (row?.op === 'remove' && (sectionOfRow(row) === 'goal' || sectionOfRow(row) === 'acceptance'));

export const MATRIX_RULES = [
  {
    id: 'ledger-confirm-host-shutdown', surface: 'ledger', kind: 'task-confirm', subtype: '任务确认卡 · 需关停宿主 (requiresHostShutdown)',
    disposition: 'default-deny', decisionHint: 'confirm 被 readConfirmAnswer 硬拒（只有 revise 合法）；默认 revise 去掉 host shutdown 项后重新提卡，或 dismiss',
    judgmentFields: ['kind', 'requiresHostShutdown', 'items[].section', 'items[].text'],
    rationale: '回代码 readConfirmAnswer: requiresHostShutdown && decision!=revise 直接报错；禁止确认会关停当前 DSH 宿主的任务',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-confirm-external-or-blocked', surface: 'ledger', kind: 'task-confirm', subtype: '任务确认卡 · 外部协调/受阻 (coordinator/blocked)',
    disposition: 'ask-user', decisionHint: '把全文给用户；coordinator 非 dsh 或 blocked 的卡不是本会话可单独拍板的确认（可 revise 后重提）',
    judgmentFields: ['kind', 'coordinator', 'blocked', 'items[].section', 'draft'],
    rationale: '代码 matchAutoDecision 对 coordinator!=dsh 返回 external-coordinator skip；blocked 卡代表任务被阻断，需用户裁决',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-confirm', surface: 'ledger', kind: 'task-confirm', subtype: '任务确认卡（常规）',
    disposition: 'muse-self', decisionHint: 'confirm 开始执行；偏离原任务则 revise（--note/--item-note）；核对 items 的 G/C/A 全文与 draft 版本',
    judgmentFields: ['kind', 'items[].id', 'items[].section', 'items[].text', 'items[].quote', 'items[].inferred', 'draft', 'base', 'task'],
    rationale: '任务确认卡是 Muse 的日常主路径：全文 G/C/A 可读、可确认；自动确认仍只走显式白名单策略（默认关）',
    waitsFor: true, watched: true, autoConfirmAllowed: true,
  },
  {
    id: 'ledger-task-ask-pause', surface: 'ledger', kind: 'task-ask', subtype: '任务问题卡 · 含 effect:pause 选项',
    disposition: 'ask-user', decisionHint: '含 effect:pause 的选项表示「暂停等用户回来」：不得替用户选 pause；把全文与选项交用户',
    judgmentFields: ['kind', 'questions[].id', 'questions[].prompt', 'questions[].options[].value', 'questions[].options[].label', 'questions[].options[].effect'],
    rationale: '选择 pause 会调用 holdFromCard 冻结执行直到用户 resume；Muse 不应代用户做暂停决定',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-task-ask', surface: 'ledger', kind: 'task-ask', subtype: '任务问题卡（常规）',
    disposition: 'muse-self', decisionHint: 'answer（--answers JSON / --set qid=value）；结合 task 当前版与 questions[].recommended 作答',
    judgmentFields: ['kind', 'questions[].id', 'questions[].type', 'questions[].prompt', 'questions[].options[].label', 'questions[].recommended', 'task.current'],
    rationale: '任务内澄清属受托范围，Muse 可按任务上下文自答',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-adjust-risky', surface: 'ledger', kind: 'task-adjust', subtype: '任务调整卡 · drop / 删验收目标 / blocked',
    disposition: 'ask-user', decisionHint: 'rows[].op=drop（整任务取消）或 remove 删 goal/acceptance 验收（按 rows[].id 前缀 G/A 判）或 blocked=true：必须问用户；可 reject 或让用户定',
    judgmentFields: ['kind', 'rows[].op', 'rows[].id', 'rows[].section', 'rows[].before', 'rows[].after', 'blocked', 'base'],
    rationale: 'drop=放弃整个任务，remove 验收=降低验收标准；这类调整不能由 Muse 自批',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-adjust', surface: 'ledger', kind: 'task-adjust', subtype: '任务调整卡（常规）',
    disposition: 'muse-self', decisionHint: 'apply（--skip rN 排除不认可的行）或 reject；逐行核对 before→after 有无弱化原验收',
    judgmentFields: ['kind', 'rows[].key', 'rows[].op', 'rows[].id', 'rows[].before', 'rows[].after', 'rows[].because', 'reason', 'base'],
    rationale: '常规调整改进任务文字，Muse 可按原任务授权审阅并 apply/reject',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-question-pause', surface: 'ledger', kind: 'question', subtype: '问题卡 · 3.2.0 可暂停型 (option effect:pause)',
    disposition: 'ask-user', decisionHint: '3.2.0 可暂停型：questions[].options[].effect=pause 的选项=「暂停等我」→ 必须问用户，不得替选 pause；非 pause 选项可按推荐值自答',
    judgmentFields: ['kind', 'questions[].id', 'questions[].prompt', 'questions[].type', 'questions[].options[].value', 'questions[].options[].label', 'questions[].options[].effect', 'questions[].recommended'],
    rationale: 'effect:pause 经 pauseChoices→holdFromCard 把执行冻结到用户 resume；3.2.0 同时修复此类选项列表渲染（t 传递 + Boundary）',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-question-project-review', surface: 'ledger', kind: 'question', subtype: '问题卡 · 项目卡评审 (review:project)',
    disposition: 'ask-user', decisionHint: 'review=project 的澄清卡会改写项目规则：把全文交用户定；review=brief 的简报草稿可 muse-self',
    judgmentFields: ['kind', 'review', 'author', 'questions[].id', 'questions[].prompt', 'questions[].options[].label'],
    rationale: 'project 评审提案改变长期项目规则与偏好，属用户决定',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-question-brief', surface: 'ledger', kind: 'question', subtype: '问题卡 · 简报/任务澄清 (review:brief, series)',
    disposition: 'muse-self', decisionHint: 'answer；brief 草稿澄清可自答；series 批次必须等到系列最后一张作答才整批投递（series/seriesIndex/seriesTotal 字段）',
    judgmentFields: ['kind', 'review', 'author', 'series', 'seriesIndex', 'seriesTotal', 'briefing', 'questions[].id', 'questions[].prompt'],
    rationale: '任务简报草稿的澄清不改变授权边界，Muse 可自答',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-question', surface: 'ledger', kind: 'question', subtype: '问题卡 · 普通 / 子代理问用户（含 to:parent 子代理问父）',
    disposition: 'muse-self', decisionHint: 'answer；to:parent 的卡在子会话账本、父代理可用 answer_subagent 语义或以 decide 回答（to 字段=parent）；涉及用户偏好时升级 ask-user',
    judgmentFields: ['kind', 'questions[].id', 'questions[].type', 'questions[].prompt', 'questions[].options[].label', 'questions[].recommended', 'questions[].optional', 'to', 'parentSessionId', 'origin'],
    rationale: '普通问题卡与子代理问题卡都带全文；Muse 结合上下文可自答，to=parent 即子代理问父代理不是问用户',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-card-button-run', surface: 'ledger', kind: 'card', subtype: '交互按钮卡 · 含 run.command / run.schedules 按钮',
    disposition: 'ask-user', decisionHint: '按钮带 actions[].run.command（宿主执行 shell）或 run.schedules（删定时任务）：必须问用户后才可 act --key；绝不替点',
    judgmentFields: ['kind', 'actions[].id', 'actions[].label', 'actions[].style', 'actions[].run.command', 'actions[].run.schedules', 'blocks[].name'],
    rationale: 'run.command 由模型写入并会在宿主执行，属越权动作；run.schedules 会删用户定时任务',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-card-button-pause', surface: 'ledger', kind: 'card', subtype: '交互按钮卡 · 含 effect:pause 按钮',
    disposition: 'ask-user', decisionHint: 'actions[].effect=pause 的按钮=「暂停等我」→ 必须问用户；不得代按',
    judgmentFields: ['kind', 'actions[].id', 'actions[].label', 'actions[].effect'],
    rationale: '按 pause 按钮会 holdFromCard 冻结执行，语义是用户亲口叫停/等待',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-card-interactive', surface: 'ledger', kind: 'card', subtype: '交互按钮卡 · 纯回复按钮（reply/choice/field）',
    disposition: 'muse-self', decisionHint: 'act --key BUTTON [--values JSON]；choice/field 交互块 required 时按 blocks[].name 传值；仅 reply 的按钮可自答',
    judgmentFields: ['kind', 'actions[].id', 'actions[].label', 'actions[].reply', 'blocks[].type', 'blocks[].name', 'blocks[].label', 'blocks[].options[].value', 'blocks[].required'],
    rationale: '无宿主副作用的按钮交互只是把选择传回模型，Muse 可按上下文选择',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-card-display', surface: 'ledger', kind: 'card', subtype: '展示卡（无 actions → 不等待）',
    disposition: 'muse-self', decisionHint: '只读展示，waitsFor=false 不阻塞、无需处置（watch 不发 pending-card，GET /card?cardId= 可查）',
    judgmentFields: ['kind', 'actions.length', 'blocks[]'],
    rationale: 'waitsFor(card): (card.kind ?? card) !== card || actions.length>0 才等待；无 actions 的 card 不进 waiting(state)',
    waitsFor: false, watched: false, autoConfirmAllowed: false,
  },
  {
    id: 'ledger-sleep-confirm', surface: 'ledger', kind: 'sleep-confirm', subtype: '深睡确认卡（deep sleep）',
    disposition: 'ask-user', decisionHint: 'start 开启无人值守长循环并消耗 rounds/quota → 必须问用户；Muse 只能 dismiss/revise 或转交用户批准 start',
    judgmentFields: ['kind', 'sleepObjective', 'rounds', 'sleepRounds', 'quota', 'summary', 'sleep'],
    rationale: 'start 会授权长期自动续跑与额度消耗（sleep-rounds/quota），是用户级别的持续授权',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'group-cli-approval', surface: 'group', kind: 'cli_approval', subtype: 'Deep Group CLI 越权审批 (pending_auth)',
    disposition: 'default-deny', decisionHint: '默认 reject；无用户当次明确授权就不得 once；绝不选 session 级永久授权；source=group 走 decide',
    judgmentFields: ['source', 'kind', 'status', 'from', 'to', 'severity', 'summary', 'repro', 'items[]', 'epoch'],
    rationale: 'CLI 请求沙箱外命令/写文件/网络（repro 即 $ command/cwd/write:path/network）；主账本镜像无按钮，只藏在 group store status=pending_auth（本 fork 前静默挂）',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'group-delegation-from-user', surface: 'group', kind: 'task_delegation', subtype: 'Deep Group 委派审批 · 用户发起 (from:user)',
    disposition: 'muse-self', decisionHint: '用户本人发起的委派：可按上下文回 once（单次）；session 永久授权仍必须问用户；source=group 走 decide',
    judgmentFields: ['source', 'kind', 'status', 'from', 'to', 'taskVersion', 'leaderRev', 'summary', 'items[]', 'epoch'],
    rationale: 'from=user 的委派是用户自己在面板发起，Muse 可代按单次授权',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'group-delegation', surface: 'group', kind: 'task_delegation', subtype: 'Deep Group 委派审批 · 模型/DSH 发起 (from:dsh)',
    disposition: 'ask-user', decisionHint: 'from 非 user（dsh/模型）的委派必须问用户；只有用户明确同意才 once，不得选 session',
    judgmentFields: ['source', 'kind', 'status', 'from', 'to', 'taskVersion', 'leaderRev', 'summary', 'items[]', 'epoch'],
    rationale: '模型自己发起的跨成员委派是扩大授权范围，必须用户拍板',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'host-approval', surface: 'host-approval', kind: 'host-approval', subtype: '宿主原生提权审批 (approval/request 瀑布)',
    disposition: 'default-deny', decisionHint: '默认 reject→outcome rejected；用户当轮明确授权该具体操作才 approve→allowed-once（单次，永不记住）；cancel→cancelled',
    judgmentFields: ['source', 'toolName', 'callId', 'reason', 'displayReason', 'agent'],
    rationale: 'ctx.approval.request（沙箱越权 run_code/bash）不走账本；fork 3.0.5 守卫完全看不到会静默挂；本 fork 监听 waterfall 并 race 浏览器原路',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'host-question-approval', surface: 'host-question', kind: 'host-question', subtype: '宿主 user-questions/request · intent.kind=approval（CUA/计划审批）',
    disposition: 'default-deny', decisionHint: '默认选 questions[].intent.reject 的选项 label；用户当轮明确授权才选 intent.approve；decision=reject 可直接映射',
    judgmentFields: ['source', 'questions[].id', 'questions[].intent.kind', 'questions[].intent.approve', 'questions[].intent.reject', 'questions[].intent.remember', 'questions[].detail', 'questions[].options[].label'],
    rationale: 'user-questions 的 approval intent 是另一条审批面（CUA approval/plan-review），不在账本且 fork 3.0.5 看不到',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'host-question-plan-review', surface: 'host-question', kind: 'host-question', subtype: '宿主 user-questions/request · plan-review 计划评审',
    disposition: 'ask-user', decisionHint: 'plan-review：用 answers[{id,selected:[label]}] 回答；涉及是否按计划开工的方向，必须问用户',
    judgmentFields: ['source', 'questions[].id', 'questions[].intent.kind', 'questions[].detail', 'questions[].options[].label', 'mode'],
    rationale: '计划评审允许实施计划，属用户拍板范围',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'host-question', surface: 'host-question', kind: 'host-question', subtype: '宿主 user-questions/request · 普通问题 / continued 超时问题',
    disposition: 'muse-self', decisionHint: 'answer：answers 为 {id,selected:[label],custom?}（selected 用 option label 字符串）；skip→全部 selected:[]；mode=continued 用 userQuestions.answer',
    judgmentFields: ['source', 'mode', 'callId', 'questions[].id', 'questions[].question', 'questions[].detail', 'questions[].options[].label', 'questions[].multiSelect'],
    rationale: '非 deep-ptc 会话的官方 ask_user_question 与 timed 超时进入 continued 的问题也走此瀑布：覆盖后不再静默',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
  {
    id: 'task-verdict', surface: 'task-lifecycle', kind: 'task-verdict', subtype: '完成 verdict（非账本卡：task progress/close 记录）',
    disposition: 'muse-self', decisionHint: '无 headless 等待卡：GET /deep-ptc/headless/task 读 task.checks/verdicts/readyToComplete/closedVerdicts；全部 pass=true 且 evidence 非空才算过，缺证据不得宣布完成',
    judgmentFields: ['task.status', 'task.checks[].pass', 'task.checks[].evidence', 'task.verdicts', 'task.readyToComplete', 'task.closedVerdicts', 'task.progress.open'],
    rationale: '代码 KINDS 只有 6 种账本卡，verdict 不是卡也不等待；属只读验收：Muse 可自核并汇报，不占 gate、不发 pending-card',
    waitsFor: false, watched: false, autoConfirmAllowed: false,
  },
  {
    id: 'unknown-fallback', surface: 'any', kind: '*', subtype: '未知卡面（防御兜底）',
    disposition: 'ask-user', decisionHint: '任何未列入本表的等待项：守卫仍发 pending-card 全文，按必须问用户处理',
    judgmentFields: ['source', 'kind', 'title', 'reviewText'],
    rationale: '矩阵兜底行：未知卡型不得静默挂起，也不得被 Muse 自答',
    waitsFor: true, watched: true, autoConfirmAllowed: false,
  },
];

const MATCHERS = {
  'ledger-confirm-host-shutdown': c => c.source === 'ledger' && c.kind === 'task-confirm' && c.requiresHostShutdown === true,
  'ledger-confirm-external-or-blocked': c => c.source === 'ledger' && c.kind === 'task-confirm' && ((typeof c.coordinator === 'string' && c.coordinator !== '' && c.coordinator !== 'dsh') || c.blocked === true),
  'ledger-confirm': c => c.source === 'ledger' && c.kind === 'task-confirm',
  'ledger-task-ask-pause': c => c.source === 'ledger' && c.kind === 'task-ask' && hasPauseEffect(c),
  'ledger-task-ask': c => c.source === 'ledger' && c.kind === 'task-ask',
  'ledger-adjust-risky': c => c.source === 'ledger' && c.kind === 'task-adjust' && (c.blocked === true || (Array.isArray(c.rows) && c.rows.some(riskyAdjustRow))),
  'ledger-adjust': c => c.source === 'ledger' && c.kind === 'task-adjust',
  'ledger-question-pause': c => c.source === 'ledger' && c.kind === 'question' && hasPauseEffect(c),
  'ledger-question-project-review': c => c.source === 'ledger' && c.kind === 'question' && c.review === 'project',
  'ledger-question-brief': c => c.source === 'ledger' && c.kind === 'question' && (c.review === 'brief' || c.series !== undefined || c.briefing === true),
  'ledger-question': c => c.source === 'ledger' && c.kind === 'question',
  'ledger-card-button-run': c => c.source === 'ledger' && c.kind === 'card' && Array.isArray(c.actions) && c.actions.length > 0 && hasRunAction(c),
  'ledger-card-button-pause': c => c.source === 'ledger' && c.kind === 'card' && Array.isArray(c.actions) && c.actions.length > 0 && hasPauseEffect(c),
  'ledger-card-interactive': c => c.source === 'ledger' && c.kind === 'card' && Array.isArray(c.actions) && c.actions.length > 0,
  'ledger-card-display': c => c.source === 'ledger' && c.kind === 'card',
  'ledger-sleep-confirm': c => c.source === 'ledger' && c.kind === 'sleep-confirm',
  'group-cli-approval': c => c.source === 'group' && c.kind === 'cli_approval',
  'group-delegation-from-user': c => c.source === 'group' && c.kind === 'task_delegation' && c.from === 'user',
  'group-delegation': c => c.source === 'group' && c.kind === 'task_delegation',
  'host-approval': c => c.source === 'host-approval',
  'host-question-approval': c => c.source === 'host-question' && Array.isArray(c.intents) && c.intents.includes('approval'),
  'host-question-plan-review': c => c.source === 'host-question' && Array.isArray(c.intents) && c.intents.includes('plan-review'),
  'host-question': c => c.source === 'host-question',
  'task-verdict': () => false,
  'unknown-fallback': () => true,
};

const RULE_BY_ID = new Map(MATRIX_RULES.map(rule => [rule.id, rule]));

/** Classify one normalized pending item (or ledger card snapshot) against the matrix. */
export function classifyCard(input) {
  const item = { source: 'ledger', ...(input ?? {}) };
  if (!item.source) item.source = 'ledger';
  for (const rule of MATRIX_RULES) {
    const match = MATCHERS[rule.id];
    if (match && match(item)) {
      return {
        ruleId: rule.id, disposition: rule.disposition, dispositionLabel: DISPOSITIONS[rule.disposition],
        decisionHint: rule.decisionHint, judgmentFields: rule.judgmentFields, rationale: rule.rationale,
        waitsFor: rule.waitsFor, watched: rule.watched, autoConfirmAllowed: rule.autoConfirmAllowed === true,
      };
    }
  }
  const fallback = RULE_BY_ID.get('unknown-fallback');
  return { ruleId: fallback.id, disposition: fallback.disposition, dispositionLabel: DISPOSITIONS[fallback.disposition], decisionHint: fallback.decisionHint, judgmentFields: fallback.judgmentFields, rationale: fallback.rationale, waitsFor: true, watched: true, autoConfirmAllowed: false };
}

/** Hard safety floor for the opt-in auto-confirm policy: only the plain task confirmation may pass. */
export function matrixAutoConfirmAllowed(card) {
  try { return classifyCard(card).autoConfirmAllowed === true; } catch { return false; }
}

/** The matrix footer appended to every reviewText, so the reviewer sees its classification. */
export function matrixFooter(input) {
  const c = classifyCard(input);
  return ['', '## Guard matrix: ' + c.dispositionLabel + ' (' + c.disposition + ') · rule ' + c.ruleId, 'Handling: ' + c.decisionHint, 'Judgment fields: ' + c.judgmentFields.join(', '), 'Basis: ' + c.rationale].join('\n');
}

export function matrixRulesForDoc() { return MATRIX_RULES.map(rule => ({ ...rule, dispositionLabel: DISPOSITIONS[rule.disposition] })); }