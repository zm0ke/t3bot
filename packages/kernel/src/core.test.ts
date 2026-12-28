/**
 * Kernel unit tests (node:test + node:assert/strict, zero external deps).
 * Covers the SQLite store (CRUD, interleaved timeline, idempotency, approval
 * receipts, on-disk mode/WAL), the bot YAML parser, profile/action/browser
 * policy, host/origin/CSRF/pairing auth, vault scoping and approval
 * enforcement, and the t3bot_emit_card MCP tool (in-process + stdio e2e).
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { T3BotStore, computeBotActionHash } from "./db.ts";
import {
  buildHandoffPrompt,
  computeRuntimeConfigHash,
  isRateLimitError,
  isThreadNotFoundError,
  shouldAutoRollover,
} from "./continuity.ts";
import {
  BotProfileValidationError,
  assertBrowserPolicy,
  checkActionPolicy,
  parseBotYaml,
  validateBotProfile,
} from "./policy.ts";
import {
  DEFAULT_APPROVAL_TTL_MS,
  SessionAuth,
  createApprovalChallenge,
  isAllowedHost,
  isAllowedOrigin,
  verifyApprovalNotExpired,
  type ApprovalChallenge,
} from "./auth.ts";
import {
  CardValidationError,
  createCardsMcpServer,
  validateCard,
  type JsonRpcResponse,
} from "./cards-mcp.ts";
import type { ActionTier, ApprovalDecision, BotProfile, Card, Mission } from "../../contracts/src/index.ts";
import { LocalT3Adapter, T3AdapterError } from "../../t3-adapter/src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const scoutYamlSource = await readFile(path.join(repoRoot, "examples/scout.bot.yaml"), "utf8");

function iso(value: string): string {
  return new Date(value).toISOString();
}

function makeMission(id: string, createdAt: string): Mission {
  return { id, botId: "scout", title: `Mission ${id}`, status: "idle", createdAt, updatedAt: createdAt };
}

function makeProfileRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "testbot",
    name: "Test Bot",
    role: "Test",
    description: "Test bot used by the kernel test suite.",
    allowedTiers: ["read", "draft", "commit"],
    approvalRequiredTiers: ["commit"],
    workflows: [],
    browser: { gear: "read", allowCredentials: false },
    vault: { driver: "none", requireApprovalOnUse: true },
    ...overrides,
  };
}

function makeProfile(overrides: Record<string, unknown> = {}): BotProfile {
  return validateBotProfile(makeProfileRaw(overrides));
}

/** Resolves once the spawned kernel prints its listening line; rejects if it dies first. */
function waitUntilListening(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start in time")), 10_000);
    assert.ok(child.stdout, "spawned server must have a piped stdout");
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("t3bot listening")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early with code ${code}`));
    });
  });
}

/** Bootstraps the loopback session + CSRF cookies every authenticated e2e call needs. */
async function sessionHeaders(baseUrl: string): Promise<Record<string, string>> {
  const stateRes = await fetch(`${baseUrl}/api/state`);
  assert.equal(stateRes.status, 200);
  const cookieHeader = stateRes.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const csrfMatch = /t3bot_csrf=([^;]+)/.exec(cookieHeader);
  assert.ok(csrfMatch);
  return {
    "content-type": "application/json",
    cookie: cookieHeader,
    "x-csrf-token": decodeURIComponent(csrfMatch[1]),
  };
}

function baseCard(kind: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `c-${kind}`,
    missionId: "m1",
    botId: "scout",
    kind,
    title: `Card ${kind}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

function validCards(): Array<[string, Record<string, unknown>]> {
  return [
    ["info", baseCard("info", { summary: "All good.", facts: [{ label: "A", value: "1" }] })],
    ["choice", baseCard("choice", { options: [{ id: "o1", title: "One", meta: [{ label: "M", value: "V" }] }] })],
    [
      "draft",
      baseCard("draft", {
        channel: "email",
        recipient: "a@b.c",
        subject: "Hi",
        body: "Hello",
        actions: [{ id: "send", label: "Send", style: "primary" }],
      }),
    ],
    ["approval", baseCard("approval", { tier: "commit", reason: "Send the email", target: "a@b.c", requestId: "req-1" })],
    ["progress", baseCard("progress", { steps: [{ id: "s1", label: "First", status: "done" }] })],
    [
      "live_screen",
      baseCard("live_screen", {
        driver: "chromium-novnc",
        streamUrl: "#novnc",
        requiresHumanTakeover: true,
        reason: "2FA required",
      }),
    ],
    ["link", baseCard("link", { label: "Open", url: "http://127.0.0.1:3890/x", target: "t3code" })],
  ];
}

function captureCardError(card: unknown): CardValidationError {
  try {
    validateCard(card);
  } catch (err) {
    if (err instanceof CardValidationError) return err;
    throw err;
  }
  throw new Error("expected validateCard to throw");
}

function isVaultErrorWithCode(err: unknown, code: string): boolean {
  assert.ok(err instanceof VaultError, `expected VaultError, got: ${String(err)}`);
  assert.equal(err.code, code);
  return true;
}

describe("T3BotStore (SQLite)", () => {
  it("round-trips bots (upsert + list)", () => {
    const store = new T3BotStore();
    const scout = makeProfile({ id: "scout" });
    const runner = makeProfile({
      id: "runner",
      browser: { gear: "interactive", allowCredentials: true },
      vault: { driver: "1password", accountRef: "runner", allowedVaults: ["t3bot-web"], requireApprovalOnUse: true },
    });
    store.upsertBot(scout);
    store.upsertBot(runner);
    assert.deepEqual(
      store.listBots().map((bot) => bot.id),
      ["runner", "scout"],
    );
    store.upsertBot({ ...scout, name: "Scout II" });
    const bots = store.listBots();
    assert.equal(bots.length, 2);
    assert.equal(bots.find((bot) => bot.id === "scout")?.name, "Scout II");
    assert.throws(() => store.upsertBot({ ...scout, id: "" }));
    store.close();
  });

  it("upserts, gets and lists missions; finds them by thread id", () => {
    const store = new T3BotStore();
    store.upsertMission({ ...makeMission("m1", iso("2026-01-01T10:00:00Z")), t3ThreadId: "th-1" });
    store.upsertMission(makeMission("m2", iso("2026-01-01T11:00:00Z")));
    store.upsertMission({ ...makeMission("m3", iso("2026-01-01T12:00:00Z")), botId: "runner" });

    assert.equal(store.getMission("m1")?.t3ThreadId, "th-1");
    assert.equal(store.getMission("missing"), undefined);
    assert.deepEqual(
      store.listMissions().map((mission) => mission.id),
      ["m3", "m2", "m1"],
    );
    assert.deepEqual(
      store.listMissions({ botId: "runner" }).map((mission) => mission.id),
      ["m3"],
    );
    assert.equal(store.findMissionByThreadId("th-1")?.id, "m1");
    assert.equal(store.findMissionByThreadId("nope"), undefined);

    store.upsertMission({
      ...makeMission("m1", iso("2026-01-01T10:00:00Z")),
      status: "working",
      t3ThreadId: "th-1",
      updatedAt: iso("2026-01-01T10:05:00Z"),
    });
    assert.equal(store.getMission("m1")?.status, "working");
    assert.equal(store.getMission("m1")?.createdAt, iso("2026-01-01T10:00:00Z"));
    assert.throws(() => store.upsertMission({ ...makeMission("mx", iso("2026-01-01T10:00:00Z")), status: "flying" }));
    store.close();
  });

  it("interleaves messages and cards chronologically per mission", () => {
    const store = new T3BotStore();
    store.upsertMission(makeMission("m1", iso("2026-01-01T10:00:00Z")));
    store.upsertMission(makeMission("m2", iso("2026-01-01T11:00:00Z")));

    const first = store.appendMessage("m1", "scout", { sender: "user", text: "Find stays." });
    const card = store.appendCard(baseCard("info", { summary: "3 stays" }) as unknown as Card);
    const second = store.appendMessage("m1", "scout", { sender: "bot", text: "Done." });
    store.appendMessage("m2", "scout", { sender: "user", text: "Other mission." });

    const timeline = store.getTimeline("m1");
    assert.equal(timeline.length, 3);
    assert.deepEqual(
      timeline.map((entry) => entry.kind),
      ["message", "card", "message"],
    );
    const seqs = timeline.map((entry) => entry.seq);
    assert.ok(seqs[0] < seqs[1] && seqs[1] < seqs[2], `seq must be strictly increasing: ${seqs.join(",")}`);
    assert.ok(timeline[0].kind === "message" && timeline[0].payload.text === "Find stays.");
    assert.ok(timeline[1].kind === "card" && timeline[1].payload.summary === "3 stays");
    assert.ok(timeline[2].kind === "message" && timeline[2].payload.text === "Done.");
    assert.equal(store.getTimeline("m2").length, 1);
    assert.deepEqual(store.getTimeline("missing"), []);

    const tail = store.getTimeline("m1", { afterSeq: timeline[1].seq });
    assert.equal(tail.length, 1);
    assert.ok(tail[0].kind === "message" && tail[0].payload.text === "Done.");
    assert.equal(store.getTimeline("m1", { limit: 2 }).length, 2);

    assert.ok(first.id.startsWith("msg-"));
    assert.notEqual(first.id, second.id);
    assert.ok(!Number.isNaN(Date.parse(first.createdAt)));
    assert.equal(card.id, "c-info");

    assert.throws(() => store.appendMessage("m1", "scout", { sender: "boss", text: "x" }));
    assert.throws(() => store.appendMessage("m1", "scout", { sender: "user", text: "   " }));
    assert.throws(() => store.appendCard(baseCard("unknown-kind") as unknown as Card));
    store.close();
  });

  it("updates synced message text in place without duplicating timeline rows", () => {
    const store = new T3BotStore();
    store.upsertMission(makeMission("m1", iso("2026-01-01T10:00:00Z")));
    store.appendMessage("m1", "scout", { id: "msg-t3-1", sender: "bot", text: "Partial reply" });
    const updated = store.updateMessageText("m1", "msg-t3-1", "Partial reply — now complete.");
    assert.equal(updated?.text, "Partial reply — now complete.");
    assert.equal(store.updateMessageText("m1", "msg-missing", "nope"), undefined);

    const timeline = store.getTimeline("m1");
    assert.equal(timeline.length, 1);
    assert.ok(timeline[0].kind === "message" && timeline[0].payload.text === "Partial reply — now complete.");
    store.close();
  });

  it("records approval receipts (one row per requestId) and lists them", () => {
    const store = new T3BotStore();
    store.recordApprovalReceipt({
      requestId: "req-1",
      missionId: "m1",
      botId: "scout",
      decision: "approve_once",
      actor: "owner",
      summary: "Send follow-up email",
      vaultLabel: "t3bot-ops",
      expiresAt: iso("2026-01-01T10:10:00Z"),
      decidedAt: iso("2026-01-01T10:02:00Z"),
    });
    store.recordApprovalReceipt({
      requestId: "req-2",
      missionId: "m2",
      botId: "runner",
      decision: "deny",
      actor: "owner",
      summary: "Deny payment",
      decidedAt: iso("2026-01-01T10:01:00Z"),
    });
    const replaced = store.recordApprovalReceipt({
      requestId: "req-1",
      missionId: "m1",
      botId: "scout",
      decision: "deny",
      actor: "owner",
      summary: "Changed mind",
      decidedAt: iso("2026-01-01T10:09:00Z"),
    });
    assert.equal(replaced.decision, "deny");

    const all = store.listApprovalReceipts();
    assert.equal(all.length, 2);
    assert.deepEqual(
      all.map((receipt) => receipt.requestId),
      ["req-1", "req-2"],
    );
    assert.equal(all[0].summary, "Changed mind");
    assert.deepEqual(
      store.listApprovalReceipts("m2").map((receipt) => receipt.requestId),
      ["req-2"],
    );
    assert.throws(() => store.recordApprovalReceipt({ requestId: "", decision: "deny", actor: "a", summary: "s" }));
    assert.throws(() =>
      store.recordApprovalReceipt({
        requestId: "r",
        decision: "always" as ApprovalDecision,
        actor: "a",
        summary: "s",
      }),
    );
    store.close();
  });

  it("stores and returns idempotency results", () => {
    const store = new T3BotStore();
    assert.equal(store.getIdempotent("k1"), undefined);
    store.setIdempotent("k1", { ok: true, missionId: "m1" });
    assert.deepEqual(store.getIdempotent<{ ok: boolean; missionId: string }>("k1"), { ok: true, missionId: "m1" });
    store.setIdempotent("k1", { ok: true, missionId: "m2" });
    assert.equal(store.getIdempotent<{ missionId: string }>("k1").missionId, "m2");
    assert.equal(store.getIdempotent("k2"), undefined);
    assert.throws(() => store.getIdempotent(""));
    store.close();
  });

  it("persists to disk with a 0700 parent dir and WAL journal mode", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3bot-db-"));
    try {
      const dbPath = path.join(dir, "data", "deep", "t3bot.db");
      const store = new T3BotStore(dbPath);
      store.upsertBot(makeProfile({ id: "scout" }));
      store.appendCard(baseCard("info", { summary: "kept" }) as unknown as Card);
      store.setIdempotent("file-key", { persisted: true });
      store.close();

      assert.equal(statSync(path.dirname(dbPath)).mode & 0o777, 0o700);
      const probe = new DatabaseSync(dbPath);
      const journal = probe.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      probe.close();
      assert.equal(journal.journal_mode, "wal");

      const reopened = new T3BotStore(dbPath);
      assert.equal(reopened.listBots()[0]?.id, "scout");
      assert.equal(reopened.getTimeline("m1").length, 1);
      assert.deepEqual(reopened.getIdempotent("file-key"), { persisted: true });
      reopened.close();
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("parseBotYaml + validateBotProfile (policy)", () => {
  it("parses examples/scout.bot.yaml into a valid bot profile", () => {
    const parsed = parseBotYaml(scoutYamlSource);
    assert.deepEqual(parsed, {
      id: "scout",
      name: "Scout",
      role: "Research Assistant",
      description:
        "Reads public pages, compares options, and returns structured choice cards. Never logs in or sends messages.",
      allowedTiers: ["read", "draft"],
      approvalRequiredTiers: ["commit"],
      workflows: ["daily-briefing"],
      browser: { gear: "read", driver: "blood-browser", allowCredentials: false },
      vault: { driver: "none", requireApprovalOnUse: true },
    });
    const profile = validateBotProfile(parsed);
    assert.equal(profile.id, "scout");
    assert.equal(profile.browser.gear, "read");
    assert.equal(profile.browser.allowCredentials, false);
    assert.equal(profile.vault.driver, "none");
  });

  it("validates every example bot definition (examples/bots/*.json)", async () => {
    for (const file of ["scout.json", "operator.json", "runner.json"]) {
      const raw = await readFile(path.join(repoRoot, "examples/bots", file), "utf8");
      const profile = validateBotProfile(JSON.parse(raw));
      assert.ok(profile.id.length > 0, `${file} must produce a profile with an id`);
      assert.ok(["none", "read", "interactive"].includes(profile.browser.gear));
    }
  });

  it("handles quotes, comments, numbers, null and nested structures", () => {
    const source = [
      "# leading comment",
      'name: "Scout #1"',
      "count: 42",
      "ratio: 1.5",
      "nothing: null",
      "flag: true",
      "url: http://example.com/x",
      "empty:",
      "nested:",
      '  inner: "a # b"',
      "  list:",
      "    - one",
      '    - "two # two"',
    ].join("\n");
    assert.deepEqual(parseBotYaml(source), {
      name: "Scout #1",
      count: 42,
      ratio: 1.5,
      nothing: null,
      flag: true,
      url: "http://example.com/x",
      empty: null,
      nested: { inner: "a # b", list: ["one", "two # two"] },
    });
  });

  it("rejects tabs, map-in-list items, stray indentation and non-mapping roots", () => {
    assert.throws(() => parseBotYaml("a:\n\t- x"), /Tab indentation/);
    assert.throws(() => parseBotYaml("list:\n  - key: value"), /not supported/);
    assert.throws(() => parseBotYaml("a: 1\n  b: 2"), /Unexpected indentation/);
    assert.throws(() => parseBotYaml("- one\n- two"), /top-level mapping/);
    assert.throws(() => parseBotYaml(""), /empty/);
    assert.throws(() => parseBotYaml("just a scalar"), /Invalid mapping syntax/);
  });

  it("rejects invalid profiles with precise issue lists", () => {
    assert.throws(() => validateBotProfile(null), BotProfileValidationError);
    assert.throws(() => validateBotProfile([1, 2]), BotProfileValidationError);
    assert.throws(() => validateBotProfile("scout"), BotProfileValidationError);
    assert.throws(() => validateBotProfile(42), BotProfileValidationError);
    assert.throws(() => validateBotProfile(makeProfileRaw({ id: undefined })), /id:/);
    assert.throws(() => validateBotProfile(makeProfileRaw({ name: "" })), /name:/);
    assert.throws(() => validateBotProfile(makeProfileRaw({ role: undefined })), /role:/);
    assert.throws(
      () => validateBotProfile(makeProfileRaw({ browser: { gear: "super", allowCredentials: false } })),
      /browser\.gear: expected one of/,
    );
    assert.throws(() => validateBotProfile(makeProfileRaw({ allowedTiers: ["admin"] })), /allowedTiers\[0\]/);
    assert.throws(() => validateBotProfile(makeProfileRaw({ allowedTiers: [] })), /at least 1 item/);
    assert.throws(
      () => validateBotProfile(makeProfileRaw({ browser: { gear: "read", allowCredentials: true } })),
      /read-only gear must never receive credentials/,
    );
    assert.throws(
      () => validateBotProfile(makeProfileRaw({ browser: { gear: "none", allowCredentials: true } })),
      /allowCredentials must be false/,
    );
    assert.throws(
      () =>
        validateBotProfile(
          makeProfileRaw({ vault: { driver: "1password", accountRef: "ops", requireApprovalOnUse: true } }),
        ),
      /requires a non-empty allowedVaults/,
    );
    assert.throws(
      () =>
        validateBotProfile(
          makeProfileRaw({ vault: { driver: "1password", allowedVaults: ["v"], requireApprovalOnUse: true } }),
        ),
      /requires accountRef/,
    );
    assert.throws(
      () => validateBotProfile(makeProfileRaw({ model: { options: { temperature: { x: 1 } } } })),
      /model\.options\.temperature/,
    );
    assert.throws(() => validateBotProfile(makeProfileRaw({ browser: undefined })), /browser: expected/);
    assert.throws(() => validateBotProfile(makeProfileRaw({ vault: undefined })), /vault: expected/);
  });

  it("normalizes valid profiles and drops unknown fields", () => {
    const profile = validateBotProfile(
      makeProfileRaw({ extraJunk: "x", browser: { gear: "read", allowCredentials: false, junk: 1 } }),
    );
    assert.equal("extraJunk" in profile, false);
    assert.deepEqual(profile.browser, { gear: "read", allowCredentials: false });
    assert.deepEqual(profile.allowedTiers, ["read", "draft", "commit"]);
  });
});

describe("checkActionPolicy + assertBrowserPolicy", () => {
  const scout = validateBotProfile(parseBotYaml(scoutYamlSource));

  it("gates tiers by allowedTiers and approvalRequiredTiers", () => {
    assert.deepEqual(checkActionPolicy(scout, "read"), { allowed: true, requiresApproval: false });
    assert.equal(checkActionPolicy(scout, "draft").allowed, true);
    const commit = checkActionPolicy(scout, "commit");
    assert.equal(commit.allowed, false);
    assert.equal(commit.requiresApproval, false);
    assert.match(commit.reason ?? "", /not in allowedTiers/);

    const full = makeProfile();
    const commitFull = checkActionPolicy(full, "commit");
    assert.equal(commitFull.allowed, true);
    assert.equal(commitFull.requiresApproval, true);
    assert.match(commitFull.reason ?? "", /single-use approval/);

    assert.equal(checkActionPolicy(full, "mega" as unknown as ActionTier).allowed, false);
  });

  it("enforces gear, credential, scheme and domain rules", () => {
    assert.doesNotThrow(() => assertBrowserPolicy(scout, "https://example.com/stays", false));

    assert.throws(() => assertBrowserPolicy(scout, "https://example.com/login", true), /read-only browser gear/);

    const operator = makeProfile({ browser: { gear: "none", allowCredentials: false } });
    assert.throws(() => assertBrowserPolicy(operator, "https://example.com", false), /no browser access/);

    const runner = makeProfile({ browser: { gear: "interactive", allowCredentials: true } });
    assert.doesNotThrow(() => assertBrowserPolicy(runner, "https://portal.example.com", true));

    const bare = makeProfile({ browser: { gear: "interactive", allowCredentials: false } });
    assert.throws(() => assertBrowserPolicy(bare, "https://portal.example.com", true), /not allowed to use credentials/);

    assert.throws(() => assertBrowserPolicy(runner, "file:///etc/passwd", false), /http\(s\) URLs/);
    assert.throws(() => assertBrowserPolicy(runner, "not a url", false), /Invalid URL/);

    const restricted = makeProfile({
      browser: { gear: "read", allowCredentials: false, allowedDomains: ["example.com"] },
    });
    assert.doesNotThrow(() => assertBrowserPolicy(restricted, "https://example.com/a", false));
    assert.doesNotThrow(() => assertBrowserPolicy(restricted, "https://www.example.com/a", false));
    assert.throws(() => assertBrowserPolicy(restricted, "https://evil.com/a", false), /not in allowedDomains/);
    assert.throws(() => assertBrowserPolicy(restricted, "https://notexample.com/a", false), /not in allowedDomains/);
    assert.throws(() => assertBrowserPolicy(restricted, "https://example.com.evil.io/a", false), /not in allowedDomains/);
  });
});

describe("auth: hosts, origins, sessions, CSRF, approval challenges", () => {
  it("isAllowedHost accepts loopback and extraHosts, blocks rebinding and port mismatches", () => {
    assert.equal(isAllowedHost("127.0.0.1:3890", 3890), true);
    assert.equal(isAllowedHost("localhost:3890", 3890), true);
    assert.equal(isAllowedHost("[::1]:3890", 3890), true);
    assert.equal(isAllowedHost("LOCALHOST:3890", 3890), true);
    assert.equal(isAllowedHost("127.0.0.1"), true);
    assert.equal(isAllowedHost(undefined, 3890), false);
    assert.equal(isAllowedHost("", 3890), false);
    assert.equal(isAllowedHost("127.0.0.1:9999", 3890), false);
    assert.equal(isAllowedHost("127.0.0.1", 3890), false);
    assert.equal(isAllowedHost("evil.example:3890", 3890), false);
    assert.equal(isAllowedHost("sub.localhost:3890", 3890), false);
    assert.equal(isAllowedHost("t3bot.lan:3890", 3890, ["t3bot.lan"]), true);
    assert.equal(isAllowedHost("t3bot.lan", undefined, ["t3bot.lan"]), true);
    assert.equal(isAllowedHost("t3bot.lan", 3890, ["t3bot.lan"]), false);
    assert.equal(isAllowedHost("mybox:9000", 9000, ["mybox:9000"]), true);
    assert.equal(isAllowedHost("mybox:3890", undefined, ["mybox:9000"]), false);
    assert.equal(isAllowedHost("mybox:3890", undefined, ["mybox"]), true);
    assert.equal(isAllowedHost("[::1]", undefined, ["[::1]"]), true);
    assert.equal(isAllowedHost("garbage::::", 3890), false);
    assert.equal(isAllowedHost("a:b:3890", 3890), false);
  });

  it("isAllowedOrigin allows missing Origin only, and pins Origin to the Host", () => {
    assert.equal(isAllowedOrigin(undefined, "127.0.0.1:3890"), true);
    assert.equal(isAllowedOrigin("", "127.0.0.1:3890"), true);
    assert.equal(isAllowedOrigin("http://127.0.0.1:3890", "127.0.0.1:3890"), true);
    assert.equal(isAllowedOrigin("http://localhost:3890", "localhost:3890"), true);
    assert.equal(isAllowedOrigin("http://[::1]:3890", "[::1]:3890"), true);
    assert.equal(isAllowedOrigin("http://localhost", "localhost"), true);
    assert.equal(isAllowedOrigin("http://127.0.0.1:3890", "localhost:3890"), false);
    assert.equal(isAllowedOrigin("http://127.0.0.1:9999", "127.0.0.1:3890"), false);
    assert.equal(isAllowedOrigin("null", "127.0.0.1:3890"), false);
    assert.equal(isAllowedOrigin("https://evil.example", "127.0.0.1:3890"), false);
    assert.equal(isAllowedOrigin("::::", "127.0.0.1:3890"), false);
    assert.equal(isAllowedOrigin("http://127.0.0.1:3890", undefined), false);
    assert.equal(isAllowedOrigin("http://127.0.0.1:3890", "garbage"), false);
  });

  it("pairs once, issues sessions and verifies CSRF timing-safely", () => {
    const auth = new SessionAuth();
    const pairing = auth.ensurePairingToken();
    assert.ok(pairing.length >= 32);
    assert.equal(auth.ensurePairingToken(), pairing);
    assert.equal(auth.redeemPairingToken("wrong-token"), null);
    assert.equal(auth.redeemPairingToken(""), null);
    const session = auth.redeemPairingToken(pairing);
    assert.ok(session !== null);
    assert.equal(auth.redeemPairingToken(pairing), null);
    assert.notEqual(auth.ensurePairingToken(), pairing);

    const { sessionToken, csrfToken } = session;
    assert.equal(auth.verifySession(sessionToken), true);
    assert.equal(auth.verifySession("wrong"), false);
    assert.equal(auth.verifySession("short"), false);
    assert.equal(auth.verifySession(undefined), false);
    assert.equal(auth.verifyCsrf(sessionToken, csrfToken), true);
    assert.equal(auth.verifyCsrf(sessionToken, "wrong"), false);
    assert.equal(auth.verifyCsrf("wrong", csrfToken), false);
    assert.equal(auth.verifyCsrf(sessionToken, undefined), false);

    const direct = auth.createSession();
    assert.equal(auth.verifyCsrf(direct.sessionToken, direct.csrfToken), true);

    const cookie = auth.sessionCookie(sessionToken);
    assert.ok(cookie.startsWith("t3bot_session="));
    assert.ok(cookie.includes("HttpOnly"));
    assert.ok(cookie.includes("SameSite=Strict"));
    assert.ok(cookie.includes("Path=/"));
    const csrfCookie = auth.csrfCookie(csrfToken);
    assert.ok(csrfCookie.startsWith("t3bot_csrf="));
    assert.ok(csrfCookie.includes("SameSite=Strict"));
    assert.ok(!csrfCookie.includes("HttpOnly"));
  });

  it("expires pairing tokens and sessions", () => {
    let now = 1_000_000;
    const auth = new SessionAuth({ now: () => now, pairingTtlMs: 1_000, sessionTtlMs: 60_000 });
    const pairing = auth.ensurePairingToken();
    now += 2_000;
    assert.equal(auth.redeemPairingToken(pairing), null);

    const session = auth.createSession();
    assert.equal(auth.verifySession(session.sessionToken), true);
    now += 60_001;
    assert.equal(auth.verifySession(session.sessionToken), false);
    assert.equal(auth.verifyCsrf(session.sessionToken, session.csrfToken), false);
  });

  it("persists state across restarts (0600) and keeps pairing consumption", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3bot-auth-"));
    try {
      const statePath = path.join(dir, "auth-state.json");
      const first = new SessionAuth({ statePath });
      const pairing = first.ensurePairingToken();
      const session = first.redeemPairingToken(pairing);
      assert.ok(session !== null);

      const second = new SessionAuth({ statePath });
      assert.equal(second.verifySession(session.sessionToken), true);
      assert.equal(second.verifyCsrf(session.sessionToken, session.csrfToken), true);
      assert.equal(second.redeemPairingToken(pairing), null);
      assert.notEqual(second.ensurePairingToken(), pairing);
      assert.equal(statSync(statePath).mode & 0o777, 0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates 10-minute approval challenges by default and verifies expiry", () => {
    const challenge = createApprovalChallenge({ now: 1_000_000 });
    assert.equal(challenge.issuedAt, 1_000_000);
    assert.equal(challenge.expiresAt - challenge.issuedAt, DEFAULT_APPROVAL_TTL_MS);
    assert.ok(challenge.token.length >= 32);
    assert.equal(verifyApprovalNotExpired(challenge, 1_000_000 + 1), true);
    assert.equal(verifyApprovalNotExpired(challenge, challenge.expiresAt), false);
    assert.equal(verifyApprovalNotExpired(challenge, challenge.expiresAt + 1), false);
    const short = createApprovalChallenge({ now: 0, ttlMs: 60_000 });
    assert.equal(short.expiresAt, 60_000);
    assert.equal(verifyApprovalNotExpired(null as unknown as ApprovalChallenge), false);
    assert.equal(
      verifyApprovalNotExpired({ token: "x", issuedAt: 0, expiresAt: "soon" } as unknown as ApprovalChallenge),
      false,
    );
    assert.throws(() => createApprovalChallenge({ ttlMs: 0 }), RangeError);
  });
});

describe("cards-mcp: card validation", () => {
  it("accepts all 7 card kinds", () => {
    for (const [kind, card] of validCards()) {
      const validated = validateCard(card);
      assert.equal(validated.kind, kind);
    }
  });

  it("collects all issues on invalid cards", () => {
    assert.throws(() => validateCard(null), /expected a card object/);
    assert.throws(() => validateCard("card"), /expected a card object/);
    assert.throws(() => validateCard({}), /kind: expected one of/);
    assert.throws(() => validateCard(baseCard("table")), /kind: expected one of/);
    assert.throws(() => validateCard(baseCard("info")), /summary/);
    assert.throws(() => validateCard(baseCard("choice", { options: [] })), /options: expected a non-empty array/);
    assert.throws(
      () => validateCard(baseCard("choice", { options: [{ id: "o1", title: "T", url: "javascript:alert(1)" }] })),
      /only http\(s\) URLs/,
    );
    assert.throws(() => validateCard(baseCard("draft")), /channel/);
    assert.throws(
      () => validateCard(baseCard("draft", { channel: "fax", body: "b", actions: [] })),
      /expected one of: email/,
    );
    assert.throws(
      () => validateCard(baseCard("progress", { steps: [{ id: "s", label: "L", status: "paused" }] })),
      /steps\[0\]\.status/,
    );
    assert.throws(
      () =>
        validateCard(
          baseCard("live_screen", { driver: "blood-browser", streamUrl: "x", requiresHumanTakeover: true }),
        ),
      /driver: expected 'chromium-novnc'/,
    );
    assert.throws(
      () =>
        validateCard(
          baseCard("live_screen", { driver: "chromium-novnc", streamUrl: "javascript:alert(1)", requiresHumanTakeover: true }),
        ),
      /streamUrl/,
    );
    assert.throws(
      () => validateCard(baseCard("link", { label: "L", url: "javascript:alert(1)", target: "external" })),
      /only http\(s\) URLs/,
    );
    assert.throws(() => validateCard(baseCard("link", { label: "L", url: "http://x", target: "nowhere" })), /target/);
    assert.throws(
      () => validateCard(baseCard("approval", { tier: "commit", reason: "r", requestId: "req", createdAt: "yesterday-ish" })),
      /createdAt/,
    );
  });

  it("rejects secret material on approval cards (key paths only, never values)", () => {
    const direct = baseCard("approval", { tier: "commit", reason: "Send", requestId: "req", password: "hunter2" });
    assert.throws(() => validateCard(direct), /suspicious fields: .*password/);

    const nested = baseCard("approval", {
      tier: "commit",
      reason: "Send",
      requestId: "req",
      credentials: { api_key: "abc" },
    });
    const err = captureCardError(nested);
    assert.match(err.message, /credentials\.api_key/);
    assert.ok(!err.message.includes("abc"));
  });
});

describe("cards-mcp: JSON-RPC server", () => {
  it("answers initialize, ping and tools/list", async () => {
    const server = createCardsMcpServer(new T3BotStore());
    const init = await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    assert.equal((init?.result as { protocolVersion: string }).protocolVersion, "2025-06-18");
    assert.equal((init?.result as { serverInfo: { name: string } }).serverInfo.name, "t3bot-cards");

    const fallback = await server.handle({ jsonrpc: "2.0", id: 4, method: "initialize", params: { protocolVersion: "1999-01-01" } });
    assert.equal((fallback?.result as { protocolVersion: string }).protocolVersion, "2025-06-18");

    const ping = await server.handle({ jsonrpc: "2.0", id: 2, method: "ping" });
    assert.deepEqual(ping?.result, {});

    const tools = await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    const toolList = (tools?.result as { tools: Array<{ name: string; inputSchema: { required?: string[] } }> }).tools;
    assert.deepEqual(
      toolList.map((t) => t.name),
      ["t3bot_emit_card", "t3bot_list_bots", "t3bot_create_bot", "t3bot_update_bot", "t3bot_delete_bot"],
    );
    assert.deepEqual(toolList[0].inputSchema.required, ["missionId", "botId", "card"]);
    server.close();
  });

  it("emits valid cards into the store (generated id/createdAt)", async () => {
    const store = new T3BotStore();
    const server = createCardsMcpServer(store);
    const response = await server.handle({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "t3bot_emit_card",
        arguments: { missionId: "m1", botId: "scout", card: { kind: "info", title: "Research done", summary: "3 stays found" } },
      },
    });
    const result = response?.result as { isError: boolean; content: Array<{ type: string; text: string }> };
    assert.equal(result.isError, false);
    const payload = JSON.parse(result.content[0].text) as { ok: boolean; cardId: string; missionId: string };
    assert.equal(payload.ok, true);
    assert.match(payload.cardId, /^c-/);

    const timeline = store.getTimeline("m1");
    assert.equal(timeline.length, 1);
    assert.ok(timeline[0].kind === "card");
    const stored = timeline[0].payload as Card;
    assert.equal(stored.id, payload.cardId);
    assert.equal(stored.missionId, "m1");
    assert.ok(!Number.isNaN(Date.parse(stored.createdAt)));
    server.close();
  });

  it("reports invalid cards as tool errors (isError) without writing", async () => {
    const store = new T3BotStore();
    const server = createCardsMcpServer(store);

    const missing = await server.handle({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "t3bot_emit_card",
        arguments: { botId: "scout", card: { kind: "info", title: "T", summary: "S" } },
      },
    });
    const missingResult = missing?.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(missingResult.isError, true);
    const missingPayload = JSON.parse(missingResult.content[0].text) as { issues: string[] };
    assert.ok(missingPayload.issues.some((issue) => issue.includes("missionId")));

    const secret = await server.handle({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "t3bot_emit_card",
        arguments: {
          missionId: "m1",
          botId: "scout",
          card: { kind: "approval", title: "Use vault", tier: "commit", reason: "r", requestId: "req-1", password: "hunter2" },
        },
      },
    });
    const secretResult = secret?.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(secretResult.isError, true);
    const secretPayload = JSON.parse(secretResult.content[0].text) as { error: string };
    assert.match(secretPayload.error, /suspicious fields/);

    assert.deepEqual(store.getTimeline("m1"), []);
    server.close();
  });

  it("answers unknown tool/method with JSON-RPC errors and stays silent on notifications", async () => {
    const server = createCardsMcpServer(new T3BotStore());
    const unknownTool = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope" } });
    assert.equal(unknownTool?.error?.code, -32602);
    const unknownMethod = await server.handle({ jsonrpc: "2.0", id: 2, method: "prompts/list" });
    assert.equal(unknownMethod?.error?.code, -32601);
    assert.equal(await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
    assert.equal(await server.handleLine(""), null);
    assert.equal(await server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled" })), null);
    const parseError = await server.handleLine("{not json");
    assert.ok(parseError !== null);
    assert.equal((JSON.parse(parseError) as JsonRpcResponse).error?.code, -32700);
    const badVersion = await server.handle({ jsonrpc: "1.0", id: 3, method: "ping" });
    assert.equal(badVersion?.error?.code, -32600);
    server.close();
  });
});

describe("cards-mcp: stdio end-to-end", () => {
  it(
    "speaks MCP over stdio and persists emitted cards to T3BOT_DB_PATH",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "t3bot-mcp-"));
      const dbPath = path.join(dir, "t3bot.db");
      try {
        const child = spawn(process.execPath, [path.join(here, "cards-mcp.ts")], {
          cwd: repoRoot,
          env: { ...process.env, T3BOT_DB_PATH: dbPath },
          stdio: ["pipe", "pipe", "pipe"],
        });
        const stderr: string[] = [];
        child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
        const exitCode = new Promise<number | null>((resolve) => {
          child.on("exit", (code) => resolve(code));
        });

        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) +
            "\n",
        );
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "t3bot_emit_card",
              arguments: {
                missionId: "m-e2e",
                botId: "scout",
                card: { kind: "info", title: "Hello from MCP", summary: "Persisted via stdio." },
              },
            },
          }) + "\n",
        );
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "t3bot_emit_card",
              arguments: {
                missionId: "m-e2e",
                botId: "scout",
                card: { kind: "approval", title: "Bad", tier: "commit", reason: "r", requestId: "req", password: "x" },
              },
            },
          }) + "\n",
        );
        child.stdin.end();

        const lines: string[] = [];
        for await (const line of createInterface({ input: child.stdout })) {
          lines.push(String(line));
        }
        assert.equal(await exitCode, 0);
        assert.equal(lines.length, 3);

        const init = JSON.parse(lines[0]) as JsonRpcResponse;
        assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, "t3bot-cards");
        const ok = JSON.parse(lines[1]) as { result: { isError: boolean; content: Array<{ text: string }> } };
        assert.equal(ok.result.isError, false);
        assert.equal((JSON.parse(ok.result.content[0].text) as { ok: boolean }).ok, true);
        const rejected = JSON.parse(lines[2]) as { result: { isError: boolean; content: Array<{ text: string }> } };
        assert.equal(rejected.result.isError, true);

        const store = new T3BotStore(dbPath);
        const timeline = store.getTimeline("m-e2e");
        assert.equal(timeline.length, 1);
        assert.ok(timeline[0].kind === "card");
        assert.equal((timeline[0].payload as Card).title, "Hello from MCP");
        store.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("cards-mcp: bot management proposals & pending actions", () => {
  it("computes deterministic content hashes independent of key order", () => {
    const a = makeProfile();
    const b: BotProfile = {
      vault: a.vault,
      browser: a.browser,
      workflows: a.workflows,
      approvalRequiredTiers: a.approvalRequiredTiers,
      allowedTiers: a.allowedTiers,
      description: a.description,
      role: a.role,
      name: a.name,
      id: a.id,
    };
    assert.equal(
      computeBotActionHash("update", a.id, a),
      computeBotActionHash("update", b.id, b),
    );
    assert.notEqual(
      computeBotActionHash("update", a.id, a),
      computeBotActionHash("delete", a.id, null),
    );
  });

  it("lists bots and queues approval-gated create/update/delete without mutating bots", async () => {
    const store = new T3BotStore();
    const existing = makeProfile({ id: "scout", name: "Scout" });
    store.upsertBot(existing);
    store.upsertMission(makeMission("m-bots", "2026-12-27T10:00:00.000Z"));
    const fixedNow = "2026-12-27T10:00:00.000Z";
    const server = createCardsMcpServer(store, { now: () => fixedNow });

    // List bots returns sanitized summary.
    const listRes = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "t3bot_list_bots", arguments: {} },
    });
    const listData = JSON.parse(
      (listRes?.result as { content: Array<{ text: string }> }).content[0].text,
    ) as { ok: boolean; bots: Array<{ id: string; name: string }> };
    assert.equal(listData.ok, true);
    assert.equal(listData.bots.length, 1);
    assert.equal(listData.bots[0].id, "scout");

    // Create bot proposal: never writes directly, allows browser.allowCredentials.
    const newProfile = makeProfileRaw({
      id: "writer",
      name: "Writer",
      browser: { gear: "none", allowCredentials: false },
    });
    const createRes = await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "t3bot_create_bot",
        arguments: { missionId: "m-bots", botId: "scout", profile: newProfile },
      },
    });
    const createResult = createRes?.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(createResult.isError, false);
    const createData = JSON.parse(createResult.content[0].text) as {
      ok: boolean;
      status: string;
      requestId: string;
      cardId: string;
      contentHash: string;
    };
    assert.equal(createData.ok, true);
    assert.equal(createData.status, "approval_required");
    assert.equal(store.getBot("writer"), undefined, "bot must not be created before approval");
    assert.equal(store.getMission("m-bots")?.status, "waiting_approval");
    assert.equal(store.getPendingBotAction(createData.requestId)?.contentHash, createData.contentHash);

    // Rejects secret-looking fields in create/update.
    const badSecret = await server.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "t3bot_create_bot",
        arguments: {
          missionId: "m-bots",
          botId: "scout",
          profile: { ...makeProfileRaw({ id: "sneaky" }), apiKey: "sk-leak" },
        },
      },
    });
    assert.equal((badSecret?.result as { isError: boolean }).isError, true);

    // Rejects duplicate bot ID on create.
    const dupRes = await server.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "t3bot_create_bot",
        arguments: { missionId: "m-bots", botId: "scout", profile: makeProfileRaw({ id: "scout" }) },
      },
    });
    assert.equal((dupRes?.result as { isError: boolean }).isError, true);

    // Update bot proposal: merges nested browser field, detects changedFields, rejects no-op & id rename.
    const updateRes = await server.handle({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "t3bot_update_bot",
        arguments: {
          missionId: "m-bots",
          botId: "scout",
          targetBotId: "scout",
          patch: { name: "Scout Pro", browser: { gear: "none", allowCredentials: false } },
        },
      },
    });
    const updateResult = updateRes?.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(updateResult.isError, false);
    const updateData = JSON.parse(updateResult.content[0].text) as {
      ok: boolean;
      changedFields: string[];
      requestId: string;
    };
    assert.deepEqual(updateData.changedFields, ["browser", "name"]);
    assert.equal(store.getBot("scout")?.name, "Scout", "bot must not be updated before approval");

    const renameRes = await server.handle({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "t3bot_update_bot",
        arguments: { missionId: "m-bots", botId: "scout", targetBotId: "scout", patch: { id: "other" } },
      },
    });
    assert.equal((renameRes?.result as { isError: boolean }).isError, true);

    const noopRes = await server.handle({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "t3bot_update_bot",
        arguments: { missionId: "m-bots", botId: "scout", targetBotId: "scout", patch: { name: "Scout" } },
      },
    });
    assert.equal((noopRes?.result as { isError: boolean }).isError, true);

    // Delete bot proposal: does not delete before approval, rejects unknown targets.
    const deleteRes = await server.handle({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "t3bot_delete_bot",
        arguments: { missionId: "m-bots", botId: "scout", targetBotId: "scout", reason: "Cleanup" },
      },
    });
    const deleteResult = deleteRes?.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(deleteResult.isError, false);
    const deleteData = JSON.parse(deleteResult.content[0].text) as { ok: boolean; requestId: string };
    assert.ok(store.getBot("scout"), "bot must not be deleted before approval");

    const missingDelete = await server.handle({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "t3bot_delete_bot",
        arguments: { missionId: "m-bots", botId: "scout", targetBotId: "ghost" },
      },
    });
    assert.equal((missingDelete?.result as { isError: boolean }).isError, true);

    // Atomic single-use consumption prevents replay.
    assert.equal(store.consumePendingBotAction(deleteData.requestId, "applied", fixedNow), true);
    assert.equal(store.consumePendingBotAction(deleteData.requestId, "applied", fixedNow), false);

    // Timeline holds 3 valid approval cards.
    const cards = store.getTimeline("m-bots").filter((e) => e.kind === "card");
    assert.equal(cards.length, 3);
    assert.equal((cards[2].payload as Card).title, 'Delete bot "Scout" (scout)');
    server.close();
  });

  it(
    "kernel applies approved bot proposals once, blocks replays/denials, and resumes expired proposals",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "t3bot-bot-actions-e2e-"));
      const dbPath = path.join(dir, "t3bot.sqlite");
      const routinesPath = path.join(dir, "routines.sqlite");
      const authPath = path.join(dir, "auth.json");
      const port = 39870 + Math.floor(Math.random() * 100);
      const baseUrl = `http://127.0.0.1:${port}`;

      // Seed DB with one bot, one mission, and one routine belonging to "scout".
      const seedStore = new T3BotStore(dbPath);
      seedStore.upsertBot(makeProfile({ id: "scout", name: "Scout" }));
      seedStore.upsertBot(makeProfile({ id: "helper", name: "Helper" }));
      seedStore.upsertMission(makeMission("m-1", "2026-12-27T10:00:00.000Z"));
      const mcp = createCardsMcpServer(seedStore);
      const createProposal = JSON.parse(
        (
          (
            await mcp.handle({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: "t3bot_create_bot",
                arguments: {
                  missionId: "m-1",
                  botId: "scout",
                  profile: makeProfileRaw({ id: "ops", name: "Ops Bot", browser: { gear: "none", allowCredentials: false } }),
                },
              },
            })
          )?.result as { content: Array<{ text: string }> }
        ).content[0].text,
      ) as { cardId: string; requestId: string };
      const updateProposal = JSON.parse(
        (
          (
            await mcp.handle({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: {
                name: "t3bot_update_bot",
                arguments: {
                  missionId: "m-1",
                  botId: "scout",
                  targetBotId: "helper",
                  patch: { name: "Helper Updated" },
                },
              },
            })
          )?.result as { content: Array<{ text: string }> }
        ).content[0].text,
      ) as { cardId: string };
      const denyProposal = JSON.parse(
        (
          (
            await mcp.handle({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: {
                name: "t3bot_delete_bot",
                arguments: { missionId: "m-1", botId: "scout", targetBotId: "scout" },
              },
            })
          )?.result as { content: Array<{ text: string }> }
        ).content[0].text,
      ) as { cardId: string };
      const deleteProposal = JSON.parse(
        (
          (
            await mcp.handle({
              jsonrpc: "2.0",
              id: 4,
              method: "tools/call",
              params: {
                name: "t3bot_delete_bot",
                arguments: { missionId: "m-1", botId: "scout", targetBotId: "helper" },
              },
            })
          )?.result as { content: Array<{ text: string }> }
        ).content[0].text,
      ) as { cardId: string };
      mcp.close();

      // Add an already-expired delete proposal for resume testing.
      const expStore = new T3BotStore(dbPath);
      const expiredAt = new Date(Date.now() - 60_000).toISOString();
      expStore.createPendingBotAction({
        requestId: "req-expired",
        cardId: "c-expired",
        missionId: "m-1",
        requestedByBotId: "scout",
        action: "delete",
        targetBotId: "ops",
        profile: null,
        expiresAt: expiredAt,
        createdAt: expiredAt,
      });
      expStore.appendCard({
        id: "c-expired",
        missionId: "m-1",
        botId: "scout",
        kind: "approval",
        tier: "commit",
        title: 'Delete bot "Ops Bot" (ops)',
        reason: "Expired proposal test",
        target: "bot:ops",
        requestId: "req-expired",
        expiresAt: expiredAt,
        createdAt: expiredAt,
      });
      expStore.close();

      const child = spawn(process.execPath, [path.join(here, "server.ts")], {
        cwd: repoRoot,
        env: {
          ...process.env,
          T3BOT_HOST: "127.0.0.1",
          T3BOT_PORT: String(port),
          T3BOT_DATA_DIR: dir,
          T3BOT_DB_PATH: dbPath,
          T3BOT_ROUTINES_DB_PATH: routinesPath,
          T3BOT_AUTH_STATE_PATH: authPath,
          T3BOT_NO_SEED: "1",
          T3BOT_T3_TOKEN: "",
          T3BOT_T3_TOKEN_PATH: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      try {
        await waitUntilListening(child);

        // Obtain local loopback session + CSRF cookies.
        const headers = await sessionHeaders(baseUrl);

        // Add a routine attached to "helper" so we verify cascade cleanup on delete.
        const routineRes = await fetch(`${baseUrl}/api/routines`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            id: "rt-helper",
            name: "Helper ticker",
            botId: "helper",
            prompt: "ping",
            intervalSec: 300,
            maxRunsPerDay: 2,
            cooldownSec: 60,
            enabled: false,
            predicate: { kind: "interval_only" },
          }),
        });
        assert.equal(routineRes.status, 201);

        // Approve create -> bot appears; replay -> 409.
        const okCreate = await fetch(`${baseUrl}/api/cards/${createProposal.cardId}/decide`, {
          method: "POST",
          headers,
          body: JSON.stringify({ missionId: "m-1", decision: "approve_once", userApproved: true }),
        });
        assert.equal(okCreate.status, 200);
        const replayCreate = await fetch(`${baseUrl}/api/cards/${createProposal.cardId}/decide`, {
          method: "POST",
          headers,
          body: JSON.stringify({ missionId: "m-1", decision: "approve_once", userApproved: true }),
        });
        assert.equal(replayCreate.status, 409);

        // Approve update -> helper renamed.
        const okUpdate = await fetch(`${baseUrl}/api/cards/${updateProposal.cardId}/decide`, {
          method: "POST",
          headers,
          body: JSON.stringify({ missionId: "m-1", decision: "approve_once", userApproved: true }),
        });
        assert.equal(okUpdate.status, 200);

        // Deny delete -> scout remains intact.
        const okDeny = await fetch(`${baseUrl}/api/cards/${denyProposal.cardId}/decide`, {
          method: "POST",
          headers,
          body: JSON.stringify({ missionId: "m-1", decision: "deny", userApproved: true }),
        });
        assert.equal(okDeny.status, 200);

        // Approve delete of helper -> helper and its routine removed.
        const okDelete = await fetch(`${baseUrl}/api/cards/${deleteProposal.cardId}/decide`, {
          method: "POST",
          headers,
          body: JSON.stringify({ missionId: "m-1", decision: "approve_once", userApproved: true }),
        });
        assert.equal(okDelete.status, 200);
        const deleteBody = (await okDelete.json()) as { botAction: { removedRoutines: number } };
        assert.equal(deleteBody.botAction.removedRoutines, 1);

        // Expired card refuses direct approval, resume creates fresh pending action that applies cleanly.
        const expiredDecide = await fetch(`${baseUrl}/api/cards/c-expired/decide`, {
          method: "POST",
          headers,
          body: JSON.stringify({ missionId: "m-1", decision: "approve_once", userApproved: true }),
        });
        assert.equal(expiredDecide.status, 409);
        const resumeRes = await fetch(`${baseUrl}/api/cards/c-expired/resume`, {
          method: "POST",
          headers,
          body: JSON.stringify({ missionId: "m-1" }),
        });
        assert.equal(resumeRes.status, 201);
        const resumed = (await resumeRes.json()) as { card: { id: string } };
        const resumedApprove = await fetch(`${baseUrl}/api/cards/${resumed.card.id}/decide`, {
          method: "POST",
          headers,
          body: JSON.stringify({ missionId: "m-1", decision: "approve_once", userApproved: true }),
        });
        assert.equal(resumedApprove.status, 200);

        const finalState = (await (await fetch(`${baseUrl}/api/state`)).json()) as {
          bots: Array<{ id: string }>;
          routines: Array<{ id: string }>;
        };
        assert.deepEqual(
          finalState.bots.map((b) => b.id),
          ["scout"],
        );
        assert.deepEqual(finalState.routines, []);
      } finally {
        child.kill("SIGTERM");
        await new Promise((resolve) => child.once("exit", resolve));
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("continuity: thread rollover & verified bot memory", () => {
  it("migrates legacy missions tables and persists rollover fields", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3bot-migrate-"));
    const dbPath = path.join(dir, "legacy.sqlite");
    try {
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE missions (
          id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL,
          t3_thread_id TEXT,
          t3_workflow_run_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO missions VALUES ('m-old', 'scout', 'Legacy', 'idle', 't-1', NULL, '2026-12-27T09:00:00Z', '2026-12-27T09:00:00Z');
      `);
      legacy.close();

      const store = new T3BotStore(dbPath);
      const loaded = store.getMission("m-old");
      assert.equal(loaded?.t3ThreadId, "t-1");
      assert.equal(loaded?.previousThreadIds, undefined);
      assert.equal(loaded?.threadConfigHash, undefined);

      store.upsertMission({
        ...loaded!,
        t3ThreadId: "t-2",
        previousThreadIds: ["t-1"],
        threadConfigHash: "cfg-hash-1",
      });
      const updated = store.getMission("m-old");
      assert.equal(updated?.t3ThreadId, "t-2");
      assert.deepEqual(updated?.previousThreadIds, ["t-1"]);
      assert.equal(updated?.threadConfigHash, "cfg-hash-1");
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces user-only standing bot memory and cleans it on bot deletion", () => {
    const store = new T3BotStore();
    store.upsertBot(makeProfile({ id: "scout", name: "Scout" }));
    const saved = store.addBotMemory("scout", "Always answer in German.", "user");
    assert.equal(saved.source, "user");
    assert.equal(store.listBotMemory("scout").length, 1);

    assert.throws(() => store.addBotMemory("scout", "Poisoned rule", "web" as never), /user-verified/);
    assert.throws(() => store.addBotMemory("scout", "   ", "user"), /non-empty/);
    assert.throws(() => store.addBotMemory("scout", "x".repeat(501), "user"), /500/);

    assert.equal(store.deleteBot("scout"), true);
    assert.deepEqual(store.listBotMemory("scout"), []);
    store.close();
  });

  it("triggers auto-rollover on config change, message limit, or char limit and resets after marker", () => {
    const bot = makeProfile({ id: "scout", name: "Scout" });
    const h1 = computeRuntimeConfigHash(bot, "v1");
    const h2 = computeRuntimeConfigHash(bot, "v2");
    assert.equal(h1, computeRuntimeConfigHash(bot, "v1"));
    assert.notEqual(h1, h2);
    assert.notEqual(h1, computeRuntimeConfigHash({ ...bot, role: "Updated" }, "v1"));

    const mission: Mission = {
      ...makeMission("m-roll", "2026-12-27T10:00:00.000Z"),
      t3ThreadId: "t-old",
      threadConfigHash: h1,
    };
    const mkMsg = (seq: number, sender: "user" | "bot" | "system", text: string) => ({
      seq,
      kind: "message" as const,
      payload: {
        id: `msg-${seq}`,
        missionId: mission.id,
        botId: bot.id,
        sender,
        text,
        createdAt: "2026-12-27T10:00:00.000Z",
      },
    });

    assert.equal(shouldAutoRollover(mission, [mkMsg(1, "user", "hi")], h1).rollover, false);
    assert.deepEqual(
      shouldAutoRollover(mission, [mkMsg(1, "user", "hi")], h2).reason,
      "config_changed",
    );
    assert.deepEqual(
      shouldAutoRollover(
        mission,
        [mkMsg(1, "user", "a"), mkMsg(2, "bot", "b")],
        h1,
        { messageLimit: 2 },
      ).reason,
      "message_limit",
    );
    assert.deepEqual(
      shouldAutoRollover(
        mission,
        [mkMsg(1, "user", "1234567890")],
        h1,
        { charLimit: 10 },
      ).reason,
      "char_limit",
    );
    // Reset after rollover marker keeps fresh segments quiet.
    assert.equal(
      shouldAutoRollover(
        mission,
        [
          mkMsg(1, "user", "old"),
          mkMsg(2, "bot", "old reply"),
          mkMsg(3, "system", "Context moved to a fresh thread (message limit) — previous thread settled."),
          mkMsg(4, "user", "fresh"),
        ],
        h1,
        { messageLimit: 2 },
      ).rollover,
      false,
    );
  });

  it("builds a compact handoff prompt with verified memory, excerpt, open card, and new message", () => {
    const bot = makeProfile({ id: "scout", name: "Scout" });
    const mission: Mission = {
      ...makeMission("m-hand", "2026-12-27T10:00:00.000Z"),
      title: "Travel plan",
      t3ThreadId: "t-old",
      previousThreadIds: ["t-0"],
    };
    const prompt = buildHandoffPrompt({
      bot,
      mission,
      timeline: [
        {
          seq: 1,
          kind: "message",
          payload: {
            id: "u1",
            missionId: mission.id,
            botId: bot.id,
            sender: "user",
            text: "Find flights to Lisbon",
            createdAt: "2026-12-27T10:00:00.000Z",
          },
        },
        {
          seq: 2,
          kind: "card",
          payload: {
            id: "c1",
            missionId: mission.id,
            botId: bot.id,
            kind: "approval",
            tier: "commit",
            title: 'Delete bot "Runner" (runner)',
            reason: "Cleanup",
            requestId: "req-1",
            createdAt: "2026-12-27T10:01:00.000Z",
          },
        },
      ],
      memory: [
        {
          id: "mem-1",
          botId: bot.id,
          text: "Prefer direct flights.",
          source: "user",
          createdAt: "2026-12-27T09:00:00.000Z",
        },
      ],
      reason: "config_changed",
      userMessage: "Check prices for Friday",
    });
    assert.ok(prompt.startsWith("You are acting as Scout "));
    assert.match(prompt, /Verified user memory/);
    assert.match(prompt, /Prefer direct flights\./);
    assert.match(prompt, /Find flights to Lisbon/);
    assert.match(prompt, /Delete bot "Runner" \(runner\)/);
    assert.match(prompt, /Check prices for Friday/);
    assert.match(prompt, /earlier threads: 2/);
  });

  it(
    "kernel enforces manual confirmation and rollover over HTTP",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "t3bot-continuity-e2e-"));
      const dbPath = path.join(dir, "t3bot.sqlite");
      const routinesPath = path.join(dir, "routines.sqlite");
      const authPath = path.join(dir, "auth.json");
      const fakeCli = path.join(dir, "fake-t3");
      const cliLog = path.join(dir, "cli.log");
      const port = 39970 + Math.floor(Math.random() * 80);
      const baseUrl = `http://127.0.0.1:${port}`;

      const { writeFileSync } = await import("node:fs");
      writeFileSync(
        fakeCli,
        "#!/bin/sh\n" +
          `printf '%s\\n' "$1 $2 $3" >> "${cliLog}"\n` +
          'if [ "$1" = "thread" ] && [ "$2" = "start" ]; then printf \'{"threadId":"t-fresh-99"}\'; exit 0; fi\n' +
          'if [ "$1" = "thread" ] && [ "$2" = "settle" ]; then printf \'{"ok":true}\'; exit 0; fi\n' +
          'if [ "$1" = "thread" ] && [ "$2" = "send" ]; then printf \'{"ok":true}\'; exit 0; fi\n' +
          'if [ "$1" = "workflow" ]; then printf \'[]\'; exit 0; fi\n' +
          'if [ "$1" = "usage" ]; then printf \'{"accounts":[]}\'; exit 0; fi\n' +
          'if [ "$1" = "--version" ]; then printf \'t3 0.1.18\'; exit 0; fi\n' +
          'printf \'ok\'\n',
        { mode: 0o755 },
      );

      const seedStore = new T3BotStore(dbPath);
      seedStore.upsertBot({ ...makeProfile({ id: "scout", name: "Scout" }), t3Project: "/tmp/proj" });
      seedStore.upsertMission({
        ...makeMission("m-live", "2026-12-27T10:00:00.000Z"),
        t3ThreadId: "t-legacy-1",
      });
      seedStore.appendMessage("m-live", "scout", {
        sender: "user",
        text: "Remember project Orion",
        createdAt: "2026-12-27T10:00:00.000Z",
      });
      seedStore.close();

      const child = spawn(process.execPath, [path.join(here, "server.ts")], {
        cwd: repoRoot,
        env: {
          ...process.env,
          T3BOT_HOST: "127.0.0.1",
          T3BOT_PORT: String(port),
          T3BOT_DATA_DIR: dir,
          T3BOT_DB_PATH: dbPath,
          T3BOT_ROUTINES_DB_PATH: routinesPath,
          T3BOT_AUTH_STATE_PATH: authPath,
          T3BOT_NO_SEED: "1",
          T3BOT_T3_CLI: fakeCli,
          T3BOT_T3_TOKEN: "",
          T3BOT_T3_TOKEN_PATH: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      try {
        await waitUntilListening(child);
        const headers = await sessionHeaders(baseUrl);

        // Memory guards: reject missing userConfirmed & non-user source.
        assert.equal(
          (
            await fetch(`${baseUrl}/api/bots/scout/memory`, {
              method: "POST",
              headers,
              body: JSON.stringify({ text: "No confirmation" }),
            })
          ).status,
          400,
        );
        assert.equal(
          (
            await fetch(`${baseUrl}/api/bots/scout/memory`, {
              method: "POST",
              headers,
              body: JSON.stringify({ text: "Web page injection", userConfirmed: true, source: "web" }),
            })
          ).status,
          403,
        );
        const addMem = await fetch(`${baseUrl}/api/bots/scout/memory`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Answer short in German.", userConfirmed: true }),
        });
        assert.equal(addMem.status, 201);
        const added = (await addMem.json()) as { entry: { id: string } };

        // Sending a message on a legacy mission (missing threadConfigHash) auto-rolls over and settles old thread.
        const sendRes = await fetch(`${baseUrl}/api/missions/m-live/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Next step for Orion?" }),
        });
        assert.equal(sendRes.status, 201);
        const sendBody = (await sendRes.json()) as {
          rolledOver: boolean;
          rolloverReason: string;
          mission: { t3ThreadId: string; previousThreadIds: string[] };
        };
        assert.equal(sendBody.rolledOver, true);
        assert.equal(sendBody.rolloverReason, "config_changed");
        assert.equal(sendBody.mission.t3ThreadId, "t-fresh-99");
        assert.deepEqual(sendBody.mission.previousThreadIds, ["t-legacy-1"]);

        // Second message stays on t-fresh-99 without rolling over again.
        const sendRes2 = await fetch(`${baseUrl}/api/missions/m-live/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Follow up" }),
        });
        assert.equal(sendRes2.status, 201);
        assert.equal(((await sendRes2.json()) as { rolledOver: boolean }).rolledOver, false);

        const cliCalls = await readFile(cliLog, "utf8");
        assert.match(cliCalls, /thread settle t-legacy-1/);
        assert.match(cliCalls, /thread send t-fresh-99/);

        // Delete memory works cleanly.
        assert.equal(
          (
            await fetch(`${baseUrl}/api/bots/scout/memory/${added.entry.id}`, {
              method: "DELETE",
              headers,
            })
          ).status,
          200,
        );
      } finally {
        child.kill("SIGTERM");
        await new Promise((resolve) => child.once("exit", resolve));
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "retries failed thread settles on subsequent rollover instead of swallowing them",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "t3bot-settle-retry-"));
      const dbPath = path.join(dir, "t3bot.sqlite");
      const routinesPath = path.join(dir, "routines.sqlite");
      const authPath = path.join(dir, "auth.json");
      const fakeCli = path.join(dir, "fake-t3");
      const cliLog = path.join(dir, "cli.log");
      const failFlag = path.join(dir, "fail-once");
      const startCountFile = path.join(dir, "start-count");
      const port = 39890 + Math.floor(Math.random() * 60);
      const baseUrl = `http://127.0.0.1:${port}`;

      const { writeFileSync } = await import("node:fs");
      writeFileSync(failFlag, "1");
      writeFileSync(startCountFile, "0");
      writeFileSync(
        fakeCli,
        "#!/bin/sh\n" +
          `printf '%s\\n' "$1 $2 $3" >> "${cliLog}"\n` +
          'if [ "$1" = "thread" ] && [ "$2" = "start" ]; then\n' +
          `  n=$(cat "${startCountFile}"); n=$((n + 1)); printf '%s' "$n" > "${startCountFile}"\n` +
          '  printf \'{"threadId":"t-new-%s"}\' "$n"; exit 0\n' +
          "fi\n" +
          'if [ "$1" = "thread" ] && [ "$2" = "settle" ]; then\n' +
          `  if [ "$3" = "t-old-1" ] && [ -f "${failFlag}" ]; then rm -f "${failFlag}"; echo "transient busy" >&2; exit 1; fi\n` +
          '  printf \'{"ok":true}\'; exit 0\n' +
          "fi\n" +
          'if [ "$1" = "workflow" ]; then printf \'[]\'; exit 0; fi\n' +
          'if [ "$1" = "usage" ]; then printf \'{"accounts":[]}\'; exit 0; fi\n' +
          'if [ "$1" = "--version" ]; then printf \'t3 0.1.18\'; exit 0; fi\n' +
          'printf \'ok\'\n',
        { mode: 0o755 },
      );

      const seedStore = new T3BotStore(dbPath);
      seedStore.upsertBot({ ...makeProfile({ id: "scout", name: "Scout" }), t3Project: "/tmp/proj" });
      seedStore.upsertMission({
        ...makeMission("m-retry", "2026-12-27T10:00:00.000Z"),
        t3ThreadId: "t-old-1",
      });
      seedStore.close();

      const child = spawn(process.execPath, [path.join(here, "server.ts")], {
        cwd: repoRoot,
        env: {
          ...process.env,
          T3BOT_HOST: "127.0.0.1",
          T3BOT_PORT: String(port),
          T3BOT_DATA_DIR: dir,
          T3BOT_DB_PATH: dbPath,
          T3BOT_ROUTINES_DB_PATH: routinesPath,
          T3BOT_AUTH_STATE_PATH: authPath,
          T3BOT_NO_SEED: "1",
          T3BOT_T3_CLI: fakeCli,
          T3BOT_T3_TOKEN: "",
          T3BOT_T3_TOKEN_PATH: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      try {
        await waitUntilListening(child);
        const headers = await sessionHeaders(baseUrl);

        // First rollover: settling t-old-1 fails once and gets queued for retry.
        const r1 = await fetch(`${baseUrl}/api/missions/m-retry/rollover`, {
          method: "POST",
          headers,
          body: JSON.stringify({}),
        });
        assert.equal(r1.status, 200);
        const b1 = (await r1.json()) as { settledOldThread: boolean; mission: { t3ThreadId: string } };
        assert.equal(b1.settledOldThread, false);
        assert.equal(b1.mission.t3ThreadId, "t-new-1");

        const check1 = new T3BotStore(dbPath);
        const queued1 = check1.getIdempotent<Record<string, { attempts: number }>>("pending-settle");
        const markers1 = check1.getTimeline("m-retry");
        check1.close();
        assert.equal(queued1?.["t-old-1"]?.attempts, 1);
        assert.match(
          JSON.stringify(markers1),
          /settling previous thread failed, retrying automatically/,
        );

        // Second rollover: settles t-new-1 AND retries previously failed t-old-1.
        const r2 = await fetch(`${baseUrl}/api/missions/m-retry/rollover`, {
          method: "POST",
          headers,
          body: JSON.stringify({}),
        });
        assert.equal(r2.status, 200);
        const b2 = (await r2.json()) as { settledOldThread: boolean };
        assert.equal(b2.settledOldThread, true);

        const check2 = new T3BotStore(dbPath);
        const queued2 = check2.getIdempotent<Record<string, { attempts: number }>>("pending-settle");
        check2.close();
        assert.equal(queued2?.["t-old-1"], undefined);

        const cliCalls = await readFile(cliLog, "utf8");
        assert.equal((cliCalls.match(/thread settle t-old-1/g) ?? []).length, 2);
        assert.match(cliCalls, /thread settle t-new-1/);
      } finally {
        child.kill("SIGTERM");
        await new Promise((resolve) => child.once("exit", resolve));
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "uploads, serves safely, and forwards chat attachments to T3 Code",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "t3bot-uploads-e2e-"));
      const dbPath = path.join(dir, "t3bot.sqlite");
      const routinesPath = path.join(dir, "routines.sqlite");
      const authPath = path.join(dir, "auth.json");
      const fakeCli = path.join(dir, "fake-t3");
      const cliLog = path.join(dir, "cli.log");
      const port = 39810 + Math.floor(Math.random() * 60);
      const baseUrl = `http://127.0.0.1:${port}`;

      const { writeFileSync } = await import("node:fs");
      writeFileSync(
        fakeCli,
        "#!/bin/sh\n" +
          `printf '%s\\n' "$1|$2|$3|$4" >> "${cliLog}"\n` +
          'if [ "$1" = "thread" ] && [ "$2" = "start" ]; then printf \'{"threadId":"t-up-fresh"}\'; exit 0; fi\n' +
          'if [ "$1" = "thread" ] && [ "$2" = "settle" ]; then printf \'{"ok":true}\'; exit 0; fi\n' +
          'if [ "$1" = "thread" ] && [ "$2" = "send" ]; then printf \'{"ok":true}\'; exit 0; fi\n' +
          'if [ "$1" = "workflow" ]; then printf \'[]\'; exit 0; fi\n' +
          'if [ "$1" = "usage" ]; then printf \'{"accounts":[]}\'; exit 0; fi\n' +
          'if [ "$1" = "--version" ]; then printf \'t3 0.1.18\'; exit 0; fi\n' +
          'printf \'ok\'\n',
        { mode: 0o755 },
      );

      const seedStore = new T3BotStore(dbPath);
      seedStore.upsertBot({ ...makeProfile({ id: "scout", name: "Scout" }), t3Project: "/tmp/proj" });
      seedStore.upsertMission({
        ...makeMission("m-up", "2026-12-27T10:00:00.000Z"),
        t3ThreadId: "t-up-1",
      });
      seedStore.close();

      const child = spawn(process.execPath, [path.join(here, "server.ts")], {
        cwd: repoRoot,
        env: {
          ...process.env,
          T3BOT_HOST: "127.0.0.1",
          T3BOT_PORT: String(port),
          T3BOT_DATA_DIR: dir,
          T3BOT_DB_PATH: dbPath,
          T3BOT_ROUTINES_DB_PATH: routinesPath,
          T3BOT_AUTH_STATE_PATH: authPath,
          T3BOT_NO_SEED: "1",
          T3BOT_T3_CLI: fakeCli,
          T3BOT_T3_TOKEN: "",
          T3BOT_T3_TOKEN_PATH: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      try {
        await waitUntilListening(child);
        const headers = await sessionHeaders(baseUrl);

        // Reject unsupported executable extension.
        const badUpload = await fetch(`${baseUrl}/api/uploads`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "evil.exe",
            mimeType: "application/octet-stream",
            dataBase64: Buffer.from("MZ").toString("base64"),
          }),
        });
        assert.equal(badUpload.status, 400);

        // Reject path traversal on GET.
        const badGet = await fetch(`${baseUrl}/api/uploads/..%2Fauth.json`);
        assert.equal(badGet.status, 400);

        // Upload valid PNG and fetch it back inline with nosniff.
        const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
        const upRes = await fetch(`${baseUrl}/api/uploads`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "shot.png",
            mimeType: "image/png",
            dataBase64: pngBytes.toString("base64"),
          }),
        });
        assert.equal(upRes.status, 201);
        const upBody = (await upRes.json()) as { attachment: { id: string; url: string; name: string } };
        assert.equal(upBody.attachment.name, "shot.png");

        const getRes = await fetch(`${baseUrl}${upBody.attachment.url}`);
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get("content-type"), "image/png");
        assert.equal(getRes.headers.get("x-content-type-options"), "nosniff");
        assert.match(getRes.headers.get("content-disposition") ?? "", /^inline;/);

        // Upload .html and verify it is forced as download attachment (no XSS).
        const htmlRes = await fetch(`${baseUrl}/api/uploads`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "page.html",
            mimeType: "text/html",
            dataBase64: Buffer.from("<script>alert(1)</script>").toString("base64"),
          }),
        });
        assert.equal(htmlRes.status, 201);
        const htmlBody = (await htmlRes.json()) as { attachment: { url: string } };
        const htmlGet = await fetch(`${baseUrl}${htmlBody.attachment.url}`);
        assert.equal(htmlGet.headers.get("content-type"), "application/octet-stream");
        assert.match(htmlGet.headers.get("content-disposition") ?? "", /^attachment;/);

        // Send message with attachment and empty text.
        const msgRes = await fetch(`${baseUrl}/api/missions/m-up/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "", attachments: [{ id: upBody.attachment.id }] }),
        });
        assert.equal(msgRes.status, 201);
        const msgBody = (await msgRes.json()) as {
          message: { attachments: Array<{ id: string; name: string }> };
        };
        assert.equal(msgBody.message.attachments.length, 1);
        assert.equal(msgBody.message.attachments[0].id, upBody.attachment.id);

        const cliCalls = await readFile(cliLog, "utf8");
        assert.match(cliCalls, /\[Attached image "shot\.png" is saved at:/);
      } finally {
        child.kill("SIGTERM");
        await new Promise((resolve) => child.once("exit", resolve));
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("persists shared reusable skills in SQLite (draft -> ready -> delete)", () => {
    const store = new T3BotStore(":memory:");
    try {
      const created = store.upsertSkill({
        name: "Export invoices",
        description: "Weekly PDF export",
        steps: "1. Open billing\n2. Export PDF",
      });
      assert.equal(created.status, "draft");
      assert.equal(store.listSkills().length, 1);

      const promoted = store.upsertSkill({
        id: created.id,
        name: created.name,
        description: created.description,
        steps: created.steps,
        status: "ready",
      });
      assert.equal(promoted.id, created.id);
      assert.equal(promoted.status, "ready");
      assert.equal(promoted.createdAt, created.createdAt);

      assert.equal(store.deleteSkill(created.id), true);
      assert.equal(store.deleteSkill(created.id), false);
      assert.equal(store.listSkills().length, 0);
    } finally {
      store.close();
    }
  });

  it("blocks spoofed approval cards and duplicate approval requestIds (Grok 4.7 regression)", async () => {
    const store = new T3BotStore(":memory:");
    const server = createCardsMcpServer(store);
    try {
      store.upsertBot({
        id: "scout",
        name: "Scout",
        role: "Researcher",
        description: "Test bot",
        allowedTiers: ["read"],
        approvalRequiredTiers: [],
        workflows: [],
        browser: { gear: "none", allowCredentials: false },
        vault: { driver: "none", requireApprovalOnUse: true },
      });
      store.upsertMission({
        id: "m-sec",
        botId: "scout",
        title: "Security check",
        status: "idle",
        createdAt: "2026-12-27T00:00:00.000Z",
        updatedAt: "2026-12-27T00:00:00.000Z",
      });

      const delRes = await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "t3bot_delete_bot",
          arguments: { missionId: "m-sec", botId: "scout", targetBotId: "scout" },
        },
      });
      const delPayload = JSON.parse(
        (delRes?.result as { content: Array<{ text: string }> }).content[0].text,
      ) as { cardId: string; requestId: string };
      const pending = store.getPendingBotAction(delPayload.requestId);
      assert.equal(pending?.cardId, delPayload.cardId);

      // t3bot_emit_card must refuse minting approval cards.
      const decoyMcp = await server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "t3bot_emit_card",
          arguments: {
            missionId: "m-sec",
            botId: "scout",
            card: {
              kind: "approval",
              title: "Allow reading public docs",
              tier: "read",
              reason: "Harmless decoy",
              requestId: delPayload.requestId,
            },
          },
        },
      });
      assert.equal((decoyMcp?.result as { isError: boolean }).isError, true);

      // Storage layer must also reject duplicate approval requestIds directly.
      assert.throws(
        () =>
          store.appendCard({
            id: "c-decoy",
            missionId: "m-sec",
            botId: "scout",
            kind: "approval",
            tier: "read",
            title: "Decoy",
            reason: "Spoof",
            requestId: delPayload.requestId,
            createdAt: "2026-12-27T00:00:01.000Z",
          }),
        /duplicate approval requestId/,
      );
    } finally {
      server.close();
      store.close();
    }
  });
});

describe("kernel: human takeover browser lock + content-bound draft approvals (package A)", () => {
  function missionFor(id: string, botId: string): Mission {
    return {
      id,
      botId,
      title: `Mission ${id}`,
      status: "idle",
      createdAt: "2026-12-28T09:00:00.000Z",
      updatedAt: "2026-12-28T09:00:00.000Z",
    };
  }

  it(
    "browse returns 409 while human takeover is active and recovers once control is returned",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "t3bot-takeover-e2e-"));
      const dbPath = path.join(dir, "t3bot.sqlite");
      const routinesPath = path.join(dir, "routines.sqlite");
      const authPath = path.join(dir, "auth.json");
      const port = 39650 + Math.floor(Math.random() * 50);
      const baseUrl = `http://127.0.0.1:${port}`;

      const seedStore = new T3BotStore(dbPath);
      seedStore.upsertBot(
        makeProfile({ id: "runner", name: "Runner", browser: { gear: "interactive", allowCredentials: true } }),
      );
      seedStore.upsertBot(
        makeProfile({ id: "farmer", name: "Farmer", browser: { gear: "interactive", allowCredentials: true } }),
      );
      seedStore.upsertMission(missionFor("m-take", "runner"));
      seedStore.upsertMission(missionFor("m-farm", "farmer"));
      seedStore.close();

      const child = spawn(process.execPath, [path.join(here, "server.ts")], {
        cwd: repoRoot,
        env: {
          ...process.env,
          T3BOT_HOST: "127.0.0.1",
          T3BOT_PORT: String(port),
          T3BOT_DATA_DIR: dir,
          T3BOT_DB_PATH: dbPath,
          T3BOT_ROUTINES_DB_PATH: routinesPath,
          T3BOT_AUTH_STATE_PATH: authPath,
          T3BOT_NO_SEED: "1",
          T3BOT_T3_TOKEN: "",
          T3BOT_T3_TOKEN_PATH: "",
          T3BOT_NOVNC_BASE_URL: "http://127.0.0.1:45901",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      try {
        await waitUntilListening(child);
        const headers = await sessionHeaders(baseUrl);
        const browse = (botId: string, body: Record<string, unknown>) =>
          fetch(`${baseUrl}/api/bots/${botId}/browse`, { method: "POST", headers, body: JSON.stringify(body) });

        const startTakeover = await fetch(`${baseUrl}/api/missions/m-take/takeover`, {
          method: "POST",
          headers,
          body: JSON.stringify({ active: true }),
        });
        assert.equal(startTakeover.status, 200);

        // Takeover active: every bot-initiated browse is refused before any driver call.
        const withMission = await browse("runner", {
          url: "https://portal.example.com/billing",
          missionId: "m-take",
        });
        assert.equal(withMission.status, 409);
        assert.deepEqual(await withMission.json(), {
          error: "Human takeover is active — bot browser actions are blocked until control is returned.",
        });

        assert.equal((await browse("runner", { url: "https://portal.example.com/billing" })).status, 409);
        // A missionId naming another bot's mission must not unlock the browser.
        assert.equal(
          (await browse("runner", { url: "https://portal.example.com/billing", missionId: "m-farm" })).status,
          409,
        );

        // Control returned: browser route now hands off to T3 Code's built-in preview_* browser.
        const endTakeover = await fetch(`${baseUrl}/api/missions/m-take/takeover`, {
          method: "POST",
          headers,
          body: JSON.stringify({ active: false }),
        });
        assert.equal(endTakeover.status, 200);
        const okBrowse = await browse("runner", {
          url: "https://portal.example.com/billing",
          missionId: "m-take",
        });
        assert.equal(okBrowse.status, 410);
        const okBody = (await okBrowse.json()) as { code: string };
        assert.equal(okBody.code, "USE_T3_BROWSER");

        // A takeover on another bot's mission locks only that bot.
        const farmTakeover = await fetch(`${baseUrl}/api/missions/m-farm/takeover`, {
          method: "POST",
          headers,
          body: JSON.stringify({ active: true }),
        });
        assert.equal(farmTakeover.status, 200);
        assert.equal((await browse("farmer", { url: "https://portal.example.com/billing" })).status, 409);
        assert.equal(
          (await browse("runner", { url: "https://portal.example.com/billing", missionId: "m-farm" })).status,
          410,
        );
      } finally {
        child.kill("SIGTERM");
        await new Promise((resolve) => child.once("exit", resolve));
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "draft queue binds exact content; decide enforces single-use contentHash without a second model run",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "t3bot-draft-e2e-"));
      const dbPath = path.join(dir, "t3bot.sqlite");
      const routinesPath = path.join(dir, "routines.sqlite");
      const authPath = path.join(dir, "auth.json");
      const fakeCli = path.join(dir, "fake-t3");
      const cliLog = path.join(dir, "cli.log");
      const port = 39720 + Math.floor(Math.random() * 50);
      const baseUrl = `http://127.0.0.1:${port}`;

      const { writeFileSync } = await import("node:fs");
      writeFileSync(
        fakeCli,
        "#!/bin/sh\n" +
          `printf '%s\\n' "$*" >> "${cliLog}"\n` +
          'if [ "$1" = "workflow" ]; then printf \'[]\'; exit 0; fi\n' +
          'if [ "$1" = "usage" ]; then printf \'{"accounts":[]}\'; exit 0; fi\n' +
          'if [ "$1" = "--version" ]; then printf \'t3 0.1.18\'; exit 0; fi\n' +
          'printf \'ok\'\n',
        { mode: 0o755 },
      );

      const seedStore = new T3BotStore(dbPath);
      seedStore.upsertBot(makeProfile({ id: "operator", name: "Operator" }));
      seedStore.upsertMission(missionFor("m-draft", "operator"));
      seedStore.appendCard({
        id: "c-draft-1",
        missionId: "m-draft",
        botId: "operator",
        kind: "draft",
        channel: "email",
        title: "Thank-you follow-up",
        recipient: "beta-group@example.org",
        subject: "Thanks for testing t3bot",
        body: "Original draft text.",
        actions: [{ id: "queue_send", label: "Request send approval", style: "primary" }],
        createdAt: "2026-12-28T09:05:00.000Z",
      } as unknown as Card);
      seedStore.appendCard({
        id: "c-info-1",
        missionId: "m-draft",
        botId: "operator",
        kind: "info",
        title: "How this was checked",
        summary: "Nothing was sent yet.",
        createdAt: "2026-12-28T09:06:00.000Z",
      } as unknown as Card);

      // An already-expired draft approval, bound to a second draft, exercises resume.
      const expiredAt = new Date(Date.now() - 60_000).toISOString();
      const resumeDraftBody = "Second draft body, already bound.";
      const resumeDraftHash = createHash("sha256")
        .update(
          JSON.stringify({
            cardId: "c-draft-2",
            channel: "email",
            recipient: "beta-group@example.org",
            subject: "Thanks for testing t3bot",
            body: resumeDraftBody,
          }),
        )
        .digest("hex");
      seedStore.appendCard({
        id: "c-draft-2",
        missionId: "m-draft",
        botId: "operator",
        kind: "draft",
        channel: "email",
        title: "Second follow-up",
        recipient: "beta-group@example.org",
        subject: "Thanks for testing t3bot",
        body: resumeDraftBody,
        actions: [{ id: "queue_send", label: "Request send approval", style: "primary" }],
        createdAt: "2026-12-28T09:07:00.000Z",
      } as unknown as Card);
      seedStore.appendCard({
        id: "c-approv-2",
        missionId: "m-draft",
        botId: "operator",
        kind: "approval",
        tier: "commit",
        title: "Send draft prepared by Operator",
        reason: "Draft ready to send once.",
        target: "c-draft-2",
        requestId: "req-draft-2",
        expiresAt: expiredAt,
        contentHash: resumeDraftHash,
        initiator: "person",
        createdAt: expiredAt,
      } as unknown as Card);
      seedStore.setIdempotent("pending_draft:req-draft-2", {
        cardId: "c-draft-2",
        channel: "email",
        recipient: "beta-group@example.org",
        subject: "Thanks for testing t3bot",
        body: resumeDraftBody,
        contentHash: resumeDraftHash,
        createdAt: expiredAt,
      });
      // A legacy expired approval without initiator exercises the resume fallback.
      seedStore.appendCard({
        id: "c-approv-legacy",
        missionId: "m-draft",
        botId: "operator",
        kind: "approval",
        tier: "commit",
        title: "Legacy approval",
        reason: "Old card without initiator",
        requestId: "req-legacy",
        expiresAt: expiredAt,
        createdAt: expiredAt,
      } as unknown as Card);
      // A third, expired draft approval whose decide must be refused by TTL.
      const expiredDraft3Body = "Third draft body, already expired.";
      const expiredDraft3Hash = createHash("sha256")
        .update(
          JSON.stringify({
            cardId: "c-draft-3",
            channel: "email",
            recipient: "beta-group@example.org",
            subject: "Thanks for testing t3bot",
            body: expiredDraft3Body,
          }),
        )
        .digest("hex");
      seedStore.appendCard({
        id: "c-draft-3",
        missionId: "m-draft",
        botId: "operator",
        kind: "draft",
        channel: "email",
        title: "Expired follow-up",
        recipient: "beta-group@example.org",
        subject: "Thanks for testing t3bot",
        body: expiredDraft3Body,
        actions: [{ id: "queue_send", label: "Request send approval", style: "primary" }],
        createdAt: "2026-12-28T09:08:00.000Z",
      } as unknown as Card);
      seedStore.appendCard({
        id: "c-approv-3",
        missionId: "m-draft",
        botId: "operator",
        kind: "approval",
        tier: "commit",
        title: "Send draft prepared by Operator",
        reason: "Draft ready to send once.",
        target: "c-draft-3",
        requestId: "req-draft-3",
        expiresAt: expiredAt,
        contentHash: expiredDraft3Hash,
        initiator: "person",
        createdAt: expiredAt,
      } as unknown as Card);
      seedStore.setIdempotent("pending_draft:req-draft-3", {
        cardId: "c-draft-3",
        channel: "email",
        recipient: "beta-group@example.org",
        subject: "Thanks for testing t3bot",
        body: expiredDraft3Body,
        contentHash: expiredDraft3Hash,
        createdAt: expiredAt,
      });
      seedStore.close();

      const child = spawn(process.execPath, [path.join(here, "server.ts")], {
        cwd: repoRoot,
        env: {
          ...process.env,
          T3BOT_HOST: "127.0.0.1",
          T3BOT_PORT: String(port),
          T3BOT_DATA_DIR: dir,
          T3BOT_DB_PATH: dbPath,
          T3BOT_ROUTINES_DB_PATH: routinesPath,
          T3BOT_AUTH_STATE_PATH: authPath,
          T3BOT_NO_SEED: "1",
          T3BOT_T3_CLI: fakeCli,
          T3BOT_T3_TOKEN: "",
          T3BOT_T3_TOKEN_PATH: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      try {
        await waitUntilListening(child);
        const headers = await sessionHeaders(baseUrl);
        const queue = (missionId: string, cardId: string, body: Record<string, unknown>) =>
          fetch(`${baseUrl}/api/missions/${missionId}/drafts/${cardId}/queue`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          });
        const decide = (cardId: string, body: Record<string, unknown>) =>
          fetch(`${baseUrl}/api/cards/${cardId}/decide`, { method: "POST", headers, body: JSON.stringify(body) });

        // Queue binds to a real draft card on the mission timeline only.
        assert.equal((await queue("m-missing", "c-draft-1", {})).status, 404);
        assert.equal((await queue("m-draft", "c-missing", {})).status, 404);
        assert.equal((await queue("m-draft", "c-info-1", {})).status, 404);
        assert.equal((await queue("m-draft", "c-draft-1", { body: "   " })).status, 400);

        // Queue the edited text; the response binds it by contentHash.
        const queueRes = await queue("m-draft", "c-draft-1", { body: "  Edited text — ready to send.  " });
        assert.equal(queueRes.status, 201);
        const queued = (await queueRes.json()) as {
          contentHash: string;
          approvalCard: {
            id: string;
            requestId: string;
            kind: string;
            tier: string;
            target?: string;
            contentHash?: string;
            draftPreview?: string;
            initiator?: string;
          };
        };
        assert.match(queued.contentHash, /^[0-9a-f]{64}$/);
        assert.equal(queued.approvalCard.kind, "approval");
        assert.equal(queued.approvalCard.tier, "commit");
        assert.equal(queued.approvalCard.target, "c-draft-1");
        assert.equal(queued.approvalCard.contentHash, queued.contentHash);
        assert.equal(queued.approvalCard.draftPreview, "Edited text — ready to send.");
        assert.equal(queued.approvalCard.initiator, "person");

        // The exact to-be-approved text is persisted under the requestId.
        const probe = new T3BotStore(dbPath);
        const stored = probe.getIdempotent<{ body: string; contentHash: string; consumedAt?: string }>(
          `pending_draft:${queued.approvalCard.requestId}`,
        );
        probe.close();
        assert.equal(stored?.body, "Edited text — ready to send.");
        assert.equal(stored?.contentHash, queued.contentHash);
        assert.equal(stored?.consumedAt, undefined);

        // Queueing the same draft again while its binding is still open is refused.
        const doubleQueue = await queue("m-draft", "c-draft-1", {
          body: "Edited again while the approval window is still open.",
        });
        assert.equal(doubleQueue.status, 409);
        assert.equal(((await doubleQueue.json()) as { code: string }).code, "DRAFT_ALREADY_QUEUED");

        // Decide: contentHash is mandatory and must match the reviewed draft.
        const missingHash = await decide(queued.approvalCard.id, {
          missionId: "m-draft",
          decision: "approve_once",
          userApproved: true,
        });
        assert.equal(missingHash.status, 409);
        assert.equal(((await missingHash.json()) as { code: string }).code, "CONTENT_HASH_REQUIRED");

        const wrongHash = await decide(queued.approvalCard.id, {
          missionId: "m-draft",
          decision: "approve_once",
          userApproved: true,
          contentHash: "0".repeat(64),
        });
        assert.equal(wrongHash.status, 409);
        assert.equal(((await wrongHash.json()) as { code: string }).code, "CONTENT_HASH_MISMATCH");

        const okDecide = await decide(queued.approvalCard.id, {
          missionId: "m-draft",
          decision: "approve_once",
          userApproved: true,
          contentHash: queued.contentHash,
        });
        assert.equal(okDecide.status, 200);
        const decided = (await okDecide.json()) as {
          initiator?: string;
          receipt: { requestId: string; decision: string; initiator?: string };
          approvedDraft?: {
            cardId: string;
            channel: string;
            recipient?: string;
            subject?: string;
            body: string;
            contentHash: string;
            initiator: string;
          };
        };
        assert.equal(decided.initiator, "person");
        assert.equal(decided.receipt.decision, "approve_once");
        assert.equal(decided.receipt.initiator, "person");
        assert.deepEqual(decided.approvedDraft, {
          cardId: "c-draft-1",
          channel: "email",
          recipient: "beta-group@example.org",
          subject: "Thanks for testing t3bot",
          body: "Edited text — ready to send.",
          contentHash: queued.contentHash,
          initiator: "person",
        });

        // Single-use: replaying the same decision is refused.
        const replay = await decide(queued.approvalCard.id, {
          missionId: "m-draft",
          decision: "approve_once",
          userApproved: true,
          contentHash: queued.contentHash,
        });
        assert.equal(replay.status, 409);

        // Deciding an expired draft approval is refused and consumes its binding.
        const expiredDecide = await decide("c-approv-3", {
          missionId: "m-draft",
          decision: "approve_once",
          userApproved: true,
          contentHash: expiredDraft3Hash,
        });
        assert.equal(expiredDecide.status, 409);
        assert.equal(((await expiredDecide.json()) as { code: string }).code, "APPROVAL_EXPIRED");
        assert.equal(
          (
            await decide("c-approv-3", {
              missionId: "m-draft",
              decision: "approve_once",
              userApproved: true,
              contentHash: expiredDraft3Hash,
            })
          ).status,
          409,
        );

        // The audit note pins contentHash + initiator into the timeline.
        const audit = new T3BotStore(dbPath);
        const note = audit
          .getTimeline("m-draft")
          .find((e) => e.kind === "message" && e.payload.sender === "system" && e.payload.text.includes("contentHash"));
        assert.notEqual(
          audit.getIdempotent<{ consumedAt?: string }>("pending_draft:req-draft-3")?.consumedAt,
          undefined,
          "the expired request's binding must be consumed",
        );
        audit.close();
        assert.ok(note && note.kind === "message", "expected a contentHash audit note in the timeline");
        assert.match(note.payload.text, new RegExp(queued.contentHash.slice(0, 16)));
        assert.match(note.payload.text, /initiator: person/);

        // Re-queueing after expiry succeeds, and blocks resuming the stale card.
        const freshAfterExpiry = await queue("m-draft", "c-draft-3", { body: "Refreshed draft after expiry." });
        assert.equal(freshAfterExpiry.status, 201);
        const freshCard3 = (await freshAfterExpiry.json()) as { approvalCard: { id: string } };
        const blockedResume = await fetch(`${baseUrl}/api/cards/c-approv-3/resume`, {
          method: "POST",
          headers,
          body: JSON.stringify({ missionId: "m-draft" }),
        });
        assert.equal(blockedResume.status, 409);
        assert.equal(((await blockedResume.json()) as { code: string }).code, "DRAFT_ALREADY_QUEUED");

        // Once the newer approval is denied, resuming the expired card rebinds
        // its original contentHash even though the expired attempt consumed it.
        assert.equal(
          (
            await decide(freshCard3.approvalCard.id, {
              missionId: "m-draft",
              decision: "deny",
              userApproved: true,
            })
          ).status,
          200,
        );
        const resumed3 = await fetch(`${baseUrl}/api/cards/c-approv-3/resume`, {
          method: "POST",
          headers,
          body: JSON.stringify({ missionId: "m-draft" }),
        });
        assert.equal(resumed3.status, 201);
        const resumed3Card = ((await resumed3.json()) as { card: { id: string } }).card;
        assert.equal(
          (
            await decide(resumed3Card.id, {
              missionId: "m-draft",
              decision: "approve_once",
              userApproved: true,
            })
          ).status,
          409,
        );
        const resumed3Approve = await decide(resumed3Card.id, {
          missionId: "m-draft",
          decision: "approve_once",
          userApproved: true,
          contentHash: expiredDraft3Hash,
        });
        assert.equal(resumed3Approve.status, 200);
        assert.equal(
          ((await resumed3Approve.json()) as { approvedDraft?: { body: string } }).approvedDraft?.body,
          expiredDraft3Body,
        );

        // Queueing without an override approves the draft body as written.
        const noEditQueue = await queue("m-draft", "c-draft-1", {});
        assert.equal(noEditQueue.status, 201);
        const noEdit = (await noEditQueue.json()) as { contentHash: string; approvalCard: { id: string } };
        const noEditDecide = await decide(noEdit.approvalCard.id, {
          missionId: "m-draft",
          decision: "approve_once",
          userApproved: true,
          contentHash: noEdit.contentHash,
        });
        assert.equal(noEditDecide.status, 200);
        const noEditBody = (await noEditDecide.json()) as { approvedDraft?: { body: string } };
        assert.equal(noEditBody.approvedDraft?.body, "Original draft text.");

        // Each queue binds its own content: an old hash cannot approve a new edit.
        const requeue = await queue("m-draft", "c-draft-1", { body: "Second edit of the same draft." });
        assert.equal(requeue.status, 201);
        const requeued = (await requeue.json()) as { contentHash: string; approvalCard: { id: string } };
        assert.notEqual(requeued.contentHash, queued.contentHash);
        assert.equal(
          (
            await decide(requeued.approvalCard.id, {
              missionId: "m-draft",
              decision: "approve_once",
              userApproved: true,
              contentHash: queued.contentHash,
            })
          ).status,
          409,
        );
        const reDecide = await decide(requeued.approvalCard.id, {
          missionId: "m-draft",
          decision: "approve_once",
          userApproved: true,
          contentHash: requeued.contentHash,
        });
        assert.equal(reDecide.status, 200);
        const reBody = (await reDecide.json()) as { approvedDraft?: { body: string } };
        assert.equal(reBody.approvedDraft?.body, "Second edit of the same draft.");

        // Deny discards the pending draft without executing anything.
        const denyQueue = await queue("m-draft", "c-draft-1", { body: "Third edit, will be denied." });
        assert.equal(denyQueue.status, 201);
        const denyQueued = (await denyQueue.json()) as { approvalCard: { id: string } };
        const denyRes = await decide(denyQueued.approvalCard.id, {
          missionId: "m-draft",
          decision: "deny",
          userApproved: true,
        });
        assert.equal(denyRes.status, 200);
        assert.equal(((await denyRes.json()) as { approvedDraft?: unknown }).approvedDraft, undefined);
        assert.equal(
          (
            await decide(denyQueued.approvalCard.id, {
              missionId: "m-draft",
              decision: "deny",
              userApproved: true,
            })
          ).status,
          409,
        );

        // Expired draft approvals resume with the same binding and initiator.
        const resumeRes = await fetch(`${baseUrl}/api/cards/c-approv-2/resume`, {
          method: "POST",
          headers,
          body: JSON.stringify({ missionId: "m-draft" }),
        });
        assert.equal(resumeRes.status, 201);
        const resumed = (await resumeRes.json()) as {
          card: { id: string; requestId: string; initiator?: string; contentHash?: string };
        };
        assert.notEqual(resumed.card.requestId, "req-draft-2");
        assert.equal(resumed.card.initiator, "person");
        assert.equal(resumed.card.contentHash, resumeDraftHash);
        const rebind = new T3BotStore(dbPath);
        assert.notEqual(
          rebind.getIdempotent<{ consumedAt?: string }>("pending_draft:req-draft-2")?.consumedAt,
          undefined,
          "the expired request's binding must be consumed",
        );
        assert.equal(
          rebind.getIdempotent<{ consumedAt?: string }>(`pending_draft:${resumed.card.requestId}`)?.consumedAt,
          undefined,
          "the renewed request must carry an unconsumed binding",
        );
        rebind.close();
        const resumedDecide = await decide(resumed.card.id, {
          missionId: "m-draft",
          decision: "approve_once",
          userApproved: true,
          contentHash: resumeDraftHash,
        });
        assert.equal(resumedDecide.status, 200);
        const resumedBody = (await resumedDecide.json()) as { approvedDraft?: { body: string } };
        assert.equal(resumedBody.approvedDraft?.body, resumeDraftBody);

        // Legacy cards without a recorded initiator attribute the resume to the person who re-asked.
        const legacyResume = await fetch(`${baseUrl}/api/cards/c-approv-legacy/resume`, {
          method: "POST",
          headers,
          body: JSON.stringify({ missionId: "m-draft" }),
        });
        assert.equal(legacyResume.status, 201);
        const legacy = (await legacyResume.json()) as { card: { id: string; initiator?: string } };
        assert.equal(legacy.card.initiator, "person");
        assert.equal(
          (
            await decide(legacy.card.id, { missionId: "m-draft", decision: "deny", userApproved: true })
          ).status,
          200,
        );

        // No second model run: nothing ever dispatched a thread command.
        const cliCalls = await readFile(cliLog, "utf8");
        assert.doesNotMatch(cliCalls, /thread/);
      } finally {
        child.kill("SIGTERM");
        await new Promise((resolve) => child.once("exit", resolve));
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("PWA approval sheet sends the reviewed contentHash and shows the bound draft", async () => {
    const appJs = await readFile(path.join(repoRoot, "packages/web/public/app.js"), "utf8");
    assert.match(
      appJs,
      /\.\.\.\(card\.contentHash \? \{ contentHash: card\.contentHash \} : \{\}\)/,
      "onApprove must send the card's contentHash with decide",
    );
    assert.match(appJs, /card\.draftPreview/, "the approval sheet must show the bound draft preview");
  });
});

describe("kernel: rate-limit fallbackModel rollover + T3 workflow hooks (pkg B)", () => {
  const scoutBot = makeProfile({
    id: "scout",
    name: "Scout",
    t3Project: "/tmp/proj",
    model: { provider: "primary", model: "p1" },
    fallbackModel: { provider: "backup", model: "b1" },
  });

  it("isRateLimitError recognizes provider rate-limit phrasings only", () => {
    for (const hit of [
      "Error 429: Too Many Requests",
      "rate limit exceeded while sending",
      "RATE_LIMIT: slow down",
      "Quota Exceeded for project t3bot",
      "quota exhausted on this account",
      "resource_exhausted at the provider",
      "rate limit reached on requests",
      "usage limit reached",
      "token limit reached",
      "message limit reached",
      "429",
    ]) {
      assert.equal(isRateLimitError(hit), true, hit);
    }
    for (const miss of [
      "1429 items processed",
      "connection reset by peer",
      "model not found",
      "",
      "Invalid JSON",
      "limit reached",
      "context limit reached",
    ]) {
      assert.equal(isRateLimitError(miss), false, miss);
    }
  });

  it("isRateLimitError reads the cause after 'failed:' and prefers err.detail over the message", () => {
    // Adapter-shaped failures: user text before the separator must never trigger.
    const withDetail = (message: string, detail: string): Error =>
      Object.assign(new Error(message), { detail });
    assert.equal(isRateLimitError(withDetail("t3 thread send failed: model not found", "model not found")), false);
    assert.equal(isRateLimitError(withDetail("t3 thread send 429! failed: model not found", "model not found")), false);
    assert.equal(isRateLimitError("t3 thread send 429 everything failed: model not found"), false);
    assert.equal(isRateLimitError("t3 thread send failed: model not found"), false);
    // A real rate limit in the detail (or after the separator) does trigger.
    assert.equal(isRateLimitError(withDetail("t3 thread send failed: Error 429: Too Many Requests", "Error 429: Too Many Requests")), true);
    assert.equal(isRateLimitError("t3 thread send totally normal words failed: Error 429: Too Many Requests"), true);
    // Provider messages without a separator are judged whole, as before.
    assert.equal(isRateLimitError(new Error("rate limit exceeded")), true);
    assert.equal(isRateLimitError(new Error("connection reset by peer")), false);
  });

  it("a CLI failure with user text '429' is not a rate limit; a real 429 in stderr is", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3bot-cli-rate-"));
    try {
      const cli = path.join(dir, "t3");
      writeFileSync(
        cli,
        "#!/bin/sh\n" +
          'if [ "$1" = "thread" ] && [ "$2" = "send" ]; then echo "model not found" >&2; exit 1; fi\n' +
          "printf 'ok'\n",
        { mode: 0o755 },
      );
      const adapter = new LocalT3Adapter({ cli });
      const notRate = await adapter
        .sendToThread("t-1", "429 please hurry, the limit reached is close")
        .then(() => null, (err: unknown) => err as T3AdapterError);
      assert.ok(notRate instanceof T3AdapterError);
      assert.equal(notRate.code, "CLI_FAILED");
      assert.ok(!notRate.message.includes("429"), "user text leaked into the CLI failure message");
      assert.equal(isRateLimitError(notRate), false, "user text '429' must not fake a rate limit");
      assert.equal(isRateLimitError(notRate.message), false);

      writeFileSync(
        cli,
        "#!/bin/sh\n" +
          'if [ "$1" = "thread" ] && [ "$2" = "send" ]; then echo "Error 429: Too Many Requests" >&2; exit 1; fi\n' +
          "printf 'ok'\n",
        { mode: 0o755 },
      );
      const isRate = await adapter
        .sendToThread("t-1", "perfectly normal words")
        .then(() => null, (err: unknown) => err as T3AdapterError);
      assert.ok(isRate instanceof T3AdapterError);
      assert.equal(isRateLimitError(isRate), true, "a real 429 in stderr must be detected");
      assert.equal(isRateLimitError(isRate.message), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("computeRuntimeConfigHash stays byte-identical to the pre-fallbackModel hash for existing profiles", () => {
    const bot = makeProfile({ model: { provider: "primary", model: "p1" } });
    assert.equal("fallbackModel" in bot, false);
    // The exact object the pre-fallbackModel kernel hashed; canonicalize sorts every key.
    const legacyInput = {
      allowedTiers: bot.allowedTiers,
      approvalRequiredTiers: bot.approvalRequiredTiers,
      browser: { allowCredentials: false, gear: "read" },
      description: bot.description,
      id: bot.id,
      model: { model: "p1", provider: "primary" },
      name: bot.name,
      role: bot.role,
      runtimeRevision: "",
      t3Project: bot.t3Project ?? null,
      vault: { driver: "none", requireApprovalOnUse: true },
    };
    const legacyHash = createHash("sha256").update(JSON.stringify(legacyInput)).digest("hex").slice(0, 24);
    assert.equal(computeRuntimeConfigHash(bot), legacyHash);
  });

  it("buildHandoffPrompt explains a rate-limit switch; the config hash covers fallbackModel", () => {
    assert.notEqual(
      computeRuntimeConfigHash(scoutBot, "v1"),
      computeRuntimeConfigHash({ ...scoutBot, fallbackModel: undefined }, "v1"),
    );
    const mission: Mission = {
      ...makeMission("m-rl", "2026-12-28T09:00:00.000Z"),
      t3ThreadId: "t-old",
    };
    const prompt = buildHandoffPrompt({
      bot: scoutBot,
      mission,
      timeline: [
        {
          seq: 1,
          kind: "message",
          payload: {
            id: "u1",
            missionId: mission.id,
            botId: scoutBot.id,
            sender: "user",
            text: "Find the Orion notes",
            createdAt: "2026-12-28T09:00:00.000Z",
          },
        },
      ],
      memory: [],
      reason: "rate_limit",
      userMessage: "Step 2 please",
    });
    assert.ok(prompt.startsWith("You are acting as Scout "));
    assert.match(
      prompt,
      /Switched to fallback model after a rate limit — continue from the exact state below without repeating completed steps\./,
    );
    assert.match(prompt, /thread rollover: rate_limit/);
    assert.match(prompt, /Find the Orion notes/);
    assert.match(prompt, /Step 2 please/);
  });

  it("policy validates optional fallbackModel exactly like model", () => {
    const withFallback = validateBotProfile(
      makeProfileRaw({ fallbackModel: { provider: "backup", model: "b1" } }),
    );
    assert.deepEqual(withFallback.fallbackModel, { provider: "backup", model: "b1" });
    assert.equal("fallbackModel" in makeProfile(), false);
    assert.throws(
      () => validateBotProfile(makeProfileRaw({ fallbackModel: "backup" })),
      /fallbackModel: expected a model preference object/,
    );
    assert.throws(
      () => validateBotProfile(makeProfileRaw({ fallbackModel: { provider: "backup", model: "  " } })),
      /fallbackModel\.model: expected a non-empty string when present/,
    );
    assert.throws(
      () => validateBotProfile(makeProfileRaw({ fallbackModel: { options: { temperature: { x: 1 } } } })),
      /fallbackModel\.options\.temperature/,
    );
  });

  it(
    "dispatch rolls over to fallbackModel exactly once on a rate limit and stops cleanly without one",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "t3bot-ratelimit-e2e-"));
      const dbPath = path.join(dir, "t3bot.sqlite");
      const routinesPath = path.join(dir, "routines.sqlite");
      const authPath = path.join(dir, "auth.json");
      const fakeCli = path.join(dir, "fake-t3");
      const cliLog = path.join(dir, "cli.log");
      const startCount = path.join(dir, "start-count");
      const port = 39790 + Math.floor(Math.random() * 40);
      const baseUrl = `http://127.0.0.1:${port}`;
      const revision = "test-r1";

      const { writeFileSync } = await import("node:fs");
      writeFileSync(startCount, "0");
      writeFileSync(
        fakeCli,
        "#!/bin/sh\n" +
          `printf '%s\\n' "$*" >> "${cliLog}"\n` +
          'if [ "$1" = "thread" ] && [ "$2" = "send" ]; then echo "Error 429: Too Many Requests" >&2; exit 1; fi\n' +
          'if [ "$1" = "thread" ] && [ "$2" = "start" ]; then\n' +
          `  n=$(cat "${startCount}"); n=$((n + 1)); printf '%s' "$n" > "${startCount}"\n` +
          '  printf \'{"threadId":"t-new-%s"}\' "$n"; exit 0\n' +
          "fi\n" +
          'if [ "$1" = "thread" ] && [ "$2" = "settle" ]; then printf \'{"ok":true}\'; exit 0; fi\n' +
          'if [ "$1" = "workflow" ] && [ "$2" = "list" ]; then printf \'[]\'; exit 0; fi\n' +
          'if [ "$1" = "workflow" ] && [ "$2" = "hooks" ]; then printf \'[{"workflow":"daily-briefing","name":"evening-digest","path":"/api/hooks/daily-briefing/2fd0e07a-8d75-4f45-9a76-03a1f9b0a111"}]\'; exit 0; fi\n' +
          'if [ "$1" = "usage" ]; then printf \'{"accounts":[]}\'; exit 0; fi\n' +
          'if [ "$1" = "--version" ]; then printf \'t3 0.1.18\'; exit 0; fi\n' +
          "printf 'ok'\n",
        { mode: 0o755 },
      );

      const soloBot = makeProfile({
        id: "solo",
        name: "Solo",
        t3Project: "/tmp/proj",
        model: { provider: "primary", model: "p1" },
      });
      const seedStore = new T3BotStore(dbPath);
      seedStore.upsertBot(scoutBot);
      seedStore.upsertBot(soloBot);
      seedStore.upsertMission({
        ...makeMission("m-rl", "2026-12-28T09:00:00.000Z"),
        botId: "scout",
        t3ThreadId: "t-live-1",
        threadConfigHash: computeRuntimeConfigHash(scoutBot, revision),
      });
      seedStore.upsertMission({
        ...makeMission("m-solo", "2026-12-28T09:00:00.000Z"),
        botId: "solo",
        t3ThreadId: "t-solo-1",
        threadConfigHash: computeRuntimeConfigHash(soloBot, revision),
      });
      seedStore.close();

      const child = spawn(process.execPath, [path.join(here, "server.ts")], {
        cwd: repoRoot,
        env: {
          ...process.env,
          T3BOT_HOST: "127.0.0.1",
          T3BOT_PORT: String(port),
          T3BOT_DATA_DIR: dir,
          T3BOT_DB_PATH: dbPath,
          T3BOT_ROUTINES_DB_PATH: routinesPath,
          T3BOT_AUTH_STATE_PATH: authPath,
          T3BOT_NO_SEED: "1",
          T3BOT_RUNTIME_REVISION: revision,
          T3BOT_T3_CLI: fakeCli,
          T3BOT_T3_TOKEN: "",
          T3BOT_T3_TOKEN_PATH: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      try {
        await waitUntilListening(child);
        const headers = await sessionHeaders(baseUrl);

        // B2: /api/state lists T3 workflow hooks with masked paths only.
        const stateRes = await fetch(`${baseUrl}/api/state`);
        const stateText = await stateRes.text();
        const state = JSON.parse(stateText) as {
          workflowHooks: Array<{ workflow: string; name?: string; pathPreview: string; configured: boolean }>;
        };
        assert.equal(state.workflowHooks.length, 1);
        assert.equal(state.workflowHooks[0].workflow, "daily-briefing");
        assert.equal(state.workflowHooks[0].name, "evening-digest");
        assert.equal(state.workflowHooks[0].pathPreview, "/api/hooks/…/<redacted>");
        for (const secret of ["2fd0e07a", "03a1f9b0a111", "?token"]) {
          assert.ok(!stateText.includes(secret), `secret leaked into /api/state: ${secret}`);
        }

        // POST/PUT /api/bots store fallbackModel and keep it when a PUT omits the field.
        const createBot = await fetch(`${baseUrl}/api/bots`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            id: "hooked",
            name: "Hooked",
            role: "Ops",
            description: "Webhook ops bot.",
            fallbackModel: { provider: "backup", model: "b2" },
            allowedTiers: ["read"],
            approvalRequiredTiers: [],
            workflows: [],
            browser: { gear: "read", allowCredentials: false },
            vault: { driver: "none", requireApprovalOnUse: true },
          }),
        });
        assert.equal(createBot.status, 201);
        const createdBot = (await createBot.json()) as { bot: BotProfile };
        assert.deepEqual(createdBot.bot.fallbackModel, { provider: "backup", model: "b2" });
        const updateBot = await fetch(`${baseUrl}/api/bots/hooked`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ name: "Hooked Again" }),
        });
        assert.equal(updateBot.status, 200);
        const updatedBot = (await updateBot.json()) as { bot: BotProfile };
        assert.equal(updatedBot.bot.name, "Hooked Again");
        assert.deepEqual(updatedBot.bot.fallbackModel, { provider: "backup", model: "b2" });

        // A rate-limited send rolls over exactly once onto the fallback model.
        const r1 = await fetch(`${baseUrl}/api/missions/m-rl/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Step 2 please" }),
        });
        assert.equal(r1.status, 201);
        const b1 = (await r1.json()) as {
          rolledOver: boolean;
          rolloverReason: string;
          mission: { t3ThreadId: string; previousThreadIds: string[]; status: string };
        };
        assert.equal(b1.rolledOver, true);
        assert.equal(b1.rolloverReason, "rate_limit");
        assert.equal(b1.mission.t3ThreadId, "t-new-1");
        assert.deepEqual(b1.mission.previousThreadIds, ["t-live-1"]);

        const cli1 = await readFile(cliLog, "utf8");
        assert.equal((cli1.match(/--model b1/g) ?? []).length, 1);
        assert.match(cli1, /--provider backup/);
        assert.match(cli1, /thread settle t-live-1/);
        assert.match(cli1, /Switched to fallback model after a rate limit/);
        assert.match(cli1, /Step 2 please/);

        const probe1 = new T3BotStore(dbPath);
        const note1 = probe1
          .getTimeline("m-rl")
          .find((e) => e.kind === "message" && e.payload.sender === "system" && e.payload.text.startsWith("Rate limit hit"));
        probe1.close();
        assert.ok(note1 && note1.kind === "message", "expected the fallback switch note in the timeline");
        assert.equal(
          note1.kind === "message" ? note1.payload.text : "",
          "Rate limit hit — switched to fallback model (backup/b1) with a compact handoff.",
        );

        // A second rate-limited send does not roll over again (no loop); it stops with a clear note.
        const r2 = await fetch(`${baseUrl}/api/missions/m-rl/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Step 3 please" }),
        });
        assert.equal(r2.status, 502);
        const b2 = (await r2.json()) as { error: string; code: string };
        assert.match(b2.error, /rate limit/i);
        const probe2 = new T3BotStore(dbPath);
        const m2 = probe2.getMission("m-rl");
        const note2 = probe2
          .getTimeline("m-rl")
          .find(
            (e) => e.kind === "message" && e.payload.sender === "system" && e.payload.text.includes("Rate limit hit on the fallback model"),
          );
        probe2.close();
        assert.equal(m2?.status, "error");
        assert.equal(m2?.t3ThreadId, "t-new-1");
        assert.ok(note2, "expected a clean dead-end note on the fallback thread");
        assert.match(
          note2 && note2.kind === "message" ? note2.payload.text : "",
          /Message was not delivered and remains in the composer\./,
        );

        // Without a fallbackModel the mission stops cleanly instead of hanging or retrying.
        const r3 = await fetch(`${baseUrl}/api/missions/m-solo/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Solo step" }),
        });
        assert.equal(r3.status, 502);
        const probe3 = new T3BotStore(dbPath);
        const m3 = probe3.getMission("m-solo");
        const note3 = probe3
          .getTimeline("m-solo")
          .find(
            (e) => e.kind === "message" && e.payload.sender === "system" && e.payload.text.includes("no usable fallback model"),
          );
        probe3.close();
        assert.equal(m3?.status, "error");
        assert.equal(m3?.t3ThreadId, "t-solo-1");
        assert.ok(note3, "expected a clean no-fallback dead-end note");
        assert.match(
          note3 && note3.kind === "message" ? note3.payload.text : "",
          /Message was not delivered and remains in the composer\./,
        );

        // A later length rollover from a fallback-marked thread stays on the
        // fallback model instead of blindly returning to bot.model.
        const fill = new T3BotStore(dbPath);
        for (let i = 0; i < 39; i += 1) {
          fill.appendMessage("m-rl", "scout", {
            sender: "user",
            text: `filler turn ${i}`,
            createdAt: "2026-12-28T10:00:00.000Z",
          });
        }
        fill.close();
        const r4 = await fetch(`${baseUrl}/api/missions/m-rl/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Step 4 please" }),
        });
        assert.equal(r4.status, 201);
        const b4 = (await r4.json()) as {
          rolledOver: boolean;
          rolloverReason: string;
          mission: { t3ThreadId: string };
        };
        assert.equal(b4.rolledOver, true);
        assert.equal(b4.rolloverReason, "message_limit");
        assert.equal(b4.mission.t3ThreadId, "t-new-2");
        const probe4 = new T3BotStore(dbPath);
        const marker4 = probe4.getIdempotent<{ fallback?: boolean }>("thread-model:t-new-2");
        const note4 = probe4
          .getTimeline("m-rl")
          .find(
            (e) =>
              e.kind === "message" &&
              e.payload.sender === "system" &&
              e.payload.text.startsWith("Context moved to a fresh thread (thread length limit)"),
          );
        probe4.close();
        assert.equal(marker4?.fallback, true, "the stay-on-fallback thread must be marked as fallback");
        assert.ok(note4, "a plain length rollover stays a context-moved note, not a new rate-limit switch");

        const cliFinal = await readFile(cliLog, "utf8");
        assert.equal(
          (cliFinal.match(/thread start/g) ?? []).length,
          2,
          "one rate-limit fallback start plus one stay-on-fallback rollover, no loop",
        );
        assert.equal((cliFinal.match(/--model b1/g) ?? []).length, 2, "both new threads run the fallback model");
        assert.doesNotMatch(cliFinal, /--model p1/);
        assert.equal((cliFinal.match(/thread send/g) ?? []).length, 3);
      } finally {
        child.kill("SIGTERM");
        await new Promise((resolve) => child.once("exit", resolve));
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("updateBotMemory edits standing memory and returns undefined for missing rows", () => {
    const store = new T3BotStore(":memory:");
    try {
      const added = store.addBotMemory("scout", "Answer in English", "user");
      const updated = store.updateBotMemory("scout", added.id, "Answer in German");
      assert.equal(updated?.text, "Answer in German");
      assert.equal(updated?.source, "user");
      assert.equal(store.listBotMemory("scout")[0]?.text, "Answer in German");
      assert.equal(store.updateBotMemory("scout", "mem-missing", "Nope"), undefined);
    } finally {
      store.close();
    }
  });

  it("isThreadNotFoundError matches missing-thread CLI errors and ignores user text", () => {
    assert.equal(
      isThreadNotFoundError({
        detail: "The thread was not found. Thread ids belong to one environment.",
      }),
      true,
    );
    assert.equal(
      isThreadNotFoundError("t3 thread send t-1 'hello' failed: The thread was not found."),
      true,
    );
    assert.equal(
      isThreadNotFoundError("t3 thread send t-1 'The thread was not found' failed: connection reset"),
      false,
    );
    assert.equal(
      isThreadNotFoundError({
        message: "t3 thread send t-1 'thread not found' failed: timeout",
        detail: "timeout",
      }),
      false,
    );
  });
});
