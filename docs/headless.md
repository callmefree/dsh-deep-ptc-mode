# Headless review, task control and operations (Big Fat Fish)

This fork adds a headless channel for Deep PTC so an external operator (Big Fat Fish) can read cards and task state, decide cards, control the task run, start conversations and inspect Deep Group state without a browser click. It does **not** auto-confirm by default: the reviewer is the gatekeeper. Auto-confirm is opt-in and only accepts explicitly whitelisted conversations/cards.

## How it works

Deep PTC settles every card through one host command:

```
/deep-ptc-card-act {"action":"answer","id":"<cardId>","rev":1,"via":"headless","answers":{"decision":"confirm"}}
```

The headless layer reads the same card ledger the web UI renders and applies decisions through the same `deep-ptc-card-act` command path (the host command service, so the conversation log still records `command/run` / `command/done`). Manual headless decisions use `via: "headless"`; whitelist-policy decisions use `via: "policy"`. Both wake the waiting agent through the normal gate.

Task run control uses the same command the panel buttons use:

```
/deep-ptc-taskcontrol {"op":"pause","sessionId":"...","via":"headless"}
/deep-ptc-taskcontrol {"op":"resume","sessionId":"...","rev":7,"via":"headless"}
/deep-ptc-taskcontrol {"op":"request-drop","sessionId":"...","rev":7,"via":"headless"}
```

`cancel` maps to the panel's `request-drop`: it posts a task adjustment card asking to cancel the task, and cancellation completes when that card is applied (`apply`). This is deliberately the same two-step path as the panel.

Headless supplements use their own message source, `deep-ptc-headless`. The step gate admits it like the user's chat (so a waiting step can continue), but the card ledger only retires cards on `source.kind === "user"` and the task fold only demotes a confirmed card on a user chat message. A headless supplement therefore stays in the conversation and can be quoted on the task card without locking waiting cards or requiring reconfirmation.

## Authentication

All `/deep-ptc/headless/*` routes require a dedicated Bearer token:

- Token file: `$DSH_HOME/deep-ptc-headless.token` (created automatically with mode `0600` on plugin load; path overridable with `DEEP_PTC_HEADLESS_TOKEN_FILE`).
- Or environment `DEEP_PTC_HEADLESS_TOKEN` (takes precedence).
- Send `Authorization: Bearer <token>` or `X-Deep-PTC-Token: <token>`.
- Routes use `auth: "anonymous"` at the DSH web-server layer (to avoid browser cookie exchange) and enforce this token themselves. DSH's trusted-Host/Origin fence still applies; use a trusted host such as `http://172.27.0.2:56870`, `http://192.168.1.36:56870`, or the configured public URL.

Every mutating route requires `actor` (body or `X-Deep-PTC-Actor` header) and checks the 0600 audit log is writable before applying the action. All failures with a valid actor are audited too.

## HTTP API

Base: `http://172.27.0.2:56870` (or `DEEP_PTC_HEADLESS_URL`).

| Method | Path | Purpose |
|---|---|---|
| GET | `/deep-ptc/headless/health` | Service state, auto-confirm policy summary, audit log path |
| GET | `/deep-ptc/headless/pending[?sessionId=...]` | Waiting cards across live agents (compact list; includes subagent cards with `to: parent`) |
| GET | `/deep-ptc/headless/card?sessionId=...&cardId=...&resume=1` | Full card review: JSON snapshot, digest, `reviewText` (complete G/C/A), task state. Omit `cardId` to get all waiting cards |
| POST | `/deep-ptc/headless/decide` | Apply a card decision (all card kinds) |
| GET | `/deep-ptc/headless/task?sessionId=...[&resume=1]` | Task status, progress, per-item evidence and verdicts, hold/execution summary, waiting cards |
| POST | `/deep-ptc/headless/task` | Task control: `op` = `pause` / `resume` / `cancel` |
| POST | `/deep-ptc/headless/create` | Create a new `deep-ptc` conversation and optionally send its first task prompt |
| POST | `/deep-ptc/headless/message` | Send a headless `steer` / `queue` supplement without locking waiting cards |
| GET | `/deep-ptc/headless/group?sessionId=...[&resume=1]` | Deep Group state snapshot for the conversation |
| GET | `/deep-ptc/headless/audit?limit=50&sessionId=...&cardId=...` | Read the audit log |

### Decide body

```json
{
  "sessionId": "dsh-...",
  "cardId": "taskconfirm-1",
  "rev": 1,
  "decision": "confirm",
  "actor": "big-fat-fish",
  "comment": "Reviewed G/C/A; scope and acceptance are clear."
}
```

`actor` is required (or `X-Deep-PTC-Actor` header). `comment` is stored in the audit log only.

Decisions by card kind:

| Card kind | Decision | Extra fields |
|---|---|---|
| `taskconfirm` | `confirm` | — |
| `taskconfirm` | `revise` | `note` and/or `notes`: `{ "C2": "make this constraint explicit" }` |
| `question` / `taskask` | `answer` | `answers`: `{ "q1": "optionValue", "q2": ["a","b"], "q3": {"custom":"free text"} }` |
| `taskadjust` | `apply` / `reject` | `skip`: `["r2"]`, `note` |
| `card` (interactive) | `act` / `dismiss` | `key`, optional `values`; `dismiss` accepts optional `said` |
| `sleep-confirm` | `start` / `revise` | `quota`, `note` |

The server rejects stale `rev` values (`409`, with `currentRev`), cards that are not waiting, wrong card kinds, and missing actor. Failed attempts with a valid actor are audited with `outcome: "error"`.

**3.2.1-fork: non-ledger sources.** The same `POST /decide` accepts `source` (default `ledger`): `ledger` = the six ledger card kinds; `group` = Deep Group `cli_approval` / `task_delegation` whose `status === "pending_auth"` (decisions `once` / `session` / `reject`); `host-approval` = the host `approval/request` waterfall (decisions `approve` -> `allowed-once`, `reject`, `cancel`); `host-question` = the host `user-questions/request` waterfall (decisions `answer` with `answers: [{id, selected: [optionLabel], custom?}]` or map, `skip`, `approve` / `reject` for `intent.kind === "approval"`). `GET /pending` and `GET /card` include every source with `source`, `matrix: {ruleId, disposition, dispositionLabel}` and (for ledger) `featureEnabled`. Watch `pending-card` events carry `source` and `matrix` too. Both host waterfall listeners register with `global + prepend` and race the browser/remote answerer through `next()`; a delegate result of `unavailable` (approval) or `NO_PROVIDER` (user-questions) is not an answer, so the wait for Muse or abort continues and the browser UI still receives every request.

See [docs/card-matrix.md](card-matrix.md) for the full card-type × disposition matrix (single source of truth: `lib/headless/matrix.mjs`, generated document and a consistency test).

Subagent question cards (`to: "parent"`) are listed by `pending` and `card` with `to: "parent"` and `parentSessionId`; answer them with `decision: "answer"` against the child's `sessionId`. Their `reviewText` includes `to: parent (subagent question)`.

### Task status body (`GET /task`)

Response fields:

- `task`: `status` (`none` / `pending` / `confirmed` / `was-confirmed` / `done` / `dropped`), `current` version, `title`, `rev`, `rounds`, `paused`, `hold`, `draft`, `closed`, `closedVerdicts` (the last `task action=complete` verdict list recovered from the conversation log when a closed task is read), `version`, `items` (each item with `done: { at, evidence }` when marked), `checks` / `verdicts` (goal and acceptance items with `pass`, `evidence`, `at`), `progress` (`done`, `total`, `open`, `goals`, `acceptance`), `readyToComplete`, `closedTasks`, `messageCount`.
- `execution`: `state` (`active` / `paused` / `waiting` / `stopped` / `none`), `hasHold`, `holdReason`, `holdSource`, `isStopped`, `waitingCount`, `needsReconfirm`, `rev`.
- `cards`: waiting cards summary (`cardId`, `rev`, `kind`, `title`, optional `to: parent`).
- `agent`: id, status, cwd, preset, optional origin/parentSessionId.

Use `resume=1` to load a persisted conversation that is not live.

### Task control body (`POST /task`)

```json
{
  "sessionId": "dsh-...",
  "op": "resume",
  "rev": 7,
  "actor": "big-fat-fish",
  "reason": "optional pause reason"
}
```

- `op: "pause"`: records a lasting hold with `source: "headless"` and the optional `reason`. Pausing is idempotent; a stale `rev` still pauses.
- `op: "resume"`: releases the hold or stopped state. `rev` is required by the command; when omitted in the request the service uses the current task rev and the command still rejects stale revs. Starts at most one continuation round.
- `op: "cancel"` (alias `request-drop`): posts the cancel adjustment card like the panel. Apply that card with `decide` (`decision: "apply"`) to close the task. `rev` defaults to the current rev.
- `actor` is required. Missing `actor` is rejected before any command; failures with an actor are audited.
- Responses include `op`, `commandOp`, `rev`, `commandId`, `result`, `task`, `cards`, `audit`.

### Create body (`POST /create`)

```json
{
  "actor": "big-fat-fish",
  "cwd": "/workspace/project",
  "prompt": "Build the report and attach evidence"
}
```

Creates a new conversation with `agentPreset: "deep-ptc"` through the host Session controller, then sends `prompt` as its first queued user message. `cwd` and `workspaceId` are mutually exclusive; omit both for the host default directory. Omit `prompt` to only create the conversation. Returns `sessionId`, `agentPreset`, `agent` (when live), `prompt`, and the audit entry.

### Message body (`POST /message`)

```json
{
  "sessionId": "dsh-...",
  "actor": "big-fat-fish",
  "text": "Also check the changelog",
  "mode": "steer",
  "summary": "optional notice summary"
}
```

`mode` defaults to `steer` (next-step input; starts a turn when idle). `queue` delivers at the next-turn boundary. The message uses source kind `deep-ptc-headless` and is admitted by the step gate without retiring waiting cards or demoting the confirmed task card. The response reports `cardsBefore` and `cardsAfter` so callers can verify waiting cards were not locked.

### Group status (`GET /group`)

Returns `{ ok, sessionId, enabled, agent, state }`. `state` is the Deep Group manager snapshot (`members`, `threads`, `cards`, `authorizations`, `pendingAuth`, `awake`, `team`, `execution`, `workspaceInfo`, ...). When Deep Group is not mounted it returns `{ ok: true, enabled: false, state: null }`. Use `resume=1` for a persisted conversation.

## CLI

`bin/deep-ptc-headless.mjs` is installed as `deep-ptc-headless`:

```bash
# Read
node bin/deep-ptc-headless.mjs health
node bin/deep-ptc-headless.mjs pending
node bin/deep-ptc-headless.mjs show --session <sessionId>
node bin/deep-ptc-headless.mjs task status --session <sessionId> [--resume]
node bin/deep-ptc-headless.mjs group --session <sessionId> [--resume]
node bin/deep-ptc-headless.mjs audit --limit 20 --session <sessionId>

# Decide cards (--actor required)
node bin/deep-ptc-headless.mjs confirm --session <sessionId> --actor big-fat-fish --comment "G/C/A reviewed"
node bin/deep-ptc-headless.mjs revise  --session <sessionId> --actor big-fat-fish --note "split C2" --item-note C2="name the changelog file"
node bin/deep-ptc-headless.mjs answer  --session <sessionId> --actor big-fat-fish --set q1=a
node bin/deep-ptc-headless.mjs apply   --session <sessionId> --actor big-fat-fish
node bin/deep-ptc-headless.mjs reject  --session <sessionId> --actor big-fat-fish --note "not now"
node bin/deep-ptc-headless.mjs start   --session <sessionId> --actor big-fat-fish
node bin/deep-ptc-headless.mjs act     --session <sessionId> --actor big-fat-fish --key deploy --values '{"plan":"vps"}'
node bin/deep-ptc-headless.mjs dismiss --session <sessionId> --actor big-fat-fish --said "not now"

# Task control (--actor required; top-level aliases pause/resume/cancel also work)
node bin/deep-ptc-headless.mjs task pause  --session <sessionId> --actor big-fat-fish --reason "waiting for test"
node bin/deep-ptc-headless.mjs task resume --session <sessionId> --actor big-fat-fish [--rev N]
node bin/deep-ptc-headless.mjs task cancel --session <sessionId> --actor big-fat-fish [--rev N]

# Create a deep-ptc conversation and dispatch; send a supplement
node bin/deep-ptc-headless.mjs create --actor big-fat-fish --cwd /workspace/project --prompt "Do the task"
node bin/deep-ptc-headless.mjs message --session <sessionId> --actor big-fat-fish --text "Also check X" [--mode steer|queue]
```

If `--card`/`--rev` are omitted, the card CLI uses the sole waiting card in that conversation; with several waiting cards it asks for `--card ID [--rev N]`. Global flags: `--url`, `--token`, `--token-file`, `--json`. Env: `DEEP_PTC_HEADLESS_URL`, `DEEP_PTC_HEADLESS_TOKEN`, `DEEP_PTC_HEADLESS_TOKEN_FILE`, `DEEP_PTC_ACTOR`, `DSH_HOME`.

## Auto-confirm policy (default OFF, whitelist only)

Auto-confirm is never unconditional:

1. `DEEP_PTC_AUTO_CONFIRM=1` (or the policy file's `autoConfirm.enabled: true`) turns the engine on; it is **off** when neither is set. `DEEP_PTC_AUTO_CONFIRM=0` forces it off.
2. It does nothing without an explicit whitelist: `DEEP_PTC_AUTO_CONFIRM_WHITELIST=<sid1>,<sid2>` and/or `autoConfirm.whitelist` entries in the policy file.
3. Only `taskconfirm` cards in a whitelisted conversation are auto-confirmed, and only when all safety checks pass: not `requiresHostShutdown`, no external coordinator, has at least one goal and one acceptance item, and item count within `maxItems` (default 100).
4. Question cards are auto-answered only by an exact `autoAnswer` rule (conversation id + card id + answers). They are never auto-answered by the whitelist alone.
5. Every auto decision and every skipped safety check is audited with `actorSource: "policy"`, `policyRule`, and `via: "policy"`.

Policy file (default `$DSH_HOME/deep-ptc-headless-policy.json`, override `DEEP_PTC_POLICY_FILE`):

```json
{
  "autoConfirm": {
    "enabled": false,
    "whitelist": [
      { "sessionId": "dsh-...", "actor": "policy:auto-confirm", "cardKinds": ["taskconfirm"], "maxItems": 100 }
    ]
  },
  "autoAnswer": [
    { "sessionId": "dsh-...", "cardId": "question-1", "answers": { "q1": "a" }, "actor": "policy:auto-answer" }
  ]
}
```

## Audit log

Default: `$DSH_HOME/logs/deep-ptc-headless-audit.jsonl` (mode `0600`; override `DEEP_PTC_AUDIT_LOG`). JSONL records include:

- `id`, `time`, `event` (`decision` / `policy-skip` / `taskcontrol` / `create` / `message`)
- `actor`, `actorSource` (`request` / `policy`), optional `policyRule`
- Card decisions: `sessionId`, `cardId`, `rev`, `cardKind`, `cardTitle`, `cardDigest` (SHA-256 of the snapshot the reviewer saw), `snapshot` (full reviewable card content), `decision`, `requested`, `via`, `outcome`, `httpStatus`, `resultText`, `error`/`errorCode`, `commandId`, `durationMs`, `remote`, `principal`
- Task control: `sessionId`, `op`, `commandOp`, `requested` (`rev`, `reason`, `comment`), `via: "headless"`, `outcome`, `httpStatus`, `resultText`, `commandId`, `taskBefore`, `taskAfter`, `cards`, `durationMs`, `remote`, `principal`
- Create: `sessionId`, `requested` (`cwd`/`workspaceId`, `agentPreset`, `prompt`), `agentPreset`, `prompt`, `outcome`, `httpStatus`
- Message: `sessionId`, `requested` (`text`, `mode`, `comment`), `mode`, `messageId`, `sourceKind: "deep-ptc-headless"`, `cardsBefore`, `cardsAfter`, `task`, `outcome`, `httpStatus`

The audit log is checked writable before a write is applied; a broken audit path refuses the write (503) instead of allowing an unaudited action.

## Pending-card watch channel (Big Fat Fish card guard)

**3.2.1-fork full-surface coverage.** Every waiting surface is announced with its complete `reviewText` and its matrix disposition — no card type hangs silently: the six ledger kinds (also when `featureEnabled: false`), Deep Group `cli_approval` / `task_delegation` (`pending_auth`), host `approval/request`, host `user-questions/request` (incl. `intent.kind: approval`, `plan-review`, timed-out `continued`). See [docs/card-matrix.md](card-matrix.md) for the full matrix and judgment fields.

Deep PTC can stop mid-run when a card waits for the user (task confirmation, question, task adjustment, interactive card). `GET /pending` and `GET /card` are pull-only: a caller has to ask. The watch channel is the push path so a Big Fat Fish patrol script learns about the new card promptly.

### Event queue and long poll

- Event log (file queue): `$DSH_HOME/logs/deep-ptc-headless-watch.jsonl` (0600; override `DEEP_PTC_WATCH_LOG`). Append-only JSONL, one event per line.
- Event fields: `v`, `seq` (global monotonic cursor), `time`, `type` (`pending-card` / `card-cleared`), `sessionId`, `cardId`, `rev`, `kind`, `title`, `digest`, `reviewText` (complete G/C/A/questions/adjust rows, same text as `GET /card`), `card` (snapshot), `task`, optional `to: parent`, `agentStatus`.
- A `pending-card` event is emitted once when a card version becomes waiting (duplicate ledger events do not repeat it). `card-cleared` says a previously announced card is no longer waiting.
- Read by cursor: pass the last `seq` you processed as `after`.

HTTP (same Bearer auth as every /deep-ptc/headless/* route):

```
GET /deep-ptc/headless/watch?after=<seq>&wait=<ms>&sessionId=<optional>&limit=<n>
```

- `after` omitted = start at the tail (`cursor == latestSeq`, no backlog). `after=0` replays from the first event.
- `wait` is a long-poll wait in ms (0..30000): the request blocks until an event after `after` exists, then returns; on timeout `events: []`. No need to busy-poll.
- Response: `{ ok, cursor, latestSeq, events, waitedMs }`. Set the next `after` to `cursor`; `limit` default 200.
- `reviewText` is the complete card text and `card` + `task` are the same snapshot as `GET /card`: no second read is needed to triage. Decide with the normal `POST /decide` (actor + audit required, unchanged). Watching is read-only and needs no actor.

### Big Fat Fish patrol script

`bin/deep-ptc-watch.mjs` (installed as `deep-ptc-watch`) is the Big Fat Fish-side patrol script: `deep-ptc-headless watch` with the watch defaults:

```bash
# one shot: print new events after the saved cursor (--json = raw events incl. reviewText)
deep-ptc-watch --cursor-file ~/.dsh/deep-ptc-watch/cursor.json --wait 30000 --json

# follow forever: long poll; append every event to the inbox queue
deep-ptc-watch --follow --cursor-file ~/.dsh/deep-ptc-watch/cursor.json --inbox ~/.dsh/deep-ptc-watch/inbox.jsonl

# the same via the standard CLI
deep-ptc-headless watch --after 0 --wait 30000 --json
```

`--cursor-file` persists the last seq; `--inbox` appends `{...event, receivedAt}` lines. Each inbox line has everything to decide:

1. read `reviewText` (full G/C/A etc.);
2. call `deep-ptc-headless confirm --session <sessionId> --card <cardId> --rev <rev> --actor big-fat-fish --comment "..."` (or `answer` / `apply` / `reject` / `act` / `dismiss` / `start` — see the decide table);
3. the decision wakes the waiting step exactly like a web-UI click.

### Local guard service (fn36 host + container resident)

A container-resident daemon plus a host systemd timer keep the watch loop alive across a dsh container restart:

- daemon: `/home/dsh/.dsh/bin/deep-ptc-watch-guard.mjs` (source: `scripts/deep-ptc-watch-guard.mjs`), pid `/home/dsh/.dsh/deep-ptc-watch/guard.pid`, log `/home/dsh/.dsh/logs/deep-ptc-watch-guard.log`; loops `GET /deep-ptc/headless/watch?after=<cursor>&wait=25000` and appends events to `/home/dsh/.dsh/deep-ptc-watch/inbox.jsonl`; cursor `/home/dsh/.dsh/deep-ptc-watch/cursor.json`, state `/home/dsh/.dsh/deep-ptc-watch/guard.state.json`.
- host systemd: `deep-ptc-watch-guard.timer` (every 1 min) → `deep-ptc-watch-guard.service` → `/usr/local/sbin/deep-ptc-watch-guard.sh`, which via `docker exec dsh` checks/restarts the daemon (covers container restarts).
- check: `systemctl status deep-ptc-watch-guard.timer`; `docker exec dsh cat /home/dsh/.dsh/deep-ptc-watch/guard.state.json`; tail the inbox.

The guard only notifies: it never calls `/decide`; auto-confirm stays OFF by default.

## Headless operation matrix (README/docs audit)

| Capability | Status | Notes |
|---|---|---|
| Read waiting cards + full G/C/A/K card review | Existing | `pending`, `card`, `show` |
| Task confirm / revise | Existing | `decide` `confirm` / `revise` |
| Question, task-ask, adjust, interactive and sleep-confirm card decisions | Existing (verified) | `decide` `answer` / `apply` / `reject` / `act` / `dismiss` / `start` |
| Whitelist auto-confirm policy (default off) | Existing | policy file / env |
| Task status, progress, evidence and verdict read | Added | `GET /task`; CLI `task status` |
| Task pause / resume / cancel | Added | `POST /task` via `deep-ptc-taskcontrol`; CLI `task pause|resume|cancel`; cancel posts the same adjustment card as the panel |
| Create a new deep-ptc conversation and dispatch work | Added | `POST /create` via host Session controller (`agentPreset: deep-ptc`) + first prompt; CLI `create` |
| Steer / supplementary message without locking cards | Added | `POST /message` with source `deep-ptc-headless`; gate admits it, ledger does not interrupt waiting cards, task card is not demoted |
| Subagent question cards | Added / verified | `pending` and `card` expose `to: parent` + `parentSessionId`; `decide` answers them; tested |
| Deep Group state read | Added | `GET /group`; CLI `group` |
| Pending-card watch channel (file queue + long poll + patrol script) | Added 3.0.5 | `GET /deep-ptc/headless/watch`; `deep-ptc-watch` patrol CLI; `deep-ptc-watch-guard` local service; events carry full `reviewText` |
| 3.2.1-fork 全卡面守卫：矩阵 + 非账本卡面 watch/decide | Added 3.2.1-fork | `lib/headless/matrix.mjs` + `docs/card-matrix.md`; watch covers Deep Group pending_auth, host approval/request, host user-questions/request, feature-disabled ledger cards; `POST /decide source=...` |
| Completion acceptance confirmation | Not available (by design) | The current task system has no user-side completion/acceptance action: the model closes a task only through `task action=complete` with an all-pass verdict and evidence for every goal/acceptance item. The headless channel reads the verdicts/closed state in `GET /task` but does not forge a completion or add a second acceptance state. |
| Project-card proposals, settings, creative mode, virtual DSH, skill manager, notifications | Not part of this headless surface | These are UI/settings flows; no headless endpoint was added in 3.0.5. |
