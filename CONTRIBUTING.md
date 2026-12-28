# Contributing to t3bot

Thanks for helping build `t3bot` — an open-source digital coworker layer on top of an unmodified [T3 Code](https://github.com/pingdotgg/t3code) server. Contributions are accepted under the project's [MIT License](./LICENSE).

## Development setup

Requirements:

- **Node.js >= 22** (TypeScript is executed directly via Node's built-in type stripping — there is no build step)
- **Zero npm dependencies.** Do not run `npm install` for runtime code, and do not add frameworks, bundlers, or UI libraries without discussing it in an issue first.
- A running `t3` server is only needed for the live `npm run smoke` check. The kernel, web UI, and unit tests run without it.

```bash
git clone <your-fork-url> t3bot
cd t3bot

# 1. Unit tests (built-in Node test runner, no T3 server required)
node --test

# 2. Live T3 Code contract check (requires a running t3 server)
npm run smoke

# 3. Start the kernel + web UI on http://127.0.0.1:3890
npm start
```

Useful environment variables for local development are documented in [README.md](./README.md) (`T3BOT_HOST`, `T3BOT_PORT`, `T3BOT_DEFAULT_PROJECT`, `T3BOT_T3_TOKEN_PATH`, `T3BOT_BOTS_DIR`).

## Package layout

| Package | Responsibility |
|---|---|
| `packages/contracts` | Shared TypeScript types: `BotProfile`, `Mission`, `Card` variants, `ApprovalDecision`, `BrowserDriver`, `VaultDriver`, `T3Adapter`. Change contracts first, then adapt callers. |
| `packages/t3-adapter` | The **only** module allowed to talk to T3 Code (WebSocket, CLI, MCP). Isolates upstream protocol churn behind typed methods. |
| `packages/kernel` | Local HTTP server on `127.0.0.1:3890`: bot registry, mission router, policy and approval gates, vault broker, browser manager. |
| `packages/web` | Zero-build, mobile-first PWA served as static files (`public/index.html`, `app.js`, `styles.css`). No bundler, no framework. |
| `examples/bots` | Starter bot profiles (`scout.json`, `operator.json`, `runner.json`). See [examples/bots/README.md](./examples/bots/README.md). |

Only `@t3bot/t3-adapter` may import or shell out to T3 Code internals. If upstream changes, the fix should land in one place and be covered by `npm run smoke`.

## Anti-feature-creep rule

**Do not rebuild T3 Code IDE panels inside `t3bot`.**

If a proposed screen looks like a Git diff viewer, file tree, terminal, raw MCP/provider editor, or model-tuning dashboard, it does not belong here. Emit a `link` card with `"target": "t3code"` so the user opens T3 Code directly.

The same boundary applies to embedding: never put T3 Code's web UI in an iframe and never strip its `X-Frame-Options` / CSP headers.

## Running tests

```bash
node --test
```

- Uses Node's built-in test runner. Name files `*.test.ts` or `*.test.js` (Node's default discovery patterns) and place them next to the code or under a `test/` directory.
- Tests must be **hermetic**: no network access, no running T3 server, no real credentials, and no writes outside temporary directories.
- `npm run smoke` is a live contract check against a running `t3` server (`t3 v0.1.18` is the verified baseline). Run it after touching `packages/t3-adapter` and mention the result in your PR.

CI runs `node --test`, validates JSON in `package.json` and `examples/bots/*.json`, and scans tracked files for secret tokens.

## Pull request expectations

- **Small and focused.** One concern per PR; keep unrelated refactors out.
- **No secrets, ever.** Never commit session tokens, approval tokens, API keys, `.env` files, private keys, token files, or personal vault identifiers. Bot profiles reference secrets by name only (`accountRef`, `T3BOT_T3_TOKEN_PATH`) — never by value. Use obvious placeholders in docs and tests. `.gitignore` already covers `.env*`, `*.token`, `*.key`, `*.pem`.
- **Single-use approvals only.** Sensitive actions use the `commit` tier and an `approval` card with `approve_once` / `deny`. Do not add session-wide grants, "remember this choice", silent auto-approval, or wildcard allowlists. Approvals are consumed once and never reused.
- **Do not weaken browser isolation.** Read-only browser gears must remain credential-free (`allowCredentials: false` must not be silently ignored). Interactive browser state is per bot and never shared.
- **Keep profiles declarative.** Bot configuration is JSON (optionally YAML for hand-written examples, mirrored to JSON). No executable hooks or inline scripts in bot profiles.
- **Zero new runtime dependencies** unless the PR explains why the Node 22 standard library is insufficient and maintainers agreed first.
- **Valid JSON and clean diffs.** Format with 2-space indentation; do not reformat untouched files.
- **Show your work.** Describe what changed, why, and how you tested it. For UI changes, include before/after screenshots at desktop (1280×720) and mobile (390×844) widths. Note any security-relevant impact explicitly.
- **No workaround comments.** Comment only on *why* something non-obvious is done, never restate what the code does.

## Reporting security issues

Do not open a public issue for vulnerabilities. Follow [SECURITY.md](./SECURITY.md) instead.
