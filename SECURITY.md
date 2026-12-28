# Security Policy

`t3bot` sits between people, their tools, and an automation runtime. It is early-stage software (Phase 1 MVP) and is held to a conservative security baseline: credentials stay scoped, browsers stay isolated, and destructive actions always need a human.

## Supported versions

| Version | Supported |
|---|---|
| `0.0.1` (Phase 1 MVP) | Yes — current development line |
| Older / unversioned snapshots | No |

## Reporting a vulnerability

**Please do not open a public issue, discussion, or pull request for a security problem.**

Use the repository's private vulnerability reporting channel (GitHub **Security → Advisories → Report a vulnerability**) once the project is published. A dedicated security contact address will be listed here when one is established; until then, GitHub private advisories are the only reporting channel.

Please include:

- Affected version/commit and the surface involved (kernel API, adapter, web PWA, browser driver, vault broker, container image, example bot profile)
- A minimal reproduction or proof of concept
- Expected vs. actual behavior and the impact you believe it has
- Any suggested fix or mitigation
- Sanitized logs or screenshots — **never send real tokens, cookies, passwords, or vault contents**

What to expect:

- Acknowledgement of the report as capacity allows; this is a volunteer-run project
- An initial assessment and severity triage
- Coordinated disclosure: we agree on a timeline with you before any public write-up, and credit reporters who want it

## Threat model

### Assets we protect

- T3 Code session tokens and approval tokens
- 1Password service-account tokens and vault items
- Browser session state (cookies, logins, 2FA sessions)
- Pending approval decisions and their single-use state
- Bot profiles, mission data, and generated cards

### Trust boundaries

| Boundary | Considered untrusted |
|---|---|
| Web PWA ↔ kernel | Browser input, pasted content, crafted API requests |
| Kernel ↔ T3 Code | Upstream protocol changes; T3's own permission model still governs execution |
| Kernel ↔ vault | Vault item values; only fetched after approval |
| Browser drivers ↔ web | Any page the bot visits, including prompt-injection content |
| Bot profiles ↔ kernel | Third-party/shared bot definitions added by users |

### Adversaries and failure modes in scope

- A malicious or compromised web page, email, or document attempting prompt injection to trigger actions or exfiltrate secrets
- A network attacker reaching the kernel because it was bound to a non-loopback interface without additional protection
- A compromised or misconfigured bot profile attempting to read another bot's vault, browser session, or tokens
- An experimental browser engine being handed credentials or cookies
- Accidental leakage of secrets into git, bot profiles, logs, or container images
- Replay or reuse of an approval after it was already consumed

Out of scope: vulnerabilities in T3 Code itself (report upstream), flaws in the hosted model providers, and physical access to an unlocked host.

## Core guarantees

These invariants are part of the contract. A PR that breaks any of them will not be merged.

1. **No iframe embedding, no header stripping.** T3 Code's UI is never embedded in `t3bot`, and its `X-Frame-Options` / `Content-Security-Policy` headers are never proxied away or weakened. Deep developer work is handed off via an `Open in T3 Code` link.
2. **Loopback by default.** The kernel binds `127.0.0.1:3890` unless explicitly reconfigured. Containers publish only `127.0.0.1:3890:3890`; the container internal bind is `0.0.0.0` solely so Docker port publishing works.
3. **Scoped vaults per bot.** `vault.driver` defaults to `none` (zero credentials). A 1Password-enabled bot uses its own service account bound to a minimal dedicated vault — never a personal or shared master vault. Profiles hold reference names (`accountRef`, `allowedVaults`) only, never secret values or tokens.
4. **Read-only browser is credential-free.** `blood-browser` is used strictly for anonymous, read-only page extraction. It must never receive logins, cookies, vault items, or tokens, and `allowCredentials` must remain `false` for the `read` gear. `blood-browser` ships with unaudited TLS/security and is treated as experimental.
5. **Single-use approvals only.** `commit`-tier actions (sending mail, submitting forms with side effects, payments, deletions, logins, production deploys, credential use) require an explicit `approval` card answered with `approve_once` or `deny`. There are no session-wide grants, "always allow" toggles, or silent auto-approvals. An approval is consumed on use and cannot be replayed.
6. **No committed secrets.** Approval tokens, session tokens, vault tokens, cookies, `.env` files, and key material are never committed to git or baked into images. Configuration references them via environment or a `0600` file path (`T3BOT_T3_TOKEN_PATH`, `T3BOT_T3_TOKEN`), and CI scans tracked files for token patterns.
7. **No hardcoded defaults.** No default passwords, tokens, vault IDs, or production URLs are shipped in code, examples, or compose files.

## Hardening notes

- **Loopback binding is not authentication.** Anything that can reach `127.0.0.1:3890` can call the kernel API. Do not expose the port to a LAN or the public internet. For remote access, put it behind an authenticated, TLS-terminating tunnel (for example Tailscale, WireGuard, or an authenticated reverse proxy) and keep T3 Code's own auth in front of its port.
- **Protect token files.** Store T3 session tokens in `0600` files owned by the runtime user and reference them through `T3BOT_T3_TOKEN_PATH`. In Docker, mount them read-only or use compose secrets.
- **One service account per bot.** When granting a bot 1Password access, create a dedicated service account limited to that bot's vault. Revoke and rotate it if the host or profile is compromised.
- **Keep interactive browsers isolated.** `chromium-novnc` containers are for authenticated workflows; give each interactive bot its own container/profile and never mount a personal browser profile or shared password store into it. Treat everything inside that browser as reachable by untrusted web content.
- **Review bot profiles before loading them.** Dropping a JSON file into `T3BOT_BOTS_DIR` grants that bot the listed tiers and vault references. Only load profiles you trust.
- **Rotate on suspicion.** If a token, cookie, or vault item may have leaked, revoke it at the source (T3 Code session, 1Password service account, site session) rather than only deleting the local file.
- **Stay current.** Track Node 22.x security releases and update container base images promptly. Pin container images you deploy.
- **`t3bot` does not sandbox T3 Code.** Tool execution, filesystem access, and command approvals inside T3 Code remain governed by T3's own permission settings. Keep both layers' policies aligned; `t3bot` approvals do not replace T3 Code's.
