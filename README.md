# t3bot

> **Status: Early, rough prototype (`v0.3.0`, slim core).** Sharing the idea and working code as-is under the MIT License — feel free to take, adapt, or completely rewrite any part of it.

A calm, mobile-friendly **permanent bot chat layer** built on top of unmodified **[T3 Code](https://github.com/pingdotgg/t3code)** — without forking it.

> **T3 Code stays for building.** `t3bot` gives each named bot **one endless chat**, short user-confirmed memory, shared Markdown notes, routines, and single-use approval cards — while delegating browser, secrets, and deep IDE controls straight back to T3 Code.

## Core Idea

Instead of managing lots of temporary coding threads, each bot feels like a persistent teammate:

- **One endless chat per bot (`continuity.ts`):** Automatic thread rollover on `config_changed`, `message_limit`, `char_limit`, `rate_limit` (with optional single-hop `fallbackModel`), or `thread_not_found`, `"<Bot> Chat"` thread titles, and `settleThread` cleanup.
- **Short editable memory (`bot_memory`, SQLite):** User-confirmed rules per bot (*about you*). Editable, deletable, and re-synced once when changed — never silently auto-written from web or tool output.
- **Shared jailed Markdown notes (`.data/notes/`):** Plain Obsidian-compatible `.md` folder shared across bots (*knowledge*), confined via `lstat` / `O_NOFOLLOW` + `realpath` jail, max 256 KB, atomic writes, no delete/move, wrapped as untrusted data.
- **Single-use approval cards:** Content-bound (`contentHash`, `cardId`) Hold-to-Confirm cards emitted via a small MCP tool (`cards-mcp.ts`) for sensitive actions (`approve_once` / `deny`).
- **Native T3 MCP upload bridge:** File and image attachments flow via `prepare -> POST -> send` (with discard on failure).
- **Routines & workflows:** Deterministic HTTP heartbeat checks plus `t3 workflow` and secret-redacted webhook hooks.
- **Automatic upstream leverage:** Every T3 Code update (new models, providers, MCPs, ACP support, workflow features, usage APIs) flows into `t3bot` automatically.

## What `t3bot` Deliberately Leaves to T3 Code

No Git diff viewer, file tree, terminal, provider/MCP config editor, custom browser container, custom secret vault, voice backend, or multi-user RBAC. Use T3 Code's built-in `preview_*` browser, `request_secret` cards, and full UI whenever you need them.

## Layout

```text
t3bot/
├── packages/
│   ├── contracts/      # Shared TypeScript contracts (BotProfile, Card, Approval, T3Adapter)
│   ├── t3-adapter/     # Single isolated bridge to T3 Code (WS + CLI + MCP upload bridge)
│   ├── kernel/         # SQLite store, endless-chat continuity, notes jail, policy, cards MCP, routines, HTTP/SSE server
│   └── web/            # Zero-build mobile-first PWA (Today, Team, Routines, Library, Bot Builder)
├── examples/           # Sample bot profiles (scout, operator, runner)
└── deploy/             # Generic nginx reverse proxy example
```

Further docs:
- [ROADMAP.md](./ROADMAP.md) — Slim-core scope and optional future extensions
- [ARCHITECTURE.md](./ARCHITECTURE.md) — Design boundaries & verified T3 Code surface
- [CONTRIBUTING.md](./CONTRIBUTING.md) · [SECURITY.md](./SECURITY.md)

## Quick Start

Requires **Node.js >= 22** and zero external npm dependencies (a running `t3` server enables live thread dispatch):

```bash
# 1. Run unit tests (122 unit tests)
npm test

# 2. Verify live T3 Code integration contract
npm run smoke
# Strict WebSocket verification:
T3BOT_T3_TOKEN_PATH=/path/to/0600-session.token npm run smoke -- --require-ws

# 3. Start t3bot kernel + web UI on http://127.0.0.1:3890
npm start

# Optional: run the stdio MCP card emitter tool for T3 Code agents
T3BOT_DB_PATH=.data/t3bot.sqlite npm run mcp:cards
```

Optional environment variables:

```text
T3BOT_HOST=127.0.0.1
T3BOT_PORT=3890
T3BOT_ALLOWED_HOSTS=host.example        # extra allowed Host headers (e.g. Tailnet)
T3BOT_REQUIRE_PAIRING=1                 # force pairing session even behind reverse proxy
T3BOT_DATA_DIR=.data                    # SQLite DBs, jailed .data/notes/, 0600 auth state
T3BOT_NO_SEED=1                         # start without demo sample missions
T3BOT_DEFAULT_PROJECT=/path/to/project  # enables live thread dispatch
T3BOT_T3_TOKEN_PATH=/path/to/0600.token # enables live WS approvals & SSE sync
T3BOT_BOTS_DIR=/path/to/custom/bots
```

## Security Baseline

- **Never embed T3 Code in an iframe** or strip its `X-Frame-Options` / CSP headers.
- **Single-use approvals only** for sensitive actions (`approve_once` / `deny`, SHA-256 `contentHash` binding).
- **No silent memory poisoning:** `bot_memory` is user-confirmed; Markdown notes are strictly jailed and treated as untrusted data.
- **Zero private defaults:** All URLs, tokens, and bot definitions live outside the repo.

## License

[MIT](./LICENSE)
