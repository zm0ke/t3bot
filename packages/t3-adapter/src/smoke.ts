import { createT3Adapter } from "./index.ts";
import type { T3Adapter } from "../../contracts/src/index.ts";

type CheckStatus = "PASS" | "FAIL" | "SKIP";

interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
}

const EVENT_STREAM_TIMEOUT_MS = 10_000;

function requiresWs(argv: string[]): boolean {
  return argv.includes("--require-ws") || ["1", "true"].includes(process.env.T3BOT_REQUIRE_WS ?? "");
}

function hasWsToken(): boolean {
  return Boolean(process.env.T3BOT_T3_TOKEN || process.env.T3BOT_T3_TOKEN_PATH);
}

async function run(name: string, fn: () => Promise<string> | string): Promise<Check> {
  try {
    return { name, status: "PASS", detail: await fn() };
  } catch (err) {
    return { name, status: "FAIL", detail: err instanceof Error ? err.message : String(err) };
  }
}

function skipped(name: string, reason: string): Check {
  return { name, status: "SKIP", detail: reason };
}

function uniqueWorkflows(workflows: Array<{ name: string }>): number {
  return new Set(workflows.map((workflow) => workflow.name)).size;
}

async function eventStreamSummary(adapter: T3Adapter): Promise<string> {
  const controller = new AbortController();
  const seen: string[] = [];
  let lastProblem = "";
  const done = adapter.subscribeEvents?.((event) => {
    seen.push(event.type === "change" ? `change:${event.kind}` : event.type);
    if (event.type === "reconnecting") lastProblem = event.detail;
    if (event.type === "snapshot") controller.abort();
  }, controller.signal);
  if (!done) throw new Error("subscribeEvents is not available");

  const timeout = setTimeout(() => controller.abort(), EVENT_STREAM_TIMEOUT_MS);
  try {
    await done;
  } finally {
    clearTimeout(timeout);
  }
  if (!seen.includes("snapshot")) {
    throw new Error(
      lastProblem
        ? `no shell snapshot within ${EVENT_STREAM_TIMEOUT_MS / 1000} s (${lastProblem})`
        : `no shell snapshot within ${EVENT_STREAM_TIMEOUT_MS / 1000} s`,
    );
  }
  return seen.join(" → ");
}

async function main(): Promise<void> {
  const requireWs = requiresWs(process.argv.slice(2));
  const adapter = createT3Adapter();
  const checks: Check[] = [];

  const health = await run("health", async () => {
    const result = await adapter.health();
    if (!result.ok) throw new Error(result.detail ?? "t3 is not reachable");
    return `t3 ${result.version ?? "unknown"} (${result.detail ?? "ok"})`;
  });
  checks.push(health);

  if (health.status === "PASS") {
    checks.push(
      await run("listWorkflowRuns", async () => {
        const runs = await adapter.listWorkflowRuns();
        return `${runs.length} run(s)`;
      }),
      await run("listWorkflows", async () => {
        const workflows = await adapter.listWorkflows();
        if (workflows.length !== uniqueWorkflows(workflows)) throw new Error("workflow names are not unique");
        return `${workflows.length} workflow name(s)`;
      }),
      await run("getUsage", async () => {
        const usage = await adapter.getUsage();
        const accounts =
          usage.raw && typeof usage.raw === "object" && "accounts" in usage.raw
            ? ((usage.raw as { accounts?: unknown[] }).accounts?.length ?? 0)
            : 0;
        return `${accounts} account(s) at ${usage.fetchedAt}`;
      }),
    );
  } else {
    for (const name of ["listWorkflowRuns", "listWorkflows", "getUsage"]) {
      checks.push(skipped(name, "t3 is not reachable"));
    }
  }

  if (!hasWsToken()) {
    const reason = "no T3BOT_T3_TOKEN or T3BOT_T3_TOKEN_PATH set";
    for (const name of ["listPendingApprovals (WS)", "listPendingQuestions (WS)", "subscribeEvents (WS)"]) {
      checks.push(requireWs ? { name, status: "FAIL", detail: reason } : skipped(name, reason));
    }
  } else {
    checks.push(
      await run("listPendingApprovals (WS)", async () => {
        const pending = await adapter.listPendingApprovals();
        return `${pending.length} pending approval(s)`;
      }),
      await run("listPendingQuestions (WS)", async () => {
        const pending = await adapter.listPendingQuestions();
        return `${pending.length} pending question(s)`;
      }),
      await run("subscribeEvents (WS)", () => eventStreamSummary(adapter)),
    );
  }

  const tally: Record<CheckStatus, number> = { PASS: 0, FAIL: 0, SKIP: 0 };
  for (const check of checks) {
    tally[check.status] += 1;
    console.log(`[${check.status}] ${check.name}: ${check.detail}`);
  }
  console.log(`${tally.PASS} passed, ${tally.FAIL} failed, ${tally.SKIP} skipped`);

  if (tally.FAIL > 0) {
    process.exitCode = 1;
  }
}

await main();
