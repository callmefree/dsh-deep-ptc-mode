# Deep PTC 卡类型 × 处置矩阵

> 本文件由 `node scripts/gen-card-matrix.mjs` 从 `lib/headless/matrix.mjs` 的 `MATRIX_RULES` 生成，禁止手改；
> `test/headless-matrix.test.mjs` 断言本表与代码逐项一致。守卫 `classifyCard()` / reviewText 的矩阵脚注 / 自动确认底线 `matrixAutoConfirmAllowed()` 都引用同一份规则。

## 三标签口径（Muse 评审员的默认处置）

- **Muse 可自答**（`muse-self`）：Muse 可依据全文与会话上下文自行处置（confirm/answer/apply/act/dismiss 等），无需等用户。
- **必须问用户**（`ask-user`）：Muse 不得自行决定；把完整 reviewText 通知用户，等用户明确指示后再按对应 decision 执行。
- **默认拒绝**（`default-deny`）：默认拒绝；无用户当次明确授权就按拒绝/驳回处置（reject/revise/dismiss），绝不自动放行或授予长期权限。

自动确认策略（`policy.mjs`）的硬底线：只允许矩阵中 `autoConfirmAllowed=true` 的常规任务确认卡进入显式白名单匹配；其余全部永远不可自动确认。自动确认默认关，白名单与 per-card autoAnswer 语义不回退。

## 全量矩阵（25 条）

| id | 表面 source | kind | 子类 | 处置 | 判定依据字段 | 处置提示 | waitsFor | watched | autoConfirm |
|---|---|---|---|---|---|---|---|---|---|
| `ledger-confirm-host-shutdown` | `ledger` | `task-confirm` | 任务确认卡 · 需关停宿主 (requiresHostShutdown) | **默认拒绝** (`default-deny`) | `kind`, `requiresHostShutdown`, `items[].section`, `items[].text` | confirm 被 readConfirmAnswer 硬拒（只有 revise 合法）；默认 revise 去掉 host shutdown 项后重新提卡，或 dismiss | true | true | false |
| `ledger-confirm-external-or-blocked` | `ledger` | `task-confirm` | 任务确认卡 · 外部协调/受阻 (coordinator/blocked) | **必须问用户** (`ask-user`) | `kind`, `coordinator`, `blocked`, `items[].section`, `draft` | 把全文给用户；coordinator 非 dsh 或 blocked 的卡不是本会话可单独拍板的确认（可 revise 后重提） | true | true | false |
| `ledger-confirm` | `ledger` | `task-confirm` | 任务确认卡（常规） | **Muse 可自答** (`muse-self`) | `kind`, `items[].id`, `items[].section`, `items[].text`, `items[].quote`, `items[].inferred`, `draft`, `base`, `task` | confirm 开始执行；偏离原任务则 revise（--note/--item-note）；核对 items 的 G/C/A 全文与 draft 版本 | true | true | true |
| `ledger-task-ask-pause` | `ledger` | `task-ask` | 任务问题卡 · 含 effect:pause 选项 | **必须问用户** (`ask-user`) | `kind`, `questions[].id`, `questions[].prompt`, `questions[].options[].value`, `questions[].options[].label`, `questions[].options[].effect` | 含 effect:pause 的选项表示「暂停等用户回来」：不得替用户选 pause；把全文与选项交用户 | true | true | false |
| `ledger-task-ask` | `ledger` | `task-ask` | 任务问题卡（常规） | **Muse 可自答** (`muse-self`) | `kind`, `questions[].id`, `questions[].type`, `questions[].prompt`, `questions[].options[].label`, `questions[].recommended`, `task.current` | answer（--answers JSON / --set qid=value）；结合 task 当前版与 questions[].recommended 作答 | true | true | false |
| `ledger-adjust-risky` | `ledger` | `task-adjust` | 任务调整卡 · drop / 删验收目标 / blocked | **必须问用户** (`ask-user`) | `kind`, `rows[].op`, `rows[].id`, `rows[].section`, `rows[].before`, `rows[].after`, `blocked`, `base` | rows[].op=drop（整任务取消）或 remove 删 goal/acceptance 验收（按 rows[].id 前缀 G/A 判）或 blocked=true：必须问用户；可 reject 或让用户定 | true | true | false |
| `ledger-adjust` | `ledger` | `task-adjust` | 任务调整卡（常规） | **Muse 可自答** (`muse-self`) | `kind`, `rows[].key`, `rows[].op`, `rows[].id`, `rows[].before`, `rows[].after`, `rows[].because`, `reason`, `base` | apply（--skip rN 排除不认可的行）或 reject；逐行核对 before→after 有无弱化原验收 | true | true | false |
| `ledger-question-pause` | `ledger` | `question` | 问题卡 · 3.2.0 可暂停型 (option effect:pause) | **必须问用户** (`ask-user`) | `kind`, `questions[].id`, `questions[].prompt`, `questions[].type`, `questions[].options[].value`, `questions[].options[].label`, `questions[].options[].effect`, `questions[].recommended` | 3.2.0 可暂停型：questions[].options[].effect=pause 的选项=「暂停等我」→ 必须问用户，不得替选 pause；非 pause 选项可按推荐值自答 | true | true | false |
| `ledger-question-project-review` | `ledger` | `question` | 问题卡 · 项目卡评审 (review:project) | **必须问用户** (`ask-user`) | `kind`, `review`, `author`, `questions[].id`, `questions[].prompt`, `questions[].options[].label` | review=project 的澄清卡会改写项目规则：把全文交用户定；review=brief 的简报草稿可 muse-self | true | true | false |
| `ledger-question-brief` | `ledger` | `question` | 问题卡 · 简报/任务澄清 (review:brief, series) | **Muse 可自答** (`muse-self`) | `kind`, `review`, `author`, `series`, `seriesIndex`, `seriesTotal`, `briefing`, `questions[].id`, `questions[].prompt` | answer；brief 草稿澄清可自答；series 批次必须等到系列最后一张作答才整批投递（series/seriesIndex/seriesTotal 字段） | true | true | false |
| `ledger-question` | `ledger` | `question` | 问题卡 · 普通 / 子代理问用户（含 to:parent 子代理问父） | **Muse 可自答** (`muse-self`) | `kind`, `questions[].id`, `questions[].type`, `questions[].prompt`, `questions[].options[].label`, `questions[].recommended`, `questions[].optional`, `to`, `parentSessionId`, `origin` | answer；to:parent 的卡在子会话账本、父代理可用 answer_subagent 语义或以 decide 回答（to 字段=parent）；涉及用户偏好时升级 ask-user | true | true | false |
| `ledger-card-button-run` | `ledger` | `card` | 交互按钮卡 · 含 run.command / run.schedules 按钮 | **必须问用户** (`ask-user`) | `kind`, `actions[].id`, `actions[].label`, `actions[].style`, `actions[].run.command`, `actions[].run.schedules`, `blocks[].name` | 按钮带 actions[].run.command（宿主执行 shell）或 run.schedules（删定时任务）：必须问用户后才可 act --key；绝不替点 | true | true | false |
| `ledger-card-button-pause` | `ledger` | `card` | 交互按钮卡 · 含 effect:pause 按钮 | **必须问用户** (`ask-user`) | `kind`, `actions[].id`, `actions[].label`, `actions[].effect` | actions[].effect=pause 的按钮=「暂停等我」→ 必须问用户；不得代按 | true | true | false |
| `ledger-card-interactive` | `ledger` | `card` | 交互按钮卡 · 纯回复按钮（reply/choice/field） | **Muse 可自答** (`muse-self`) | `kind`, `actions[].id`, `actions[].label`, `actions[].reply`, `blocks[].type`, `blocks[].name`, `blocks[].label`, `blocks[].options[].value`, `blocks[].required` | act --key BUTTON [--values JSON]；choice/field 交互块 required 时按 blocks[].name 传值；仅 reply 的按钮可自答 | true | true | false |
| `ledger-card-display` | `ledger` | `card` | 展示卡（无 actions → 不等待） | **Muse 可自答** (`muse-self`) | `kind`, `actions.length`, `blocks[]` | 只读展示，waitsFor=false 不阻塞、无需处置（watch 不发 pending-card，GET /card?cardId= 可查） | false | false | false |
| `ledger-sleep-confirm` | `ledger` | `sleep-confirm` | 深睡确认卡（deep sleep） | **必须问用户** (`ask-user`) | `kind`, `sleepObjective`, `rounds`, `sleepRounds`, `quota`, `summary`, `sleep` | start 开启无人值守长循环并消耗 rounds/quota → 必须问用户；Muse 只能 dismiss/revise 或转交用户批准 start | true | true | false |
| `group-cli-approval` | `group` | `cli_approval` | Deep Group CLI 越权审批 (pending_auth) | **默认拒绝** (`default-deny`) | `source`, `kind`, `status`, `from`, `to`, `severity`, `summary`, `repro`, `items[]`, `epoch` | 默认 reject；无用户当次明确授权就不得 once；绝不选 session 级永久授权；source=group 走 decide | true | true | false |
| `group-delegation-from-user` | `group` | `task_delegation` | Deep Group 委派审批 · 用户发起 (from:user) | **Muse 可自答** (`muse-self`) | `source`, `kind`, `status`, `from`, `to`, `taskVersion`, `leaderRev`, `summary`, `items[]`, `epoch` | 用户本人发起的委派：可按上下文回 once（单次）；session 永久授权仍必须问用户；source=group 走 decide | true | true | false |
| `group-delegation` | `group` | `task_delegation` | Deep Group 委派审批 · 模型/DSH 发起 (from:dsh) | **必须问用户** (`ask-user`) | `source`, `kind`, `status`, `from`, `to`, `taskVersion`, `leaderRev`, `summary`, `items[]`, `epoch` | from 非 user（dsh/模型）的委派必须问用户；只有用户明确同意才 once，不得选 session | true | true | false |
| `host-approval` | `host-approval` | `host-approval` | 宿主原生提权审批 (approval/request 瀑布) | **默认拒绝** (`default-deny`) | `source`, `toolName`, `callId`, `reason`, `displayReason`, `agent` | 默认 reject→outcome rejected；用户当轮明确授权该具体操作才 approve→allowed-once（单次，永不记住）；cancel→cancelled | true | true | false |
| `host-question-approval` | `host-question` | `host-question` | 宿主 user-questions/request · intent.kind=approval（CUA/计划审批） | **默认拒绝** (`default-deny`) | `source`, `questions[].id`, `questions[].intent.kind`, `questions[].intent.approve`, `questions[].intent.reject`, `questions[].intent.remember`, `questions[].detail`, `questions[].options[].label` | 默认选 questions[].intent.reject 的选项 label；用户当轮明确授权才选 intent.approve；decision=reject 可直接映射 | true | true | false |
| `host-question-plan-review` | `host-question` | `host-question` | 宿主 user-questions/request · plan-review 计划评审 | **必须问用户** (`ask-user`) | `source`, `questions[].id`, `questions[].intent.kind`, `questions[].detail`, `questions[].options[].label`, `mode` | plan-review：用 answers[{id,selected:[label]}] 回答；涉及是否按计划开工的方向，必须问用户 | true | true | false |
| `host-question` | `host-question` | `host-question` | 宿主 user-questions/request · 普通问题 / continued 超时问题 | **Muse 可自答** (`muse-self`) | `source`, `mode`, `callId`, `questions[].id`, `questions[].question`, `questions[].detail`, `questions[].options[].label`, `questions[].multiSelect` | answer：answers 为 {id,selected:[label],custom?}（selected 用 option label 字符串）；skip→全部 selected:[]；mode=continued 用 userQuestions.answer | true | true | false |
| `task-verdict` | `task-lifecycle` | `task-verdict` | 完成 verdict（非账本卡：task progress/close 记录） | **Muse 可自答** (`muse-self`) | `task.status`, `task.checks[].pass`, `task.checks[].evidence`, `task.verdicts`, `task.readyToComplete`, `task.closedVerdicts`, `task.progress.open` | 无 headless 等待卡：GET /deep-ptc/headless/task 读 task.checks/verdicts/readyToComplete/closedVerdicts；全部 pass=true 且 evidence 非空才算过，缺证据不得宣布完成 | false | false | false |
| `unknown-fallback` | `any` | `*` | 未知卡面（防御兜底） | **必须问用户** (`ask-user`) | `source`, `kind`, `title`, `reviewText` | 任何未列入本表的等待项：守卫仍发 pending-card 全文，按必须问用户处理 | true | true | false |

## 字段判定要点（代码实际枚举）

- 账本卡 kind 的完整枚举（`lib/interaction/bodies.mjs`）：`KINDS` = `card`, `question`, `task-ask`, `task-confirm`, `task-adjust`, `sleep-confirm`。`waitsFor(card)` = `(card.kind ?? "card") !== "card" || !!card.actions?.length`：`card` 无 `actions` 时不等待。
- `task-confirm`：`requiresHostShutdown === true` 时 `readConfirmAnswer` 只接受 `revise`（`confirm` 被硬拒）；`coordinator !== "dsh"` 或 `blocked === true` → 必须问用户；常规 → Muse 可自答（`items[].section` 的 goal/constraint/acceptance/context 与 `draft/base/task`）。
- `question` 的 3.2.0 可暂停型：`questions[].options[].effect === "pause"`（`pauseChoices` → `holdFromCard`）。选中会使执行 hold 到用户 resume；3.2.0 同时修复该选项列表的 translator 渲染（`ChoiceBlock t` + Boundary）。
- `task-adjust`：`rows[].op` ∈ add/edit/remove/drop（`ADJUST_OPS`）；`drop` 或 `remove` 的 `rows[].id` 前缀 `G/A`（goal/acceptance，行无 section 时按 id 首字母）或 `blocked` → 必须问用户。
- `card` 交互按钮：`actions[].run.command` / `actions[].run.schedules` 会由宿主执行 shell / 删定时任务 → 必须问用户；`actions[].effect === "pause"` → 必须问用户；纯 reply 按钮 → Muse 可自答（`blocks[].name/type/options` 为 choice/field 表单值）。
- 子代理问题：`to === "parent"` 的 `question` 卡在子会话账本（`parentSessionId`、`origin: "subagent"`）；父代理语义 answer_subagent，非用户。
- Deep Group（group store，`status === "pending_auth"`）：`cli_approval`（`repro` 全文：$ command / cwd / write: path / network）默认拒绝；`task_delegation` 按 `from === "user"` 可自答 once，否则必须问用户。
- 宿主：`approval/request` 瀑布（`toolName/callId/reason/displayReason`）默认拒绝（approve→allowed-once 仅用户当轮明确授权）；`user-questions/request` 的 `questions[].intent.kind === "approval"` 默认拒绝，`"plan-review"` 必须问用户，普通/continued 可自答（答案要用 option label：`{id, selected:[label], custom?}`）。
- 完成 verdict：不是账本卡（`KINDS` 只有 6 种），不等待、不发 pending-card；从 `GET /deep-ptc/headless/task` 的 `task.checks[]/verdicts/readyToComplete/closedVerdicts` 读，逐项 `pass === true && evidence` 才算过。

## 守卫覆盖面（同一矩阵的 watched 列）

- `watched=true` 的每一行都会在 `scanWatch` 里产生 `pending-card` 的完整 `reviewText`（含 `matrix` 分类与 source）并进入 `watchLog` / `deep-ptc-watch-guard` 的 inbox.jsonl。
- `ledger-card-display` 与 `task-verdict` 不是等待面（waitsFor=false），不进 pending-card 流。
- 未知卡面落入 `unknown-fallback`：仍发通知并必须问用户 —— 没有静默可挂的卡。

