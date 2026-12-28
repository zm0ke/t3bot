# t3bot Architecture (Slim Core)

> Early prototype (`v0.3.0`, MIT). Core design goal: keep `t3bot` tiny and ride unmodified **T3 Code** upstream instead of maintaining a fork.

```text
┌────────────────────────────────────────────────────────────────┐
│  @t3bot/web (zero-build mobile-first PWA)                      │
│  Today (Inbox) · Team · Routines · Library · Bot Memory/Notes  │
│  └─ "Open in T3 Code" handoff for diffs, worktrees, terminals  │
└───────────────────────────────┬────────────────────────────────┘
                                │
┌───────────────────────────────▼────────────────────────────────┐
│  @t3bot/kernel                                                 │
│  • Endless-chat continuity (auto-rollover, fallback, settle)   │
│  • User-confirmed bot_memory (SQLite) & jailed Markdown notes  │
│  • Card emitter MCP (cards-mcp.ts) & content-bound approvals   │
│  • Policy checks, pairing auth & HTTP heartbeat routines       │
└───────────────────────────────┬────────────────────────────────┘
                                │
┌───────────────────────────────▼────────────────────────────────┐
│  @t3bot/t3-adapter  (single update boundary)                   │
│  Isolates T3 Code WS / CLI / MCP upload calls                  │
└───────────────────────────────┬────────────────────────────────┘
                                │
┌───────────────────────────────▼────────────────────────────────┐
│  T3 Code (unmodified upstream, verified on v0.1.18)            │
│  Providers · Models · ACP · MCP · Browser · Secrets · Workflows│
└────────────────────────────────────────────────────────────────┘
```

## Verified T3 Code Integration Surface (`v0.1.18`)

All points below were verified against a live `t3 v0.1.18` instance on `127.0.0.1:3773`:

| Surface | Status | Notes |
|---|---|---|
| `GET /ws?orchestrationProtocol=2` | Active (internal) | Bearer session via `t3 auth session issue --scope orchestration:read --scope orchestration:operate`. Used for `subscribeShell`, `getThreadProjection`, `dispatchCommand` (`runtime-request.respond`). |
| `t3 workflow` CLI | Active | Includes `start`, `list`, `show`, `resume`, `cancel`, `signal`, `withdraw`, `questions`, `hooks` (webhook URLs), and `store`. |
| `t3 thread` / `t3 project` / `t3 usage` | Active | Thread lifecycle (`--title`, `settleThread`), live provider/model configuration, JSON usage/limit inspection. |
| `http://127.0.0.1:3773/mcp` | Active | Local MCP endpoint exposed by T3 Code (`t3 mcp url`), also used for native attachment upload (`prepare -> POST -> send/discard`). |
| `preview_*` / `request_secret` | Built into T3 Code | Delegated directly instead of rebuilding browser containers or secret vaults inside `t3bot`. |
| **Iframe embedding of T3 Web UI** | **Blocked** | Server sends `x-frame-options: DENY` and `content-security-policy: frame-ancestors 'none'`. Never strip these headers; use a clean link handoff instead. |

### Protocol Stability Rule

Because `orchestrationProtocol=2` is internal, **only `@t3bot/t3-adapter` speaks to T3 Code directly**. Pair it with `npm run smoke` so breaking field changes fail loudly in one place.

## Endless-Chat Continuity (`packages/kernel/src/continuity.ts`)

Rather than exposing raw threads to the user, each bot maps to one persistent chat backed by automatic thread rollovers:

- **Rollover triggers:** `config_changed`, `message_limit`, `char_limit`, `rate_limit` (single automatic hop to optional `fallbackModel`), and `thread_not_found`.
- **Thread hygiene:** Auto-titles backing threads as `"<Bot> Chat"` and calls `settleThread` when rotating away.
- **Attachments:** Sent via the native T3 MCP upload bridge (`prepare -> HTTP POST bytes -> send`, with discard on failure).

## Memory vs. Shared Notes

Two deliberately simple, separate layers:

1. **`bot_memory` (SQLite):** Short user-confirmed rules per bot (*about you*). Editable and deletable in the UI; re-synced once when changed. Never silently auto-written from web or tool output.
2. **`.data/notes/` (`packages/kernel/src/notes.ts`):** Plain Markdown folder shared across bots (*knowledge*, Obsidian-compatible). Confined via `lstat` / `O_NOFOLLOW` + `realpath` jail, `.md` only, max 256 KB, atomic writes, no delete/move, wrapped as untrusted data.

## Approvals & Action Tiers

- `read` — autonomous within allowed tools/scopes
- `draft` — autonomous (prepare email drafts, proposals, comparisons)
- `commit` — **mandatory single-use approval card** bound to payload SHA-256 `contentHash` and `cardId`; edits invalidate approval (`approve_once` / `deny` only, never silent session-wide grants).

## Structured Cards (`cards-mcp.ts`)

Bots emit typed JSON cards over stdio MCP instead of long walls of markdown: `info`, `choice`, `draft`, `approval`, `progress`, `live_screen`, and `link`. Because cards go through a plain MCP tool, every model and provider supported by T3 Code gets rich UI automatically.

## Anti-Feature-Creep Rule

Browser automation, secret storage, voice backends, multi-user RBAC, Git diffs, file trees, terminals, and raw MCP/provider config editors stay out of `t3bot` and live in T3 Code (linked via `"Open in T3 Code"`).

## Tech Stack

- **Language:** Pure TypeScript / Node.js >= 22 (zero external npm dependencies)
- **Storage:** Built-in `node:sqlite` + plain Markdown files under `.data/notes/`
- **License:** MIT
