/**
 * Deterministic heartbeat routine engine (Node 22 built-ins only).
 *
 * A routine is a scheduled "wake the LLM" rule for one bot. The engine is
 * strictly deterministic: every decision is derived from the routine
 * definition, the previous evaluation state and the injected clock/fetch —
 * never from wall-clock surprises inside the module. The LLM is only woken on
 * a predicate *transition* (steady states never re-spam), and every wake is
 * bounded by `maxRunsPerDay` and `cooldownSec`.
 *
 * URL safety: predicates may only talk to plain `http(s)` origins, and
 * loopback/private/link-local targets (SSRF) are rejected by default.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { mkdirSync } from "node:fs";
import { isIPv4, isIPv6 } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";

export type RoutinePredicate =
  | { kind: "http_status"; url: string; expectStatus: number }
  | { kind: "http_contains"; url: string; needle: string }
  | { kind: "interval_only" };

export interface RoutineDefinition {
  id: string;
  name: string;
  botId: string;
  prompt: string;
  /**
   * For `interval_only` routines: seconds between two triggered runs. For
   * `http_*` predicates this is the intended heartbeat cadence for the
   * caller's ticks; triggering itself is purely transition-based.
   */
  intervalSec: number;
  /** Hard cap of triggered runs per UTC day (budget bound). */
  maxRunsPerDay: number;
  /** Minimum seconds between any two triggers, even across predicate flaps. */
  cooldownSec: number;
  enabled: boolean;
  predicate: RoutinePredicate;
}

export interface RoutineEvalState {
  lastCheckAt?: string;
  lastTriggeredAt?: string;
  lastPredicateOk?: boolean;
  runsToday: number;
  dayKey: string;
}

export interface RoutineEvalResult {
  triggered: boolean;
  reason: string;
  predicateOk: boolean;
  nextState: RoutineEvalState;
}

export interface RoutineEvalOptions {
  /** Injectable clock (epoch ms or Date); defaults to `Date.now()`. */
  now?: number | Date;
  /** Injectable fetch for predicate checks; defaults to global `fetch`. */
  fetchFn?: typeof fetch;
  /** Injectable DNS resolver returning A/AAAA records; defaults to `dns.promises.lookup`. */
  lookupFn?: (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
  /** Permit loopback/private targets (e.g. local dev stacks). Default false. */
  allowLocalTargets?: boolean;
}

export class RoutineUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoutineUrlError";
  }
}

export class RoutineValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid routine definition: ${issues.join("; ")}`);
    this.name = "RoutineValidationError";
    this.issues = issues;
  }
}

const PREDICATE_KINDS = ["http_status", "http_contains", "interval_only"] as const;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECT_HOPS = 5;
const MAX_BODY_BYTES = 256 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dayKeyOf(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

function requireNonNegativeInt(value: unknown, field: string, issues: string[], minimum: number): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum) {
    issues.push(`${field}: expected an integer >= ${minimum}`);
  }
}

function ipv4ToOctets(host: string): [number, number, number, number] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return undefined;
    octets.push(value);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isPrivateIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local (cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 + 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 240) return true; // 240.0.0.0/4 reserved + 255.255.255.255
  return false;
}

/** Expands an IPv6 literal (brackets/zone already stripped) into 8 groups. */
function ipv6ToGroups(host: string): number[] | undefined {
  const [head, tail = ""] = host.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  if (headParts.length + tailParts.length > 8) return undefined;
  const groups: number[] = [];
  for (const part of headParts) {
    const value = Number.parseInt(part, 16);
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return undefined;
    groups.push(value);
  }
  const fill = 8 - headParts.length - tailParts.length;
  if (!host.includes("::")) {
    if (fill !== 0) return undefined;
  } else if (fill < 1) {
    return undefined; // "::" must stand for at least one zero group
  }
  for (let i = 0; i < fill; i += 1) groups.push(0);
  for (const part of tailParts) {
    const value = Number.parseInt(part, 16);
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return undefined;
    groups.push(value);
  }
  return groups.length === 8 ? groups : undefined;
}

function isLocalIpv6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (groups.every((g) => g === 0)) return true; // :: unspecified
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
    return true; // ::1 loopback
  }
  if ((g0 & 0xfc00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    // IPv4-mapped ::ffff:a.b.c.d — inspect the embedded address.
    const hi = g6;
    const lo = g7;
    return isPrivateIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
  }
  return false;
}

function isLocalHostname(hostname: string): boolean {
  // URL.hostname keeps brackets around IPv6 literals; strip them (and any
  // percent-encoded zone id, and a fully-qualified trailing dot) first.
  let bare = hostname;
  if (bare.startsWith("[") && bare.endsWith("]")) {
    bare = bare.slice(1, -1);
  }
  bare = bare.replace(/%.*$/, "").replace(/\.$/, "");
  if (isIPv4(bare)) {
    const octets = ipv4ToOctets(bare);
    return octets !== undefined && isPrivateIpv4(octets);
  }
  if (isIPv6(bare)) {
    const mappedV4 = bare.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mappedV4) {
      const octets = ipv4ToOctets(mappedV4[1]!);
      return octets !== undefined && isPrivateIpv4(octets);
    }
    const groups = ipv6ToGroups(bare);
    return groups !== undefined && isLocalIpv6(groups);
  }
  const lower = bare.toLowerCase();
  return lower === "localhost" || lower.endsWith(".localhost");
}

/**
 * Strict URL safety gate for routine predicates: only plain `http(s)` is
 * ever allowed (`file:`, `data:`, custom schemes are rejected), and
 * loopback/private/link-local IP targets (classic SSRF) are rejected unless
 * `allowLocalTargets` is explicitly set.
 */
export function assertSafeRoutineUrl(rawUrl: string, options?: { allowLocalTargets?: boolean }): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RoutineUrlError(`routine URL is not parseable: ${JSON.stringify(rawUrl)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RoutineUrlError(
      `routine URL must use http:// or https://, got protocol ${JSON.stringify(parsed.protocol)}`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new RoutineUrlError("routine URL must not embed credentials");
  }
  if (options?.allowLocalTargets !== true && isLocalHostname(parsed.hostname)) {
    throw new RoutineUrlError(
      `routine URL targets a loopback/private host (${parsed.hostname}); ` +
        `pass allowLocalTargets: true to permit local dev targets`,
    );
  }
  return parsed;
}

/**
 * Full SSRF check including DNS A/AAAA resolution so hostnames like
 * `localtest.me` that resolve to loopback/private/link-local IPs are blocked.
 */
export async function assertSafeRoutineUrlResolved(
  rawUrl: string,
  options?: {
    allowLocalTargets?: boolean;
    lookupFn?: (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
  },
): Promise<URL> {
  const parsed = assertSafeRoutineUrl(rawUrl, { allowLocalTargets: options?.allowLocalTargets });
  if (options?.allowLocalTargets === true) return parsed;

  let bare = parsed.hostname;
  if (bare.startsWith("[") && bare.endsWith("]")) bare = bare.slice(1, -1);
  bare = bare.replace(/%.*$/, "").replace(/\.$/, "");
  if (isIPv4(bare) || isIPv6(bare)) return parsed;

  const lookup =
    options?.lookupFn ??
    ((host: string) => dnsLookup(host, { all: true, verbatim: true }));
  let records: Array<{ address: string; family?: number }>;
  try {
    records = await lookup(bare);
  } catch {
    throw new RoutineUrlError(`routine URL host could not be resolved (${bare})`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new RoutineUrlError(`routine URL host resolved to no addresses (${bare})`);
  }
  for (const rec of records) {
    if (isLocalHostname(rec.address)) {
      throw new RoutineUrlError(
        `routine URL host (${bare}) resolves to a loopback/private address (${rec.address})`,
      );
    }
  }
  return parsed;
}

async function readBodyCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return (await response.text()).slice(0, maxBytes);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

/** Validates a routine definition and returns it typed; throws on bad shape. */
export function validateRoutineDefinition(input: unknown): RoutineDefinition {
  const issues: string[] = [];
  if (!isRecord(input)) {
    throw new RoutineValidationError(["expected a routine object"]);
  }
  for (const field of ["id", "name", "botId", "prompt"] as const) {
    if (typeof input[field] !== "string" || (input[field] as string).trim().length === 0) {
      issues.push(`${field}: expected a non-empty string`);
    }
  }
  requireNonNegativeInt(input.intervalSec, "intervalSec", issues, 1);
  requireNonNegativeInt(input.maxRunsPerDay, "maxRunsPerDay", issues, 1);
  requireNonNegativeInt(input.cooldownSec, "cooldownSec", issues, 0);
  if (typeof input.enabled !== "boolean") {
    issues.push("enabled: expected a boolean");
  }
  const predicate = input.predicate;
  if (!isRecord(predicate) || typeof predicate.kind !== "string") {
    issues.push("predicate: expected an object with a kind");
  } else if (!PREDICATE_KINDS.includes(predicate.kind as (typeof PREDICATE_KINDS)[number])) {
    issues.push(`predicate.kind: expected one of ${PREDICATE_KINDS.join(", ")}`);
  } else if (predicate.kind === "http_status") {
    if (typeof predicate.url !== "string" || predicate.url.trim().length === 0) {
      issues.push("predicate.url: expected a non-empty string");
    }
    if (
      typeof predicate.expectStatus !== "number" ||
      !Number.isInteger(predicate.expectStatus) ||
      predicate.expectStatus < 100 ||
      predicate.expectStatus > 599
    ) {
      issues.push("predicate.expectStatus: expected an integer between 100 and 599");
    }
  } else if (predicate.kind === "http_contains") {
    if (typeof predicate.url !== "string" || predicate.url.trim().length === 0) {
      issues.push("predicate.url: expected a non-empty string");
    }
    if (typeof predicate.needle !== "string" || predicate.needle.length === 0) {
      issues.push("predicate.needle: expected a non-empty string");
    }
  }
  if (issues.length > 0) {
    throw new RoutineValidationError(issues);
  }
  return input as unknown as RoutineDefinition;
}

function freshState(): RoutineEvalState {
  return { runsToday: 0, dayKey: "" };
}

async function evaluatePredicate(
  routine: RoutineDefinition,
  opts: RoutineEvalOptions,
): Promise<boolean> {
  const predicate = routine.predicate;
  if (predicate.kind === "interval_only") return true;
  const shouldResolveDns = Boolean(opts.lookupFn) || !opts.fetchFn;
  const validateHop = async (raw: string): Promise<URL> =>
    shouldResolveDns
      ? assertSafeRoutineUrlResolved(raw, {
          allowLocalTargets: opts.allowLocalTargets,
          lookupFn: opts.lookupFn,
        })
      : assertSafeRoutineUrl(raw, { allowLocalTargets: opts.allowLocalTargets });

  let currentUrl = await validateHop(predicate.url);
  const fetchFn = opts.fetchFn ?? fetch;
  let response: Response | undefined;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    let nextRes: Response;
    try {
      nextRes = await fetchFn(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
        headers: { "user-agent": "t3bot-routine/1" },
      });
    } catch (error) {
      // Network failure is an observation ("predicate not ok"), not an engine error.
      void error;
      return false;
    }
    if (nextRes.status >= 300 && nextRes.status < 400) {
      const location = nextRes.headers.get("location");
      if (!location) return false;
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new RoutineUrlError(`routine URL exceeded redirect limit (${MAX_REDIRECT_HOPS})`);
      }
      const nextTarget = new URL(location, currentUrl).toString();
      currentUrl = await validateHop(nextTarget);
      continue;
    }
    if (nextRes.url) {
      await validateHop(nextRes.url);
    }
    response = nextRes;
    break;
  }
  if (!response) return false;
  if (predicate.kind === "http_status") {
    return response.status === predicate.expectStatus;
  }
  try {
    return (await readBodyCapped(response, MAX_BODY_BYTES)).includes(predicate.needle);
  } catch {
    return false;
  }
}

function triggeredReason(routine: RoutineDefinition, predicateOk: boolean): string {
  if (routine.predicate.kind === "http_contains") {
    return predicateOk ? "needle_found" : "needle_lost";
  }
  return predicateOk ? "predicate_recovered" : "predicate_failed";
}

/**
 * Deterministically evaluates one routine against its previous state.
 *
 * Trigger rules:
 * - `http_*` predicates wake the LLM only on a *transition* of the predicate
 *   result. The very first evaluation just establishes the baseline
 *   (`lastPredicateOk: undefined` is NOT a transition), so a fresh routine
 *   on a steady endpoint never wakes anyone; only later changes do.
 *   Steady states never re-trigger.
 * - `interval_only` routines trigger when `intervalSec` has elapsed since the
 *   last trigger (a fresh routine triggers immediately).
 *
 * Both paths are gated by `cooldownSec` and the `maxRunsPerDay` UTC-day
 * budget; `runsToday` resets on day rollover. Unsafe predicate URLs throw
 * `RoutineUrlError` instead of being treated as "not ok" — a config error
 * must never silently masquerade as an observed transition.
 *
 * Reasons: `routine_disabled`, `daily_budget_exhausted`, `interval_elapsed`,
 * `interval_not_elapsed`, `cooldown_active`, `predicate_steady_ok`,
 * `predicate_steady_not_ok`, and on triggers `predicate_failed` /
 * `predicate_recovered` (`http_status`) or `needle_found` / `needle_lost`
 * (`http_contains`).
 */
export async function evaluateRoutine(
  routineInput: RoutineDefinition,
  prevStateInput?: RoutineEvalState,
  opts: RoutineEvalOptions = {},
): Promise<RoutineEvalResult> {
  const routine = validateRoutineDefinition(routineInput);
  const prevState: RoutineEvalState = prevStateInput ?? freshState();
  const nowMs = opts.now instanceof Date ? opts.now.getTime() : (opts.now ?? Date.now());
  const nowIso = new Date(nowMs).toISOString();
  const dayKey = dayKeyOf(nowMs);

  if (!routine.enabled) {
    return {
      triggered: false,
      reason: "routine_disabled",
      predicateOk: prevState.lastPredicateOk ?? false,
      nextState: prevState,
    };
  }

  const nextState: RoutineEvalState = { ...prevState, dayKey };
  if (prevState.dayKey !== dayKey) {
    nextState.runsToday = 0;
  }

  if (nextState.runsToday >= routine.maxRunsPerDay) {
    return {
      triggered: false,
      reason: "daily_budget_exhausted",
      predicateOk: nextState.lastPredicateOk ?? false,
      nextState,
    };
  }

  const lastTriggeredMs =
    nextState.lastTriggeredAt !== undefined ? Date.parse(nextState.lastTriggeredAt) : undefined;
  const cooldownElapsed =
    lastTriggeredMs === undefined || Number.isNaN(lastTriggeredMs)
      ? true
      : nowMs - lastTriggeredMs >= routine.cooldownSec * 1000;
  const intervalElapsed =
    lastTriggeredMs === undefined || Number.isNaN(lastTriggeredMs)
      ? true
      : nowMs - lastTriggeredMs >= routine.intervalSec * 1000;

  if (routine.predicate.kind === "interval_only") {
    nextState.lastCheckAt = nowIso;
    nextState.lastPredicateOk = true;
    if (!intervalElapsed) {
      return { triggered: false, reason: "interval_not_elapsed", predicateOk: true, nextState };
    }
    if (!cooldownElapsed) {
      return { triggered: false, reason: "cooldown_active", predicateOk: true, nextState };
    }
    nextState.runsToday += 1;
    nextState.lastTriggeredAt = nowIso;
    return { triggered: true, reason: "interval_elapsed", predicateOk: true, nextState };
  }

  const predicateOk = await evaluatePredicate(routine, opts);
  nextState.lastCheckAt = nowIso;
  nextState.lastPredicateOk = predicateOk;

  const isTransition = prevState.lastPredicateOk !== undefined && prevState.lastPredicateOk !== predicateOk;
  if (!isTransition) {
    return {
      triggered: false,
      reason: predicateOk ? "predicate_steady_ok" : "predicate_steady_not_ok",
      predicateOk,
      nextState,
    };
  }
  if (!cooldownElapsed) {
    // The flap is recorded (lastPredicateOk moves) but does not wake the LLM.
    return { triggered: false, reason: "cooldown_active", predicateOk, nextState };
  }
  nextState.runsToday += 1;
  nextState.lastTriggeredAt = nowIso;
  return {
    triggered: true,
    reason: triggeredReason(routine, predicateOk),
    predicateOk,
    nextState,
  };
}

const ROUTINE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_routines_bot ON routines (bot_id);
CREATE TABLE IF NOT EXISTS routine_state (
  routine_id TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

interface RoutineRow {
  id: string;
  bot_id: string;
  definition_json: string;
}

interface RoutineStateRow {
  routine_id: string;
  state_json: string;
}

/**
 * Standalone SQLite persistence for routines and their evaluation state.
 * Deliberately separate from `T3BotStore` (own tables, own file or own
 * `:memory:` instance) so routine bookkeeping never collides with the core
 * store schema or its migrations.
 */
export class RoutineStore {
  private readonly db: DatabaseSync;
  private readonly upsertStmt: StatementSync;
  private readonly listStmt: StatementSync;
  private readonly getStmt: StatementSync;
  private readonly removeStmt: StatementSync;
  private readonly removeStateStmt: StatementSync;
  private readonly getStateStmt: StatementSync;
  private readonly saveStateStmt: StatementSync;
  private closed = false;

  constructor(dbPath: string = ":memory:") {
    if (dbPath === ":memory:") {
      this.db = new DatabaseSync(":memory:");
    } else {
      const resolved = path.resolve(dbPath);
      mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
      this.db = new DatabaseSync(resolved);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(ROUTINE_SCHEMA_SQL);

    this.upsertStmt = this.db.prepare(
      "INSERT INTO routines (id, bot_id, definition_json, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (id) DO UPDATE SET bot_id = excluded.bot_id, " +
        "definition_json = excluded.definition_json, updated_at = excluded.updated_at",
    );
    this.listStmt = this.db.prepare(
      "SELECT id, bot_id, definition_json FROM routines ORDER BY id ASC",
    );
    this.getStmt = this.db.prepare("SELECT definition_json FROM routines WHERE id = ?");
    this.removeStmt = this.db.prepare("DELETE FROM routines WHERE id = ?");
    this.removeStateStmt = this.db.prepare("DELETE FROM routine_state WHERE routine_id = ?");
    this.getStateStmt = this.db.prepare("SELECT state_json FROM routine_state WHERE routine_id = ?");
    this.saveStateStmt = this.db.prepare(
      "INSERT INTO routine_state (routine_id, state_json, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT (routine_id) DO UPDATE SET state_json = excluded.state_json, " +
        "updated_at = excluded.updated_at",
    );
  }

  upsert(routine: RoutineDefinition): RoutineDefinition {
    const validated = validateRoutineDefinition(routine);
    if (validated.predicate.kind !== "interval_only") {
      assertSafeRoutineUrl(validated.predicate.url);
    }
    this.upsertStmt.run(validated.id, validated.botId, JSON.stringify(validated), new Date().toISOString());
    return validated;
  }

  list(): RoutineDefinition[] {
    const rows = this.listStmt.all() as unknown as RoutineRow[];
    return rows.map((row) => JSON.parse(row.definition_json) as RoutineDefinition);
  }

  get(id: string): RoutineDefinition | undefined {
    const row = this.getStmt.get(id) as unknown as { definition_json: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.definition_json) as RoutineDefinition);
  }

  remove(id: string): boolean {
    this.removeStateStmt.run(id);
    const result = this.removeStmt.run(id);
    return typeof result.changes === "number" ? result.changes > 0 : false;
  }

  getState(routineId: string): RoutineEvalState {
    const row = this.getStateStmt.get(routineId) as unknown as RoutineStateRow | undefined;
    if (row === undefined) return freshState();
    const parsed = JSON.parse(row.state_json) as RoutineEvalState;
    return isRecord(parsed) && typeof parsed.runsToday === "number" && typeof parsed.dayKey === "string"
      ? parsed
      : freshState();
  }

  saveState(routineId: string, state: RoutineEvalState): void {
    this.saveStateStmt.run(routineId, JSON.stringify(state), new Date().toISOString());
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
