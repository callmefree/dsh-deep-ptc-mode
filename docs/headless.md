# Headless card review and confirmation (Big Fat Fish)

This fork adds a headless channel for Deep PTC cards so an external reviewer (Big Fat Fish) can read the full task card (Goals / Constraints / Acceptance / Context) and decide programmatically, without a browser click. It does **not** auto-confirm by default: the reviewer is the gatekeeper. Auto-confirm is opt-in and only accepts explicitly whitelisted conversations/cards.

## How it works

Deep PTC already settles every card through one host command:

```
/deep-ptc-card-act {"action":"answer","id":"<cardId>","rev":1,"via":"headless","answers":{"decision":"confirm"}}
```

The headless layer reads the same card ledger the web UI renders and applies decisions through the same `deep-ptc-card-act` command path (the host command service, so the conversation log still records `command/run` / `command/done`). Manual headless decisions use `via: "headless"`; whitelist-policy decisions use `via: "policy"`. Both wake the waiting agent through the normal gate.

## Authentication

All `/deep-ptc/headless/*` routes require a dedicated Bearer token:

- Token file: `$DSH_HOME/deep-ptc-headless.token` (created automatically with mode `0600` on plugin load; path overridable with `DEEP_PTC_HEADLESS_TOKEN_FILE`).
- Or environment `DEEP_PTC_HEADLESS_TOKEN` (takes precedence).
- Send `Authorization: Bearer <token>` or `X-Deep-PTC-Token: <token>`.
- Routes use `auth: "anonymous"` at the DSH web-server layer (to avoid browser cookie exchange) and enforce this token themselves. DSH's trusted-Host/Origin fence still applies; use a trusted host such as `http://172.27.0.2:56870`, `http://192.168.1.36:56870`, or the configured public URL.

## HTTP API

Base: `http://172.27.0.2:56870` (or `DEEP_PTC_HEADLESS_URL`).

| Method | Path | Purpose |
|---|---|---|
| GET | `/deep-ptc/headless/health` | Service state, auto-confirm policy summary, audit log path |
| GET | `/deep-ptc/headless/pending[?sessionId=...]` | Waiting cards across live agents (compact list) |
| GET | `/deep-ptc/headless/card?sessionId=...&cardId=...&resume=1` | Full card review: JSON snapshot, digest, `reviewText` (complete G/C/A), task state. Omit `cardId` to get all waiting cards |
| POST | `/deep-ptc/headless/decide` | Apply a decision |
| GET | `/deep-ptc/headless/audit?limit=50&sessionId=...&cardId=...` | Read the audit log |

### Decide body

```json
{
  "sessionId": "session-...",
  "cardId": "task-confirm-1",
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
| `task-confirm` | `confirm` | — |
| `task-confirm` | `revise` | `note` and/or `notes`: `{ "C2": "make this constraint explicit" }` |
| `question` / `task-ask` | `answer` | `answers`: `{ "q1": "optionValue", "q2": ["a","b"], "q3": {"custom":"free text"} }` |
| `task-adjust` | `apply` / `reject` | `skip`: `["r2"]`, `note` |
| `card` (interactive) | `act` / `dismiss` | `key`, optional `values`; `dismiss` accepts optional `said` |
| `sleep-confirm` | `start` / `revise` | `quota`, `note` |

The server rejects stale `rev` values (`409`, with `currentRev`), cards that are not waiting, wrong card kinds, and missing actor. Failed attempts with a valid actor are audited with `outcome: "error"`.

## CLI

`bin/deep-ptc-headless.mjs` is installed as `deep-ptc-headless`:

```bash
# 1. List waiting cards
node bin/deep-ptc-headless.mjs pending

# 2. Read the full task card (G/C/A + quotes + note + task state)
node bin/deep-ptc-headless.mjs show --session <sessionId>

# 3. Decide as the reviewer
node bin/deep-ptc-headless.mjs confirm --session <sessionId> --actor big-fat-fish --comment "G/C/A reviewed"
node bin/deep-ptc-headless.mjs revise  --session <sessionId> --actor big-fat-fish --note "split C2" --item-note C2="name the changelog file"
node bin/deep-ptc-headless.mjs answer  --session <sessionId> --actor big-fat-fish --set q1=a
node bin/deep-ptc-headless.mjs act     --session <sessionId> --actor big-fat-fish --key deploy --values '{"plan":"vps"}'
node bin/deep-ptc-headless.mjs audit --limit 20 --session <sessionId>
```

If `--card`/`--rev` are omitted, the CLI uses the sole waiting card in that conversation; with several waiting cards it asks for `--card ID [--rev N]`. Global flags: `--url`, `--token`, `--token-file`, `--json`. Env: `DEEP_PTC_HEADLESS_URL`, `DEEP_PTC_HEADLESS_TOKEN`, `DEEP_PTC_HEADLESS_TOKEN_FILE`, `DEEP_PTC_ACTOR`, `DSH_HOME`.

## Auto-confirm policy (default OFF, whitelist only)

Auto-confirm is never unconditional:

1. `DEEP_PTC_AUTO_CONFIRM=1` (or the policy file's `autoConfirm.enabled: true`) turns the engine on; it is **off** when neither is set. `DEEP_PTC_AUTO_CONFIRM=0` forces it off.
2. It does nothing without an explicit whitelist: `DEEP_PTC_AUTO_CONFIRM_WHITELIST=<sid1>,<sid2>` and/or `autoConfirm.whitelist` entries in the policy file.
3. Only `task-confirm` cards in a whitelisted conversation are auto-confirmed, and only when all safety checks pass: not `requiresHostShutdown`, no external coordinator, has at least one goal and one acceptance item, and item count within `maxItems` (default 100).
4. Question cards are auto-answered only by an exact `autoAnswer` rule (conversation id + card id + answers). They are never auto-answered by the whitelist alone.
5. Every auto decision and every skipped safety check is audited with `actorSource: "policy"`, `policyRule`, and `via: "policy"`.

Policy file (default `$DSH_HOME/deep-ptc-headless-policy.json`, override `DEEP_PTC_POLICY_FILE`):

```json
{
  "autoConfirm": {
    "enabled": false,
    "whitelist": [
      { "sessionId": "session-...", "actor": "policy:auto-confirm", "cardKinds": ["task-confirm"], "maxItems": 100 }
    ]
  },
  "autoAnswer": [
    { "sessionId": "session-...", "cardId": "question-1", "answers": { "q1": "a" }, "actor": "policy:auto-answer" }
  ]
}
```

## Audit log

Default: `$DSH_HOME/logs/deep-ptc-headless-audit.jsonl` (mode `0600`; override `DEEP_PTC_AUDIT_LOG`). JSONL records include:

- `id`, `time`, `event` (`decision` / `policy-skip`)
- `actor`, `actorSource` (`request` / `policy`), optional `policyRule`
- `sessionId`, `cardId`, `rev`, `cardKind`, `cardTitle`, `cardDigest` (SHA-256 of the snapshot the reviewer saw)
- `snapshot`: full reviewable card content (task items G/C/A/K with quotes, questions/options, adjustment rows, buttons, note, mode, draft)
- `decision`, `requested` (notes/answers/key/values/comment), `via`
- `outcome` (`success` / `error` / `skipped`), `httpStatus`, `resultText`, `error`/`errorCode`, `commandId`, `durationMs`
- `remote` (socket address) and `principal` (when DSH supplies one)

The audit log is checked writable before a decision is applied; a broken audit path refuses the decision (503) instead of allowing an unaudited confirmation.