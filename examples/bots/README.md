# Example bots

Starter bot profiles for `t3bot`. Drop your own `*.json` profiles into a directory of your choice and point the kernel at it:

```bash
T3BOT_BOTS_DIR=/path/to/my-bots npm start
```

The kernel loads every `*.json` file in that directory (defaults to this folder). Each profile is declarative data — no scripts, no secrets, no tokens.

## Included profiles

| File | Bot | Gear | Vault | What it does |
|---|---|---|---|---|
| [`scout.json`](./scout.json) | **Scout** — Research Assistant | `read` via `blood-browser` | `none` | Reads public pages, compares options, returns structured `choice` cards. Never logs in, never touches credentials, never sends messages. |
| [`operator.json`](./operator.json) | **Operator** — Inbox & Ops | `none` | `1password` (vault `t3bot-ops`) | Triages tasks, prepares email/message drafts, and pauses for a single-use approval before anything leaves the system. |
| [`runner.json`](./runner.json) | **Runner** — Web Tasks | `interactive` via `chromium-novnc` | `1password` (vault `t3bot-web`) | Runs multi-step tasks in an isolated Chromium container and requests a human takeover via a `live_screen` card for logins, 2FA, or CAPTCHAs. |

A YAML equivalent of Scout is kept at [`../scout.bot.yaml`](../scout.bot.yaml) for reference; the kernel loads JSON only.

## Field reference

| Field | Type | Required | Notes |
|---|---|---|---|
| `id` | string | yes | Unique, stable, lowercase kebab-case identifier. |
| `name` | string | yes | Display name. |
| `role` | string | yes | Short role label shown on the Team screen. |
| `avatar` | string | no | Two-letter initials fallback for the avatar. |
| `description` | string | yes | Plain-language scope. Write it as a safety contract too (what the bot never does). |
| `model` | object | no | `{ provider?, model?, options? }`. Leave unset to inherit T3 Code's active default dynamically. |
| `t3Project` | string | no | T3 Code project path/id used as execution context when a mission needs one. |
| `allowedTiers` | string[] | yes | Action tiers the bot may execute on its own: `read`, `draft` (see below). |
| `approvalRequiredTiers` | string[] | yes | Tiers that must stop at an `approval` card. Use `["commit"]`. |
| `workflows` | string[] | yes | T3 Code workflow names this bot may start (may be empty). |
| `browser` | object | yes | Browser gear policy (see below). |
| `vault` | object | yes | Credential broker policy (see below). |

### Action tiers

- **`read`** — Autonomous within allowed tools and domains. Fetching public pages, summarising, inspecting state. No side effects.
- **`draft`** — Autonomous preparation with no external side effects. Draft emails, proposals, comparison tables, proposed edits.
- **`commit`** — Anything with real-world side effects: sending email/messages, submitting forms, payments, deletions, logins, production deploys, or using a vault secret. Requires a single-use `approval` card (`approve_once` / `deny`). There is no "always allow".

`allowedTiers` lists tiers the bot may run without a prompt; `approvalRequiredTiers` lists tiers gated by an approval card. Keep `commit` in `approvalRequiredTiers` for every bot.

### Browser gears

| `browser.gear` | Driver | Credentials | Use for |
|---|---|---|---|
| `none` | — | not applicable | Chat, drafting, API/tool-only work. |
| `read` | `blood-browser` (experimental) | `allowCredentials` must be `false` | Anonymous, read-only page extraction. Never receives logins, cookies, or vault items. |
| `interactive` | `chromium-novnc` | `allowCredentials: true` allowed | Authenticated apps, multi-step clicks, logins, 2FA, CAPTCHAs. Runs per bot in its own isolated container; human takeover happens through a `live_screen` card. |

Optional `browser.allowedDomains`: string array of hostnames the bot may visit (recommended for `read` bots).

### Vault broker

| Field | Type | Notes |
|---|---|---|
| `vault.driver` | `"none"` \| `"1password"` | Default is `none`: the bot has zero credentials. |
| `vault.accountRef` | string | **Reference name only** for the bot's own 1Password service account. Never a token, vault ID, or secret value. |
| `vault.allowedVaults` | string[] | Minimal, dedicated vaults this bot may read from. Never a personal or shared master vault. |
| `vault.requireApprovalOnUse` | boolean | Keep `true`. A secret is fetched only after an explicit single-use approval. |

Use one 1Password service account per bot, scoped to only that bot's vault. Service account tokens are configured on the host (environment or `0600` file), never in profile files.

## Creating a new bot

1. Copy the closest example to `my-bot.json` and change `id`, `name`, and `role`.
2. Start with the least privilege: `allowedTiers: ["read", "draft"]`, `approvalRequiredTiers: ["commit"]`, `browser.gear: "none"` or `"read"` with `allowCredentials: false`, and `vault.driver: "none"`.
3. Only add `interactive` browser access or a scoped 1Password vault when the bot's job genuinely requires it.
4. Validate the JSON and restart with `T3BOT_BOTS_DIR=/path/to/my-bots npm start`.
