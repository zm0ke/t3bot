# t3bot Roadmap (Slim Core)

> **Core idea:** A calm, mobile-friendly chat layer on top of unmodified **T3 Code** where every bot has **one endless chat** (automatic thread rollover, fallback model on rate limit, `settleThread`), its own **personality**, and its own **scope**.

## What `t3bot` Owns
- **Endless chat per bot:** Auto-rollover (`config_changed`, `message_limit`, `char_limit`, `rate_limit`, `thread_not_found`), `"<Bot> Chat"` thread titles, `settleThread` cleanup, and file/image uploads via local disk path handoff.
- **Memory (`bot_memory`, SQLite):** Short user-confirmed rules per bot (*about you*). Editable, deletable, re-synced once whenever changed (never auto-written from web/tool output).
- **Notes (`.data/notes/`, `LocalMarkdownNotesStore`):** Plain Markdown folder shared across bots (*knowledge*, Obsidian-compatible). Confined via `lstat` + `realpath` jail, `.md` only, max 256 KB, no delete/move, wrapped as untrusted data.
- **Skills (`Library`):** Reusable step-by-step instructions.
- **Approvals & T3 Bridge:** Single-use Hold-to-Confirm approval cards (`contentHash`, `cardId` binding), `t3 workflow` + secret-redacted webhook hooks, deterministic HTTP heartbeat routines.

## What `t3bot` Deliberately Delegates to T3 Code (Removed From Core)
- **Browser / Computer** (`computer/`, `browser.ts` removed) → use T3 Code's built-in `preview_*` / `t3 browser` (supports profiles, live human takeover, and user-only HTTP sign-in).
- **Secrets / Vaults** (`vault.ts` removed) → use T3 Code's built-in `request_secret` cards (`secretRef` / `{ stored: true }`).
- **Voice backend** (`voice.ts` removed) → browser speech dictation only; approvals remain strictly `tap_only`.
- **Multi-user RBAC** (`rbac.ts` removed) → single-user loopback/Tailscale pairing by default.
- **IDE panels** (diffs, file trees, terminals, MCP/provider config) → link out to T3 Code.

## Optional Future Extensions (Phase 5B — Never Mandatory)
- **Honcho adapter (`read + propose` only):** env-configured URL/token; suggestions require user confirmation into `bot_memory`.
- **Remote Obsidian MCP adapter:** env-configured MCP URL with strict read/search/draft allowlist (no delete).
- **Remote file upload bridge:** when `t3bot` and `t3` run on different hosts.
- **Inline chat memory proposals:** subtle non-blocking suggestion line under bot replies (`Remember: "…" · Save · Ignore`).
