/**
 * Phase 2.4 unit tests: deterministic heartbeat routines (SSRF blocking,
 * transition-only triggers, budgets), the real voice bridge (honest
 * unconfigured fallback, xai_realtime secret mint, hard approval refusals)
 * and multi-user RBAC. node:test + node:assert/strict, zero external deps.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  RoutineStore,
  RoutineUrlError,
  RoutineValidationError,
  assertSafeRoutineUrl,
  assertSafeRoutineUrlResolved,
  evaluateRoutine,
  type RoutineDefinition,
  type RoutineEvalState,
} from "./routines.ts";
const T0 = Date.parse("2026-12-27T10:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function routine(overrides: Partial<RoutineDefinition> = {}): RoutineDefinition {
  return {
    id: "watch-build",
    name: "Watch build",
    botId: "scout",
    prompt: "The build pipeline changed state, investigate.",
    intervalSec: 300,
    maxRunsPerDay: 5,
    cooldownSec: 60,
    enabled: true,
    predicate: { kind: "http_status", url: "https://ci.example.com/status", expectStatus: 200 },
    ...overrides,
  };
}

function jsonOk(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fetchStatus(status: number): typeof fetch {
  return (async () => new Response("body", { status })) as unknown as typeof fetch;
}

describe("routines: URL safety (SSRF / scheme blocking)", () => {
  it("rejects non-http(s) schemes", () => {
    for (const url of [
      "file:///etc/passwd",
      "data:text/html,hello",
      "ftp://example.com/file",
      "gopher://example.com",
      "javascript:alert(1)",
      "ws://example.com/socket",
    ]) {
      assert.throws(() => assertSafeRoutineUrl(url), RoutineUrlError, url);
    }
  });

  it("rejects unparseable URLs and embedded credentials", () => {
    assert.throws(() => assertSafeRoutineUrl("not a url"), RoutineUrlError);
    assert.throws(() => assertSafeRoutineUrl(""), RoutineUrlError);
    assert.throws(() => assertSafeRoutineUrl("https://user:pass@example.com/feed"), RoutineUrlError);
  });

  it("rejects loopback and private targets by default", () => {
    for (const url of [
      "http://localhost/status",
      "http://localhost.:8080/status",
      "http://app.localhost/status",
      "http://127.0.0.1/status",
      "http://127.1/status", // WHATWG URL normalizes to 127.0.0.1
      "http://2130706433/status", // decimal loopback, normalized to 127.0.0.1
      "http://0x7f.0.0.1/status", // hex loopback, normalized to 127.0.0.1
      "http://10.1.2.3/status",
      "http://172.16.0.9/status",
      "http://172.31.255.255/status",
      "http://192.168.1.1/status",
      "http://169.254.169.254/latest/meta-data", // cloud metadata endpoint
      "http://0.0.0.0/status",
      "http://100.64.0.7/status", // CGNAT range
      "http://[::1]/status",
      "http://[::]/status",
      "http://[::ffff:10.0.0.1]/status", // IPv4-mapped private
      "http://[fe80::1%25eth0]/status", // link-local with zone id
      "http://[fc00::5]/status", // IPv6 unique-local
    ]) {
      assert.throws(() => assertSafeRoutineUrl(url), RoutineUrlError, url);
    }
  });

  it("allows public http(s) targets and returns the parsed URL", () => {
    const url = assertSafeRoutineUrl("https://ci.example.com/status?x=1");
    assert.equal(url.hostname, "ci.example.com");
    assert.equal(url.protocol, "https:");
    assert.doesNotThrow(() => assertSafeRoutineUrl("http://example.com/feed"));
  });

  it("allowLocalTargets permits loopback/private but never other schemes", () => {
    assert.doesNotThrow(() => assertSafeRoutineUrl("http://127.0.0.1:3000/health", { allowLocalTargets: true }));
    assert.doesNotThrow(() => assertSafeRoutineUrl("http://192.168.0.10:3000/health", { allowLocalTargets: true }));
    assert.throws(() => assertSafeRoutineUrl("file:///etc/passwd", { allowLocalTargets: true }), RoutineUrlError);
  });

  it("evaluateRoutine throws on unsafe predicate URLs without fetching", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return new Response("x", { status: 200 });
    }) as unknown as typeof fetch;
    const local = routine({ predicate: { kind: "http_status", url: "http://169.254.169.254/meta", expectStatus: 200 } });
    await assert.rejects(evaluateRoutine(local, undefined, { now: T0, fetchFn }), RoutineUrlError);
    assert.equal(calls, 0);
  });

  it("blocks hostnames whose DNS records resolve to loopback/private IPs", async () => {
    const lookupLoopback = async () => [{ address: "::1", family: 6 }];
    await assert.rejects(
      assertSafeRoutineUrlResolved("http://localtest.me/status", { lookupFn: lookupLoopback }),
      RoutineUrlError,
    );
    const lookupMapped = async () => [{ address: "::ffff:127.0.0.1", family: 6 }];
    await assert.rejects(
      assertSafeRoutineUrlResolved("https://rebind.example/status", { lookupFn: lookupMapped }),
      RoutineUrlError,
    );
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return new Response("INTERNAL_SECRET_TOKEN", { status: 200 });
    }) as unknown as typeof fetch;
    const watch = routine({ predicate: { kind: "http_contains", url: "http://localtest.me/s", needle: "SECRET" } });
    await assert.rejects(evaluateRoutine(watch, undefined, { now: T0, fetchFn, lookupFn: lookupLoopback }), RoutineUrlError);
    assert.equal(calls, 0);
  });

  it("re-validates 3xx redirect targets and blocks redirects to private hosts", async () => {
    const seen: string[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push(String(url));
      assert.equal(init?.redirect, "manual");
      return new Response("", {
        status: 302,
        headers: { location: "http://127.0.0.1:9999/secret" },
      });
    }) as unknown as typeof fetch;
    const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const watch = routine({ predicate: { kind: "http_contains", url: "https://example.com/start", needle: "SECRET" } });
    await assert.rejects(evaluateRoutine(watch, undefined, { now: T0, fetchFn, lookupFn: publicLookup }), RoutineUrlError);
    assert.deepEqual(seen, ["https://example.com/start"]);
  });

  it("enforces redirect hop limit and caps http_contains body reads", async () => {
    const loopFetch = (async () =>
      new Response("", { status: 302, headers: { location: "https://example.com/loop" } })) as unknown as typeof fetch;
    const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    await assert.rejects(
      evaluateRoutine(routine({ predicate: { kind: "http_status", url: "https://example.com/loop", expectStatus: 200 } }), undefined, {
        now: T0,
        fetchFn: loopFetch,
        lookupFn: publicLookup,
      }),
      RoutineUrlError,
    );

    const bigBody = `${"a".repeat(300 * 1024)}SECRET_PAST_CAP`;
    const bigFetch = (async () => new Response(bigBody, { status: 200 })) as unknown as typeof fetch;
    const res = await evaluateRoutine(
      routine({ predicate: { kind: "http_contains", url: "https://example.com/big", needle: "SECRET_PAST_CAP" } }),
      undefined,
      { now: T0, fetchFn: bigFetch, lookupFn: publicLookup },
    );
    assert.equal(res.predicateOk, false);
  });
});

describe("routines: transition-only triggering", () => {
  it("first observation only establishes a baseline and never triggers", async () => {
    const watch = routine();
    const result = await evaluateRoutine(watch, undefined, { now: T0, fetchFn: fetchStatus(500) });
    assert.equal(result.triggered, false, "a fresh routine must not burn an LLM wake");
    assert.equal(result.reason, "predicate_steady_not_ok");
    assert.equal(result.predicateOk, false);
    assert.equal(result.nextState.runsToday, 0);
    assert.equal(result.nextState.lastPredicateOk, false);
  });

  it("the failure transition triggers once, steady failure never re-spams", async () => {
    const failing = routine();
    let state: RoutineEvalState = { lastPredicateOk: true, runsToday: 0, dayKey: "2026-12-27" };

    let result = await evaluateRoutine(failing, state, { now: T0, fetchFn: fetchStatus(500) });
    assert.equal(result.triggered, true);
    assert.equal(result.reason, "predicate_failed");
    assert.equal(result.predicateOk, false);
    assert.equal(result.nextState.runsToday, 1);
    state = result.nextState;

    for (let i = 1; i <= 3; i += 1) {
      result = await evaluateRoutine(failing, state, { now: T0 + i * 60_000, fetchFn: fetchStatus(500) });
      assert.equal(result.triggered, false, `tick ${i} must not re-trigger`);
      assert.equal(result.reason, "predicate_steady_not_ok");
      assert.equal(result.nextState.runsToday, 1);
      state = result.nextState;
    }
    assert.equal(state.lastPredicateOk, false);
  });

  it("true -> false and false -> true transitions each trigger exactly once", async () => {
    const watch = routine();
    // Healthy baseline (no trigger), then a flap down, then recovery.
    const baseline = await evaluateRoutine(watch, undefined, { now: T0, fetchFn: fetchStatus(200) });
    assert.equal(baseline.triggered, false);
    let state = baseline.nextState;
    assert.equal(state.runsToday, 0);

    let result = await evaluateRoutine(watch, state, { now: T0 + 60_000, fetchFn: fetchStatus(500) });
    assert.equal(result.triggered, true);
    assert.equal(result.reason, "predicate_failed");
    state = result.nextState;

    result = await evaluateRoutine(watch, state, { now: T0 + 120_000, fetchFn: fetchStatus(500) });
    assert.equal(result.triggered, false);
    assert.equal(result.reason, "predicate_steady_not_ok");
    state = result.nextState;

    result = await evaluateRoutine(watch, state, { now: T0 + 180_000, fetchFn: fetchStatus(200) });
    assert.equal(result.triggered, true);
    assert.equal(result.reason, "predicate_recovered");
    assert.equal(result.predicateOk, true);
    state = result.nextState;

    result = await evaluateRoutine(watch, state, { now: T0 + 240_000, fetchFn: fetchStatus(200) });
    assert.equal(result.triggered, false);
    assert.equal(result.reason, "predicate_steady_ok");
    assert.equal(state.runsToday, 2);
  });

  it("http_contains triggers on needle appearance and disappearance", async () => {
    const contains = routine({
      predicate: { kind: "http_contains", url: "https://status.example.com/", needle: "SOLD OUT" },
    });
    const clean = jsonOk({ status: "all good" });
    const soldOut = jsonOk({ status: "SOLD OUT" });

    // Baseline: needle absent, no trigger.
    const baseline = await evaluateRoutine(contains, undefined, { now: T0, fetchFn: async () => clean });
    assert.equal(baseline.triggered, false);
    assert.equal(baseline.predicateOk, false);
    let state = baseline.nextState;

    // Needle appears: exactly one wake.
    let result = await evaluateRoutine(contains, state, { now: T0 + 60_000, fetchFn: async () => soldOut });
    assert.equal(result.triggered, true);
    assert.equal(result.reason, "needle_found");
    assert.equal(result.predicateOk, true);
    state = result.nextState;

    // Needle gone: recovery wake.
    result = await evaluateRoutine(contains, state, { now: T0 + 120_000, fetchFn: async () => clean });
    assert.equal(result.triggered, true);
    assert.equal(result.reason, "needle_lost");
    assert.equal(result.predicateOk, false);

    // Still clean: quiet again.
    result = await evaluateRoutine(contains, result.nextState, { now: T0 + 180_000, fetchFn: async () => clean });
    assert.equal(result.triggered, false);
    assert.equal(result.reason, "predicate_steady_not_ok");
  });

  it("network errors count as predicate failure, not engine crashes", async () => {
    const failing: typeof fetch = (async () => {
      throw new Error("ECONNREFUSED simulated");
    }) as unknown as typeof fetch;
    const watch = routine();
    const healthy: RoutineEvalState = { lastPredicateOk: true, runsToday: 0, dayKey: "2026-12-27" };
    const result = await evaluateRoutine(watch, healthy, { now: T0, fetchFn: failing });
    assert.equal(result.triggered, true);
    assert.equal(result.reason, "predicate_failed");
    assert.equal(result.predicateOk, false);
  });

  it("disabled routines never fetch and leave state untouched", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return new Response("x", { status: 200 });
    }) as unknown as typeof fetch;
    const disabled = routine({ enabled: false });
    const prev: RoutineEvalState = { runsToday: 2, dayKey: "2026-12-26" };
    const result = await evaluateRoutine(disabled, prev, { now: T0, fetchFn });
    assert.equal(result.triggered, false);
    assert.equal(result.reason, "routine_disabled");
    assert.equal(calls, 0);
    assert.deepEqual(result.nextState, prev);
  });

  it("rejects invalid routine definitions with collected issues", async () => {
    await assert.rejects(
      evaluateRoutine(routine({ intervalSec: 0, enabled: "yes" as unknown as boolean }), undefined, { now: T0 }),
      RoutineValidationError,
    );
    await assert.rejects(
      evaluateRoutine(
        routine({ predicate: { kind: "http_status", url: "https://x.example.com", expectStatus: 42 } }),
        undefined,
        { now: T0 },
      ),
      RoutineValidationError,
    );
  });
});

describe("routines: bounded budgets", () => {
  it("maxRunsPerDay caps triggers and freezes observation while capped", async () => {
    const capped = routine({ maxRunsPerDay: 1, cooldownSec: 0 });
    const healthy: RoutineEvalState = { lastPredicateOk: true, runsToday: 0, dayKey: "2026-12-27" };
    // The failure transition triggers and burns the whole daily budget.
    const first = await evaluateRoutine(capped, healthy, { now: T0, fetchFn: fetchStatus(500) });
    assert.equal(first.triggered, true);
    let state = first.nextState;
    assert.equal(state.runsToday, 1);

    // Even a genuine recovery transition is blocked by the daily cap...
    let calls = 0;
    const countingFetch = (async () => {
      calls += 1;
      return new Response("x", { status: 200 });
    }) as unknown as typeof fetch;
    const blocked = await evaluateRoutine(capped, state, { now: T0 + 60_000, fetchFn: countingFetch });
    assert.equal(blocked.triggered, false);
    assert.equal(blocked.reason, "daily_budget_exhausted");
    assert.equal(calls, 0, "capped routines must not even fetch");
    assert.equal(blocked.nextState.runsToday, 1);
    assert.equal(blocked.nextState.lastPredicateOk, false, "stale observation kept while capped");
  });

  it("cooldownSec swallows flaps inside the cooldown window", async () => {
    const flappy = routine({ cooldownSec: 60 });
    // A trigger just happened at T0 while the predicate was still ok.
    const justTriggered: RoutineEvalState = {
      lastCheckAt: new Date(T0).toISOString(),
      lastTriggeredAt: new Date(T0).toISOString(),
      lastPredicateOk: true,
      runsToday: 1,
      dayKey: "2026-12-27",
    };
    let state = justTriggered;

    // A recovery flap 10s later: observed, recorded, but NOT triggered.
    let result = await evaluateRoutine(flappy, state, { now: T0 + 10_000, fetchFn: fetchStatus(500) });
    assert.equal(result.triggered, false);
    assert.equal(result.reason, "cooldown_active");
    assert.equal(result.nextState.lastPredicateOk, false, "the flap is still recorded");
    assert.equal(result.nextState.runsToday, 1);
    state = result.nextState;

    // Steady not-ok stays quiet.
    result = await evaluateRoutine(flappy, state, { now: T0 + 20_000, fetchFn: fetchStatus(500) });
    assert.equal(result.triggered, false);
    assert.equal(result.reason, "predicate_steady_not_ok");

    // The next genuine transition after the cooldown triggers again.
    result = await evaluateRoutine(flappy, state, { now: T0 + 70_000, fetchFn: fetchStatus(200) });
    assert.equal(result.triggered, true);
    assert.equal(result.reason, "predicate_recovered");
    assert.equal(result.nextState.runsToday, 2);
  });

  it("day rollover resets runsToday and reopens the budget", async () => {
    const capped = routine({ maxRunsPerDay: 1, cooldownSec: 0 });
    const yesterday: RoutineEvalState = {
      lastTriggeredAt: new Date(T0 - 2 * DAY_MS).toISOString(),
      lastPredicateOk: true,
      runsToday: 1,
      dayKey: "2026-12-26",
    };
    // Still capped on the old day.
    const sameDay = await evaluateRoutine(capped, yesterday, { now: Date.parse("2026-12-26T23:59:00Z"), fetchFn: fetchStatus(500) });
    assert.equal(sameDay.triggered, false);
    assert.equal(sameDay.reason, "daily_budget_exhausted");
    assert.equal(sameDay.nextState.dayKey, "2026-12-26");

    // After midnight the budget resets and the stale true -> false transition fires.
    const nextDay = await evaluateRoutine(capped, yesterday, { now: T0, fetchFn: fetchStatus(500) });
    assert.equal(nextDay.triggered, true);
    assert.equal(nextDay.reason, "predicate_failed");
    assert.equal(nextDay.nextState.dayKey, "2026-12-27");
    assert.equal(nextDay.nextState.runsToday, 1);
    assert.match(nextDay.nextState.dayKey, /^\d{4}-\d{2}-\d{2}$/);
  });

  it("interval_only routines trigger on interval and never fetch", async () => {
    const ticker = routine({
      predicate: { kind: "interval_only" },
      intervalSec: 60,
      cooldownSec: 0,
    });
    const mustNotFetch: typeof fetch = (async () => {
      throw new Error("interval_only must never fetch");
    }) as unknown as typeof fetch;

    const first = await evaluateRoutine(ticker, undefined, { now: T0, fetchFn: mustNotFetch });
    assert.equal(first.triggered, true);
    assert.equal(first.reason, "interval_elapsed");
    assert.equal(first.predicateOk, true);
    let state = first.nextState;

    // Too soon: quiet.
    let result = await evaluateRoutine(ticker, state, { now: T0 + 30_000, fetchFn: mustNotFetch });
    assert.equal(result.triggered, false);
    assert.equal(result.reason, "interval_not_elapsed");
    state = result.nextState;

    // Interval elapsed: trigger again.
    result = await evaluateRoutine(ticker, state, { now: T0 + 61_000, fetchFn: mustNotFetch });
    assert.equal(result.triggered, true);
    assert.equal(result.nextState.runsToday, 2);
    state = result.nextState;

    // Cooldown longer than interval still gates interval_only routines.
    const slowTicker = routine({ predicate: { kind: "interval_only" }, intervalSec: 60, cooldownSec: 120 });
    const tick = await evaluateRoutine(slowTicker, undefined, { now: T0, fetchFn: mustNotFetch });
    assert.equal(tick.triggered, true);
    const gated = await evaluateRoutine(slowTicker, tick.nextState, { now: T0 + 61_000, fetchFn: mustNotFetch });
    assert.equal(gated.triggered, false);
    assert.equal(gated.reason, "cooldown_active");
    const later = await evaluateRoutine(slowTicker, gated.nextState, { now: T0 + 125_000, fetchFn: mustNotFetch });
    assert.equal(later.triggered, true);
  });
});

describe("routines: RoutineStore (standalone SQLite)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "t3bot-routines-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("defaults to :memory: and round-trips definitions", () => {
    const store = new RoutineStore();
    const watch = routine();
    const ticker = routine({
      id: "ticker",
      name: "Ticker",
      predicate: { kind: "interval_only" },
    });
    store.upsert(watch);
    store.upsert(ticker);
    // list() is ordered by id ASC ("ticker" < "watch-build"), not insertion.
    assert.deepEqual(store.list(), [ticker, watch]);
    assert.deepEqual(store.get("ticker"), ticker);
    assert.equal(store.get("nope"), undefined);
    store.close();
  });

  it("rejects invalid or unsafe definitions", () => {
    const store = new RoutineStore();
    assert.throws(() => store.upsert(routine({ id: "" })), RoutineValidationError);
    assert.throws(
      () => store.upsert(routine({ predicate: { kind: "http_status", url: "http://10.0.0.5/x", expectStatus: 200 } })),
      RoutineUrlError,
    );
    assert.equal(store.list().length, 0);
    store.close();
  });

  it("persists definitions and state across reopen; remove drops both", () => {
    const dbPath = path.join(tmpDir, "routines.db");
    const watch = routine();
    const store = new RoutineStore(dbPath);
    store.upsert(watch);
    const state: RoutineEvalState = {
      lastCheckAt: new Date(T0).toISOString(),
      lastTriggeredAt: new Date(T0).toISOString(),
      lastPredicateOk: false,
      runsToday: 3,
      dayKey: "2026-12-27",
    };
    store.saveState(watch.id, state);
    assert.deepEqual(store.getState(watch.id), state);
    store.close();

    const reopened = new RoutineStore(dbPath);
    assert.deepEqual(reopened.list(), [watch]);
    assert.deepEqual(reopened.getState(watch.id), state);
    assert.equal(reopened.remove(watch.id), true);
    assert.equal(reopened.remove(watch.id), false);
    assert.deepEqual(reopened.getState(watch.id), { runsToday: 0, dayKey: "" });
    assert.deepEqual(reopened.list(), []);
    reopened.close();
  });
});
