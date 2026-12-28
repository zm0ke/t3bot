import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ActionInitiator,
  ApprovalDecision,
  BotMemoryEntry,
  BotProfile,
  Card,
  DraftCard,
  Mission,
  ModelPreference,
  PendingApproval,
  PendingQuestion,
  T3ShellEvent,
  WorkflowHookSummary,
  WorkflowRun,
} from "../../contracts/src/index.ts";
import { createT3Adapter, T3AdapterError } from "../../t3-adapter/src/index.ts";
import {
  CSRF_COOKIE_NAME,
  isAllowedHost,
  isAllowedOrigin,
  SESSION_COOKIE_NAME,
  SessionAuth,
} from "./auth.ts";
import {
  buildHandoffPrompt,
  computeRuntimeConfigHash,
  DEFAULT_ROLLOVER_CHAR_LIMIT,
  DEFAULT_ROLLOVER_MESSAGE_LIMIT,
  isRateLimitError,
  isThreadNotFoundError,
  rateLimitSwitchNote,
  shouldAutoRollover,
  type RolloverReason,
} from "./continuity.ts";
import {
  computeBotActionHash,
  T3BotStore,
  type PendingBotAction,
  type TimelineAttachment,
  type TimelineEntry,
} from "./db.ts";
import {
  BotProfileValidationError,
  checkActionPolicy,
  parseBotYaml,
  PolicyError,
  validateBotProfile,
} from "./policy.ts";
import { LocalMarkdownNotesStore, NotesError } from "./notes.ts";
import {
  assertSafeRoutineUrlResolved,
  evaluateRoutine,
  type RoutineDefinition,
  type RoutineEvalState,
  RoutineStore,
  RoutineUrlError,
  RoutineValidationError,
  validateRoutineDefinition,
} from "./routines.ts";
import { seedSampleDataIfEmpty } from "./seed.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const PUBLIC_DIR = path.join(REPO_ROOT, "packages/web/public");
const BOTS_DIR = process.env.T3BOT_BOTS_DIR ?? path.join(REPO_ROOT, "examples/bots");
const DATA_DIR = process.env.T3BOT_DATA_DIR ?? path.join(REPO_ROOT, ".data");
const DB_PATH = process.env.T3BOT_DB_PATH ?? path.join(DATA_DIR, "t3bot.sqlite");
const NOTES_DIR = process.env.T3BOT_NOTES_DIR ?? path.join(DATA_DIR, "notes");
const ROUTINES_DB_PATH = process.env.T3BOT_ROUTINES_DB_PATH ?? path.join(DATA_DIR, "routines.sqlite");
const AUTH_STATE_PATH = process.env.T3BOT_AUTH_STATE_PATH ?? path.join(DATA_DIR, "auth.json");
const DEFAULT_T3_PROJECT = process.env.T3BOT_DEFAULT_PROJECT;
const NO_SEED = process.env.T3BOT_NO_SEED === "1" || process.env.T3BOT_NO_SEED === "true";
const T3_UI_URL = process.env.T3BOT_T3_UI_URL ?? "http://127.0.0.1:3773";
const HOST = process.env.T3BOT_HOST ?? "127.0.0.1";
const PORT = Number(process.env.T3BOT_PORT ?? "3890");
const EXTRA_ALLOWED_HOSTS = (process.env.T3BOT_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const RUNTIME_REVISION = process.env.T3BOT_RUNTIME_REVISION ?? "v0.2.0";
const ROLLOVER_MESSAGE_LIMIT = Number(process.env.T3BOT_ROLLOVER_MESSAGE_LIMIT ?? DEFAULT_ROLLOVER_MESSAGE_LIMIT);
const ROLLOVER_CHAR_LIMIT = Number(process.env.T3BOT_ROLLOVER_CHAR_LIMIT ?? DEFAULT_ROLLOVER_CHAR_LIMIT);
const PENDING_SETTLE_KEY = "pending-settle";
const MAX_SETTLE_ATTEMPTS = 5;
const SETTLE_RETRY_BASE_MS = 15_000;
const MAX_BODY_BYTES = 128 * 1024;
const MAX_DRAFT_PREVIEW = 2_000;
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_UPLOAD_BODY_BYTES = 14 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_MSG = 8;
const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,10}$/i;
const SAFE_INLINE_IMAGES = new Map<string, string>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);
const ALLOWED_UPLOAD_EXTS = new Set([
  ...SAFE_INLINE_IMAGES.keys(),
  ".pdf",
  ".txt",
  ".md",
  ".csv",
  ".json",
  ".xml",
  ".yaml",
  ".yml",
  ".log",
  ".html",
  ".css",
  ".js",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".sh",
  ".sql",
  ".zip",
]);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const IS_LOOPBACK_BIND = LOOPBACK_HOSTS.has(HOST);
const REQUIRE_PAIRING =
  !IS_LOOPBACK_BIND || process.env.T3BOT_REQUIRE_PAIRING === "1" || process.env.T3BOT_REQUIRE_PAIRING === "true";

function isLoopbackRemote(req: IncomingMessage): boolean {
  const addr = req.socket.remoteAddress ?? "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function trustedForwardedProto(req: IncomingMessage): string | undefined {
  if (!isLoopbackRemote(req)) return undefined;
  const raw = req.headers["x-forwarded-proto"];
  const val = Array.isArray(raw) ? raw[0] : raw;
  return typeof val === "string" && val.split(",")[0].trim().toLowerCase() === "https" ? "https" : undefined;
}

function withSecureFlag(cookie: string, req: IncomingMessage): string {
  return trustedForwardedProto(req) === "https" && !/;\s*Secure\b/i.test(cookie)
    ? `${cookie}; Secure`
    : cookie;
}

function matchesImageMagicBytes(ext: string, buf: Buffer): boolean {
  if (ext === ".png") {
    return buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (ext === ".jpg" || ext === ".jpeg") {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (ext === ".gif") {
    const head = buf.subarray(0, 6).toString("ascii");
    return head === "GIF87a" || head === "GIF89a";
  }
  if (ext === ".webp") {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  return false;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
};

interface UsageAccountSummary {
  driver: string;
  displayName: string;
  plan?: string;
  windows: Array<{
    label: string;
    usedPercent: number;
    remainingPercent: number;
    resetsAt?: string;
  }>;
}

const adapter = createT3Adapter();
const store = new T3BotStore(DB_PATH);
const notesStore = new LocalMarkdownNotesStore(NOTES_DIR);
const routineStore = new RoutineStore(ROUTINES_DB_PATH);
const auth = new SessionAuth({ statePath: AUTH_STATE_PATH });
const sseClients = new Set<ServerResponse>();
const hasWsToken = Boolean(process.env.T3BOT_T3_TOKEN || process.env.T3BOT_T3_TOKEN_PATH);
const hasMcpToken = Boolean(process.env.T3BOT_T3_MCP_TOKEN || process.env.T3BOT_T3_MCP_TOKEN_PATH);

let cachedLiveEventStatus: "connected" | "reconnecting" | "unconfigured" = hasWsToken
  ? "reconnecting"
  : "unconfigured";

function approvalPayloadHash(a: PendingApproval): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        requestId: a.requestId,
        threadId: a.threadId,
        kind: a.kind,
        summary: a.summary,
        createdAt: a.createdAt,
      }),
    )
    .digest("hex");
}

interface PendingDraftPayload {
  cardId: string;
  channel: DraftCard["channel"];
  recipient?: string;
  subject?: string;
  body: string;
}

interface PendingDraftRecord extends PendingDraftPayload {
  contentHash: string;
  createdAt: string;
  /** Set the moment the approval is decided; any replay sees this and gets a 409. */
  consumedAt?: string;
}

/** Deterministic SHA-256 binding a draft approval to one exact text (same style as approvalPayloadHash). */
function draftContentHash(payload: PendingDraftPayload): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function getTakeover(missionId: string): { active: boolean; updatedAt: string } | undefined {
  const stored = store.getIdempotent(`takeover:${missionId}`);
  if (!stored || typeof stored !== "object") return undefined;
  const val = stored as { active?: unknown; updatedAt?: unknown };
  if (typeof val.active !== "boolean" || typeof val.updatedAt !== "string") return undefined;
  return { active: val.active, updatedAt: val.updatedAt };
}

function setTakeover(missionId: string, active: boolean, updatedAt: string): void {
  store.setIdempotent(`takeover:${missionId}`, { active, updatedAt });
}

/**
 * True while human takeover blocks this bot's browser actions. The interactive
 * session is per-bot, so the lock is per-bot too: an active takeover on any of
 * the bot's missions freezes every driver call.
 */
function browseBlockedByTakeover(botId: string): boolean {
  return store.listMissions({ botId }).some((m) => getTakeover(m.id)?.active === true);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string | string[]> = {},
): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function broadcastEvent(event: string, data: unknown): void {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(frame);
    } catch {
      sseClients.delete(client);
    }
  }
}

function sanitizeUploadName(raw: string): string {
  const base = path.basename(raw.replace(/\\/g, "/")).replace(/[^\w.\- ()äöüÄÖÜß]/g, "_").trim();
  const clean = base || "file";
  return clean.length > 80 ? clean.slice(0, 80) : clean;
}

function formatBytesShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function resolveMessageAttachments(
  rawAttachments: unknown,
): { attachments: TimelineAttachment[]; promptSuffix: string } {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) {
    return { attachments: [], promptSuffix: "" };
  }
  if (rawAttachments.length > MAX_ATTACHMENTS_PER_MSG) {
    throw new T3AdapterError("INVALID_JSON", `At most ${MAX_ATTACHMENTS_PER_MSG} attachments per message.`);
  }
  const attachments: TimelineAttachment[] = [];
  const lines: string[] = [];
  for (const item of rawAttachments) {
    const id = item && typeof item === "object" ? (item as { id?: unknown }).id : undefined;
    if (typeof id !== "string" || !UPLOAD_ID_RE.test(id)) {
      throw new T3AdapterError("INVALID_JSON", "Invalid attachment id.");
    }
    const stored = store.getIdempotent<TimelineAttachment>(`upload:${id}`);
    if (!stored) {
      throw new T3AdapterError("INVALID_JSON", `Unknown attachment: ${id}`);
    }
    const filePath = path.resolve(UPLOADS_DIR, id);
    if (!filePath.startsWith(`${UPLOADS_DIR}${path.sep}`)) {
      throw new T3AdapterError("INVALID_JSON", "Invalid attachment path.");
    }
    attachments.push(stored);
    const isImage = stored.mimeType.startsWith("image/");
    lines.push(
      isImage
        ? `[Attached image "${stored.name}" is saved at: ${filePath}]`
        : `[Attached file "${stored.name}" (${stored.mimeType}, ${formatBytesShort(stored.sizeBytes)}) is saved at: ${filePath}]`,
    );
  }
  return { attachments, promptSuffix: lines.length > 0 ? `\n\n${lines.join("\n")}` : "" };
}

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new T3AdapterError("BODY_TOO_LARGE", `Request body exceeds ${formatBytesShort(maxBytes)} limit.`);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new T3AdapterError("INVALID_JSON", "Expected JSON object body.");
  }
  return parsed as Record<string, unknown>;
}

async function loadBotsIntoStore(dir: string): Promise<BotProfile[]> {
  const existing = store.listBots();
  if (existing.length > 0) {
    return existing;
  }
  const entries = await readdir(dir);
  const loaded: BotProfile[] = [];
  for (const file of entries.sort()) {
    if (!/\.(json|ya?ml)$/i.test(file)) continue;
    const raw = await readFile(path.join(dir, file), "utf8");
    const data = file.endsWith(".json") ? JSON.parse(raw) : parseBotYaml(raw);
    const bot = validateBotProfile({
      ...data,
      t3Project: data.t3Project ?? DEFAULT_T3_PROJECT,
    });
    store.upsertBot(bot);
    loaded.push(bot);
  }
  return loaded;
}

/** Startup is recovery: reconcile stale working missions cleanly from SQLite. */
function recoverOnStartup(): void {
  const now = new Date().toISOString();
  for (const mission of store.listMissions()) {
    if (mission.status === "working" && !mission.t3ThreadId) {
      store.upsertMission({ ...mission, status: "waiting_input", updatedAt: now });
      store.appendMessage(mission.id, mission.botId, {
        sender: "system",
        text: "Recovered after kernel restart — mission paused until you continue it.",
        createdAt: now,
      });
    }
  }
}

function mapT3Status(rawStatus: string, pendingCount = 0): Mission["status"] {
  if (pendingCount > 0) return "waiting_approval";
  switch (rawStatus) {
    case "running":
    case "preparing":
    case "queued":
    case "starting":
      return "working";
    case "waiting":
      return "waiting_input";
    case "failed":
      return "error";
    default:
      return "idle";
  }
}

const syncingMissions = new Set<string>();

function computeMemoryHash(entries: BotMemoryEntry[]): string {
  return createHash("sha256")
    .update(entries.map((m) => m.text).join("\n"))
    .digest("hex")
    .slice(0, 16);
}

function stripStandingMemoryPrefix(text: string): string {
  if (!text.startsWith("[Updated standing memory for ")) return text;
  const endMarker = "\n[/Updated standing memory]";
  const endIdx = text.indexOf(endMarker);
  if (endIdx >= 0) {
    return text.slice(endIdx + endMarker.length).replace(/^\n+/, "");
  }
  const sep = text.indexOf("\n\n");
  return sep >= 0 ? text.slice(sep + 2) : "";
}

async function syncMissionFromT3(mission: Mission): Promise<void> {
  if (!mission.t3ThreadId || !adapter.getThread || syncingMissions.has(mission.id)) return;
  syncingMissions.add(mission.id);
  try {
    const snap = await adapter.getThread(mission.t3ThreadId, 40);
    let changed = false;
    const seenByRun = new Map<string, number>();
    for (let i = 0; i < snap.messages.length; i += 1) {
      const m = snap.messages[i];
      if (m.role === "user") {
        // Sync user turns typed directly in T3 Code UI (skip initial persona-wrapped prompts & memory-sync prefixes).
        if (m.text.startsWith("You are acting as ")) continue;
        const withoutMemory = stripStandingMemoryPrefix(m.text);
        if (!withoutMemory.trim()) continue;
        const userKey = `user-sync:${createHash("sha256").update(`${mission.t3ThreadId}:${m.runId ?? i}:${m.text}`).digest("hex").slice(0, 16)}`;
        if (store.getIdempotent(userKey)) continue;
        const baseText = withoutMemory.split("\n\n[Attached ")[0].trim();
        const alreadyLocal = store.getTimeline(mission.id).some(
          (e) =>
            e.kind === "message" &&
            e.payload.sender === "user" &&
            (e.payload.text === withoutMemory || e.payload.text === baseText),
        );
        store.setIdempotent(userKey, { syncedAt: new Date().toISOString() });
        if (alreadyLocal) continue;
        const entry = store.appendMessage(mission.id, mission.botId, {
          sender: "user",
          text: withoutMemory,
          createdAt: snap.updatedAt ?? new Date().toISOString(),
        });
        broadcastEvent("timeline.appended", { missionId: mission.id, entry });
        changed = true;
        continue;
      }
      const runKey = m.runId ?? `idx-${i}`;
      const withinRunIdx = seenByRun.get(runKey) ?? 0;
      seenByRun.set(runKey, withinRunIdx + 1);
      const slotDigest = createHash("sha256")
        .update(`${mission.t3ThreadId}:${runKey}:${withinRunIdx}`)
        .digest("hex")
        .slice(0, 16);
      const textDigest = createHash("sha256").update(m.text).digest("hex").slice(0, 16);
      const syncKey = `msg-slot:${slotDigest}`;
      const prev = store.getIdempotent<{ messageId?: string; textDigest?: string; syncedAt?: string }>(syncKey);
      if (prev && prev.textDigest === textDigest) continue;

      const messageId = prev?.messageId ?? `msg-t3-${slotDigest.slice(0, 12)}`;
      const ts = snap.updatedAt ?? new Date().toISOString();
      const updatedExisting = prev?.messageId
        ? store.updateMessageText(mission.id, prev.messageId, m.text, ts)
        : undefined;
      const entry =
        updatedExisting ??
        store.appendMessage(mission.id, mission.botId, {
          id: messageId,
          sender: "bot",
          text: m.text,
          createdAt: ts,
        });
      store.setIdempotent(syncKey, { messageId: entry.id, textDigest, syncedAt: new Date().toISOString() });
      broadcastEvent("timeline.appended", { missionId: mission.id, entry });
      changed = true;
    }

    const nextStatus = mapT3Status(snap.status, snap.pendingRequestCount ?? 0);
    if (nextStatus !== mission.status) {
      const updated: Mission = {
        ...mission,
        status: nextStatus,
        updatedAt: snap.updatedAt ?? new Date().toISOString(),
      };
      store.upsertMission(updated);
      broadcastEvent("mission.updated", { mission: updated });
      changed = true;
    }
    if (changed) liveSnapshotAt = 0;
  } catch {
    // Keep last persisted timeline state if a transient CLI poll fails.
  } finally {
    syncingMissions.delete(mission.id);
  }
}

function summarizeUsage(raw: unknown): UsageAccountSummary[] {
  if (!raw || typeof raw !== "object" || !("accounts" in raw)) return [];
  const accounts = (raw as { accounts?: unknown[] }).accounts;
  if (!Array.isArray(accounts)) return [];
  return accounts.map((entry) => {
    const acc = (entry ?? {}) as {
      driver?: string;
      displayName?: string;
      plan?: string;
      limits?: { windows?: Array<Record<string, unknown>> };
    };
    const windows = Array.isArray(acc.limits?.windows)
      ? acc.limits.windows.map((w) => ({
          label: String(w.label ?? w.id ?? "Quota"),
          usedPercent: Math.round(Number(w.usedPercent ?? 0)),
          remainingPercent: Math.round(Number(w.remainingPercent ?? 0)),
          resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : undefined,
        }))
      : [];
    return {
      driver: String(acc.driver ?? "unknown"),
      displayName: String(acc.displayName ?? acc.driver ?? "Account"),
      plan: typeof acc.plan === "string" ? acc.plan : undefined,
      windows,
    };
  });
}

const LIVE_CACHE_TTL_MS = 15_000;
let liveSnapshotCache: Awaited<ReturnType<typeof computeLiveSnapshot>> | null = null;
let liveSnapshotAt = 0;
let liveSnapshotInFlight: Promise<Awaited<ReturnType<typeof computeLiveSnapshot>>> | null = null;

async function computeLiveSnapshot() {
  const [health, runsRes, workflowsRes, usageRes, approvalsRes, questionsRes, hooksRes] =
    await Promise.allSettled([
      adapter.health(),
      adapter.listWorkflowRuns(),
      adapter.listWorkflows(),
      adapter.getUsage(),
      hasWsToken ? adapter.listPendingApprovals() : Promise.resolve(null),
      hasWsToken ? adapter.listPendingQuestions() : Promise.resolve(null),
      // Older t3 versions do not know `workflow hooks`; the UI then just shows none.
      adapter.listWorkflowHooks ? adapter.listWorkflowHooks() : Promise.resolve([]),
    ]);

  const t3Health =
    health.status === "fulfilled"
      ? health.value
      : { ok: false, detail: health.reason instanceof Error ? health.reason.message : "offline" };

  const workflowRuns: WorkflowRun[] = runsRes.status === "fulfilled" ? runsRes.value : [];
  const workflows = workflowsRes.status === "fulfilled" ? workflowsRes.value : [];
  const usage =
    usageRes.status === "fulfilled"
      ? { accounts: summarizeUsage(usageRes.value.raw), fetchedAt: usageRes.value.fetchedAt }
      : { accounts: [], fetchedAt: null };

  let approvals: PendingApproval[] = [];
  let approvalsStatus: "live" | "unconfigured" | "error" = "unconfigured";
  if (approvalsRes.status === "fulfilled") {
    if (approvalsRes.value === null) approvalsStatus = "unconfigured";
    else {
      approvals = approvalsRes.value;
      approvalsStatus = "live";
    }
  } else {
    approvalsStatus = "error";
  }

  const questions: PendingQuestion[] =
    questionsRes.status === "fulfilled" && questionsRes.value !== null ? questionsRes.value : [];

  const workflowHooks: WorkflowHookSummary[] =
    hooksRes.status === "fulfilled" && Array.isArray(hooksRes.value) ? hooksRes.value : [];

  const result = { t3Health, workflowRuns, workflows, usage, approvals, questions, approvalsStatus, workflowHooks };
  liveSnapshotCache = result;
  liveSnapshotAt = Date.now();
  return result;
}

async function fetchLiveSnapshot() {
  if (liveSnapshotCache) {
    if (Date.now() - liveSnapshotAt > LIVE_CACHE_TTL_MS && !liveSnapshotInFlight) {
      liveSnapshotInFlight = computeLiveSnapshot().finally(() => {
        liveSnapshotInFlight = null;
      });
    }
    return liveSnapshotCache;
  }
  if (!liveSnapshotInFlight) {
    liveSnapshotInFlight = computeLiveSnapshot().finally(() => {
      liveSnapshotInFlight = null;
    });
  }
  return liveSnapshotInFlight;
}

function buildTimelines(): Record<string, TimelineEntry[]> {
  const timelines: Record<string, TimelineEntry[]> = {};
  for (const mission of store.listMissions()) {
    timelines[mission.id] = store.getTimeline(mission.id);
  }
  return timelines;
}

function requireReadAuth(req: IncomingMessage, res: ServerResponse): boolean {
  if (!REQUIRE_PAIRING) return true;
  const cookies = parseCookies(req.headers.cookie);
  if (!auth.verifySession(cookies[SESSION_COOKIE_NAME])) {
    sendJson(res, 401, {
      error: "Pairing required. Enter your one-time pairing token.",
      code: "AUTH_REQUIRED",
    });
    return false;
  }
  return true;
}

function requireMutationAuth(req: IncomingMessage, res: ServerResponse): boolean {
  const cookies = parseCookies(req.headers.cookie);
  const sessionToken = cookies[SESSION_COOKIE_NAME];
  const csrfHeader = typeof req.headers["x-csrf-token"] === "string"
    ? req.headers["x-csrf-token"]
    : undefined;

  if (!auth.verifySession(sessionToken)) {
    sendJson(res, 401, { error: "Session required. Open the app or pair first.", code: "AUTH_REQUIRED" });
    return false;
  }
  if (!auth.verifyCsrf(sessionToken, csrfHeader)) {
    sendJson(res, 403, { error: "Missing or invalid CSRF token.", code: "CSRF_INVALID" });
    return false;
  }
  return true;
}

function ensureLocalSessionCookies(req: IncomingMessage): string[] | null {
  if (REQUIRE_PAIRING) return null;
  const cookies = parseCookies(req.headers.cookie);
  if (auth.verifySession(cookies[SESSION_COOKIE_NAME]) && cookies[CSRF_COOKIE_NAME]) {
    return null;
  }
  const tokens = auth.createSession();
  return [
    withSecureFlag(auth.sessionCookie(tokens.sessionToken), req),
    withSecureFlag(auth.csrfCookie(tokens.csrfToken), req),
  ];
}

async function serveStatic(req: IncomingMessage, urlPath: string, res: ServerResponse): Promise<void> {
  const normalized = urlPath === "/" ? "/index.html" : urlPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${normalized}`);
  if (!resolved.startsWith(`${PUBLIC_DIR}${path.sep}`) && resolved !== path.join(PUBLIC_DIR, "index.html")) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }
  try {
    const info = await stat(resolved);
    if (!info.isFile()) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    const data = await readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    const headers: Record<string, string | string[]> = {
      ...SECURITY_HEADERS,
      "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
      "Cache-Control": ext === ".html" || ext === ".js" || ext === ".css" ? "no-cache" : "public, max-age=300",
    };
    if (ext === ".html") {
      const setCookies = ensureLocalSessionCookies(req);
      if (setCookies) headers["Set-Cookie"] = setCookies;
    }
    res.writeHead(200, headers);
    res.end(data);
  } catch {
    sendJson(res, 404, { error: "Not found" });
  }
}

async function handleApi(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
  const method = req.method ?? "GET";

  if (method === "GET" && pathname === "/api/health") {
    sendJson(res, 200, { ok: true, service: "t3bot", stream: cachedLiveEventStatus });
    return;
  }

  if (method === "POST" && pathname === "/api/pair") {
    const body = await readJsonBody(req);
    const pairingToken = typeof body.token === "string" ? body.token.trim() : "";
    const tokens = auth.redeemPairingToken(pairingToken);
    if (!tokens) {
      sendJson(res, 401, { error: "Invalid or already-used pairing token.", code: "PAIRING_INVALID" });
      return;
    }
    sendJson(
      res,
      200,
      { ok: true },
      {
        "Set-Cookie": [
          withSecureFlag(auth.sessionCookie(tokens.sessionToken), req),
          withSecureFlag(auth.csrfCookie(tokens.csrfToken), req),
        ],
      },
    );
    return;
  }

  if (method === "GET" && pathname === "/api/events") {
    if (!requireReadAuth(req, res)) return;
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ stream: cachedLiveEventStatus })}\n\n`);
    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 25_000);
    req.on("close", () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
    return;
  }

  if (method === "GET" && pathname === "/api/state") {
    if (!requireReadAuth(req, res)) return;
    const cookies = parseCookies(req.headers.cookie);
    const setCookies = !auth.verifySession(cookies[SESSION_COOKIE_NAME])
      ? ensureLocalSessionCookies(req)
      : null;
    const live = await fetchLiveSnapshot();
    const bots = store.listBots();
    const missions = store.listMissions();
    const timelines = buildTimelines();
    const receipts = store.listApprovalReceipts();
    const takeovers: Record<string, { active: boolean; updatedAt: string }> = {};
    for (const m of missions) {
      const t = getTakeover(m.id);
      if (t) takeovers[m.id] = t;
    }

    const routines = routineStore.list();
    const routineStates: Record<string, RoutineEvalState> = {};
    for (const r of routines) routineStates[r.id] = routineStore.getState(r.id);
    const botMemories: Record<string, BotMemoryEntry[]> = {};
    for (const b of bots) botMemories[b.id] = store.listBotMemory(b.id);
    const skills = store.listSkills();
    const pendingBotActions: Record<string, PendingBotAction> = {};
    for (const action of store.listPendingBotActions("pending")) {
      pendingBotActions[action.requestId] = action;
    }

    sendJson(
      res,
      200,
      {
        t3UiUrl: T3_UI_URL,
        defaultProjectConfigured: Boolean(DEFAULT_T3_PROJECT),
        voiceApprovalPolicy: "tap_only",
        voiceConfigured: false,
        streamStatus: cachedLiveEventStatus,
        t3: live.t3Health,
        workflows: live.workflows,
        workflowRuns: live.workflowRuns,
        workflowHooks: live.workflowHooks,
        routines,
        routineStates,
        skills,
        usage: live.usage,
        approvals: live.approvals.map((a) => ({ ...a, contentHash: approvalPayloadHash(a) })),
        questions: live.questions,
        approvalsStatus: live.approvalsStatus,
        receipts,
        pendingBotActions,
        bots,
        botMemories,
        missions,
        timelines,
        takeovers,
        authRequired: REQUIRE_PAIRING,
      },
      setCookies ? { "Set-Cookie": setCookies } : {},
    );
    return;
  }

  if (method === "GET" && pathname === "/api/approvals") {
    if (!requireReadAuth(req, res)) return;
    if (!hasWsToken) {
      sendJson(res, 200, { status: "unconfigured", approvals: [], questions: [] });
      return;
    }
    const [approvals, questions] = await Promise.all([
      adapter.listPendingApprovals(),
      adapter.listPendingQuestions(),
    ]);
    sendJson(res, 200, {
      status: "live",
      approvals: approvals.map((a) => ({ ...a, contentHash: approvalPayloadHash(a) })),
      questions,
    });
    return;
  }

  if (method === "GET" && pathname === "/api/skills") {
    if (!requireReadAuth(req, res)) return;
    sendJson(res, 200, { ok: true, skills: store.listSkills() });
    return;
  }

  // Local Obsidian-compatible Markdown notes (.data/notes/, metadata/snippets only)
  if (method === "GET" && pathname === "/api/notes") {
    if (!requireReadAuth(req, res)) return;
    const reqUrl = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
    const query = reqUrl.searchParams.get("q") ?? "";
    const notes = query.trim()
      ? notesStore.searchNotes(query)
      : notesStore.listNotes().map((n) => ({ ...n, snippet: "" }));
    sendJson(res, 200, { ok: true, notes });
    return;
  }

  if (method === "GET" && pathname === "/api/notes/read") {
    if (!requireReadAuth(req, res)) return;
    const reqUrl = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
    const relPath = reqUrl.searchParams.get("path") ?? "";
    const note = notesStore.readNote(relPath);
    sendJson(res, 200, { ok: true, note });
    return;
  }

  const botMemoryMatch = pathname.match(/^\/api\/bots\/([^/]+)\/memory$/);
  if (method === "GET" && botMemoryMatch) {
    if (!requireReadAuth(req, res)) return;
    const botId = decodeURIComponent(botMemoryMatch[1]);
    if (!store.getBot(botId)) {
      sendJson(res, 404, { error: `Unknown bot: ${botId}` });
      return;
    }
    sendJson(res, 200, { ok: true, botId, entries: store.listBotMemory(botId) });
    return;
  }

  const uploadMatch = pathname.match(/^\/api\/uploads\/([^/]+)$/);
  if (method === "GET" && uploadMatch) {
    if (!requireReadAuth(req, res)) return;
    const id = decodeURIComponent(uploadMatch[1]);
    if (!UPLOAD_ID_RE.test(id)) {
      sendJson(res, 400, { error: "Invalid upload id." });
      return;
    }
    const resolved = path.resolve(UPLOADS_DIR, id);
    if (!resolved.startsWith(`${UPLOADS_DIR}${path.sep}`)) {
      sendJson(res, 403, { error: "Forbidden" });
      return;
    }
    try {
      const data = await readFile(resolved);
      const ext = path.extname(id).toLowerCase();
      const stored = store.getIdempotent<TimelineAttachment>(`upload:${id}`);
      const inlineMime = SAFE_INLINE_IMAGES.get(ext);
      const contentType = inlineMime ?? "application/octet-stream";
      const safeDownloadName = sanitizeUploadName(stored?.name ?? id).replace(/"/g, "");
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=3600",
        "Content-Disposition": inlineMime
          ? `inline; filename="${safeDownloadName}"`
          : `attachment; filename="${safeDownloadName}"`,
      });
      res.end(data);
    } catch {
      sendJson(res, 404, { error: "Upload not found." });
    }
    return;
  }

  if (method !== "POST" && method !== "PUT" && method !== "DELETE") {
    sendJson(res, 404, { error: "API route not found" });
    return;
  }

  if (!requireMutationAuth(req, res)) return;

  // Authenticated file/image upload for chat composer attachments
  if (method === "POST" && pathname === "/api/uploads") {
    const body = await readJsonBody(req, MAX_UPLOAD_BODY_BYTES);
    const rawName = typeof body.name === "string" ? body.name.trim() : "";
    const rawData = typeof body.dataBase64 === "string" ? body.dataBase64.trim() : "";
    if (!rawName || !rawData) {
      sendJson(res, 400, { error: "Attachment name and dataBase64 are required." });
      return;
    }
    const safeName = sanitizeUploadName(rawName);
    const ext = path.extname(safeName).toLowerCase();
    if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
      sendJson(res, 400, { error: `Unsupported file type: ${ext || "none"}` });
      return;
    }
    const buf = Buffer.from(rawData, "base64");
    if (buf.length === 0 || buf.length > MAX_UPLOAD_BYTES) {
      sendJson(res, 400, { error: `Attachment must be between 1 byte and ${formatBytesShort(MAX_UPLOAD_BYTES)}.` });
      return;
    }
    if (SAFE_INLINE_IMAGES.has(ext) && !matchesImageMagicBytes(ext, buf)) {
      sendJson(res, 400, { error: `File content does not match image type ${ext}.` });
      return;
    }
    const id = `${randomUUID()}${ext}`;
    const mimeType =
      SAFE_INLINE_IMAGES.get(ext) ??
      (typeof body.mimeType === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(body.mimeType)
        ? body.mimeType
        : "application/octet-stream");
    await mkdir(UPLOADS_DIR, { recursive: true, mode: 0o700 });
    await writeFile(path.resolve(UPLOADS_DIR, id), buf, { mode: 0o600 });
    const attachment: TimelineAttachment = {
      id,
      name: safeName,
      mimeType,
      sizeBytes: buf.length,
      url: `/api/uploads/${id}`,
    };
    store.setIdempotent(`upload:${id}`, attachment);
    sendJson(res, 201, { ok: true, attachment });
    return;
  }

  // Shared reusable Skills library (create/update/delete, Grok-Bot-style)
  if (method === "POST" && pathname === "/api/skills") {
    const body = await readJsonBody(req);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const steps = typeof body.steps === "string" ? body.steps.trim() : "";
    if (!name || !steps) {
      sendJson(res, 400, { error: "Skill name and steps are required." });
      return;
    }
    const status = body.status === "ready" ? "ready" : "draft";
    const skill = store.upsertSkill({
      id: typeof body.id === "string" && body.id.trim() ? body.id.trim() : undefined,
      name,
      description: typeof body.description === "string" ? body.description : "",
      steps,
      status,
    });
    broadcastEvent("skill.updated", { skillId: skill.id });
    sendJson(res, 201, { ok: true, skill });
    return;
  }

  const skillItemMatch = pathname.match(/^\/api\/skills\/([^/]+)$/);
  if (method === "DELETE" && skillItemMatch) {
    const id = decodeURIComponent(skillItemMatch[1]);
    const removed = store.deleteSkill(id);
    if (!removed) {
      sendJson(res, 404, { error: `Unknown skill: ${id}` });
      return;
    }
    broadcastEvent("skill.updated", { skillId: id, deleted: true });
    sendJson(res, 200, { ok: true, id });
    return;
  }

  // Save a Markdown note draft inside .data/notes/ (never deletes/moves/renames)
  if (method === "POST" && pathname === "/api/notes") {
    const body = await readJsonBody(req, 320 * 1024);
    const relPath = typeof body.path === "string" ? body.path.trim() : "";
    const markdown = typeof body.markdown === "string" ? body.markdown : "";
    if (!relPath) {
      sendJson(res, 400, { error: "Note path (ending in .md) is required." });
      return;
    }
    const saved = notesStore.writeNoteDraft(relPath, markdown);
    broadcastEvent("note.updated", { path: saved.path });
    sendJson(res, 201, { ok: true, note: saved });
    return;
  }

  // Verified user-only standing bot memory (Memory-Poisoning Guard: never from web/tool output)
  if (method === "POST" && botMemoryMatch) {
    const botId = decodeURIComponent(botMemoryMatch[1]);
    if (!store.getBot(botId)) {
      sendJson(res, 404, { error: `Unknown bot: ${botId}` });
      return;
    }
    const body = await readJsonBody(req);
    if (body.userConfirmed !== true) {
      sendJson(res, 400, {
        error: "Explicit user confirmation is required to save standing bot memory.",
        code: "USER_APPROVAL_REQUIRED",
      });
      return;
    }
    if (body.source !== undefined && body.source !== "user") {
      sendJson(res, 403, {
        error: "Only human owner entries may become standing bot memory.",
        code: "MEMORY_SOURCE_FORBIDDEN",
      });
      return;
    }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) {
      sendJson(res, 400, { error: "Memory text is required." });
      return;
    }
    const entry = store.addBotMemory(botId, text, "user");
    broadcastEvent("bot.updated", { botId });
    sendJson(res, 201, { ok: true, entry });
    return;
  }

  const botMemoryItemMatch = pathname.match(/^\/api\/bots\/([^/]+)\/memory\/([^/]+)$/);
  if (method === "PUT" && botMemoryItemMatch) {
    const botId = decodeURIComponent(botMemoryItemMatch[1]);
    const entryId = decodeURIComponent(botMemoryItemMatch[2]);
    const body = await readJsonBody(req);
    if (body.userConfirmed !== true) {
      sendJson(res, 400, {
        error: "Explicit user confirmation is required to edit standing bot memory.",
        code: "USER_APPROVAL_REQUIRED",
      });
      return;
    }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) {
      sendJson(res, 400, { error: "Memory text is required." });
      return;
    }
    const updated = store.updateBotMemory(botId, entryId, text);
    if (!updated) {
      sendJson(res, 404, { error: `Unknown memory entry: ${entryId}` });
      return;
    }
    broadcastEvent("bot.updated", { botId });
    sendJson(res, 200, { ok: true, entry: updated });
    return;
  }

  if (method === "DELETE" && botMemoryItemMatch) {
    const botId = decodeURIComponent(botMemoryItemMatch[1]);
    const entryId = decodeURIComponent(botMemoryItemMatch[2]);
    const removed = store.deleteBotMemory(botId, entryId);
    if (!removed) {
      sendJson(res, 404, { error: `Unknown memory entry: ${entryId}` });
      return;
    }
    broadcastEvent("bot.updated", { botId });
    sendJson(res, 200, { ok: true, botId, id: entryId });
    return;
  }

  // Custom Bots CRUD
  if (method === "POST" && pathname === "/api/bots") {
    const body = await readJsonBody(req);
    const rawName = typeof body.name === "string" ? body.name.trim() : "";
    const rawId =
      typeof body.id === "string" && body.id.trim()
        ? body.id.trim()
        : rawName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 32);
    const rawRole = typeof body.role === "string" && body.role.trim() ? body.role.trim() : "Assistant";
    const rawDesc =
      typeof body.description === "string" && body.description.trim()
        ? body.description.trim()
        : `Helpful ${rawRole.toLowerCase()} bot inside t3bot.`;
    const rawVault =
      body.vault && typeof body.vault === "object" && !Array.isArray(body.vault)
        ? (body.vault as Record<string, unknown>)
        : { driver: "none", requireApprovalOnUse: true };
    const normalizedVault =
      rawVault.driver === "1password"
        ? {
            ...rawVault,
            accountRef:
              typeof rawVault.accountRef === "string" && rawVault.accountRef.trim()
                ? rawVault.accountRef.trim()
                : rawId,
            allowedVaults:
              Array.isArray(rawVault.allowedVaults) && rawVault.allowedVaults.length > 0
                ? rawVault.allowedVaults
                : [rawId],
            requireApprovalOnUse: rawVault.requireApprovalOnUse !== false,
          }
        : rawVault;
    const bot = validateBotProfile({
      ...body,
      id: rawId,
      name: rawName,
      role: rawRole,
      description: rawDesc,
      workflows: Array.isArray(body.workflows) ? body.workflows : [],
      vault: normalizedVault,
      t3Project: body.t3Project ?? DEFAULT_T3_PROJECT,
    });
    if (store.listBots().some((b) => b.id === bot.id)) {
      sendJson(res, 409, { error: `Bot "${bot.id}" already exists.` });
      return;
    }
    store.upsertBot(bot);
    broadcastEvent("bot.updated", { botId: bot.id });
    sendJson(res, 201, { ok: true, bot });
    return;
  }

  const botItemMatch = pathname.match(/^\/api\/bots\/([^/]+)$/);
  if (botItemMatch && method === "PUT") {
    const botId = decodeURIComponent(botItemMatch[1]);
    const existing = store.listBots().find((b) => b.id === botId);
    if (!existing) {
      sendJson(res, 404, { error: `Unknown bot: ${botId}` });
      return;
    }
    const body = await readJsonBody(req);
    const bot = validateBotProfile({
      ...existing,
      ...body,
      id: botId,
      t3Project: body.t3Project ?? existing.t3Project ?? DEFAULT_T3_PROJECT,
    });
    store.upsertBot(bot);
    broadcastEvent("bot.updated", { botId: bot.id });
    sendJson(res, 200, { ok: true, bot });
    return;
  }

  if (botItemMatch && method === "DELETE") {
    const botId = decodeURIComponent(botItemMatch[1]);
    const deleted = store.deleteBot(botId);
    if (!deleted) {
      sendJson(res, 404, { error: `Unknown bot: ${botId}` });
      return;
    }
    for (const r of routineStore.list()) {
      if (r.botId === botId) routineStore.remove(r.id);
    }
    broadcastEvent("bot.updated", { botId, deleted: true });
    sendJson(res, 200, { ok: true, botId });
    return;
  }

  // Deterministic Heartbeat Routines CRUD + manual check
  if (method === "POST" && pathname === "/api/routines") {
    const body = await readJsonBody(req);
    const routine: RoutineDefinition = validateRoutineDefinition({
      ...body,
      id: typeof body.id === "string" && body.id.trim() ? body.id.trim() : `rt-${randomUUID().slice(0, 8)}`,
    });
    if (routine.predicate.kind !== "interval_only") {
      await assertSafeRoutineUrlResolved(routine.predicate.url);
    }
    routineStore.upsert(routine);
    broadcastEvent("routine.updated", { routineId: routine.id });
    sendJson(res, 201, { ok: true, routine });
    return;
  }

  const routineItemMatch = pathname.match(/^\/api\/routines\/([^/]+)$/);
  if (routineItemMatch && method === "DELETE") {
    const id = decodeURIComponent(routineItemMatch[1]);
    routineStore.remove(id);
    broadcastEvent("routine.updated", { routineId: id, deleted: true });
    sendJson(res, 200, { ok: true, id });
    return;
  }

  const routineRunMatch = pathname.match(/^\/api\/routines\/([^/]+)\/run$/);
  if (routineRunMatch && method === "POST") {
    const id = decodeURIComponent(routineRunMatch[1]);
    const routine = routineStore.list().find((r) => r.id === id);
    if (!routine) {
      sendJson(res, 404, { error: `Unknown routine: ${id}` });
      return;
    }
    const result = await runRoutineCheck(routine);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  // Browser dictation only (no external voice token backend in slim core)
  if (method === "POST" && pathname === "/api/voice/session") {
    sendJson(res, 200, {
      mode: "browser_dictation",
      approvalPolicy: "tap_only",
      message: "Use browser speech dictation. Approvals always require a tap.",
    });
    return;
  }

  // Bot browser actions moved to T3 Code's built-in preview_* browser; takeover lock still enforced.
  const browseMatch = pathname.match(/^\/api\/bots\/([^/]+)\/browse$/);
  if (browseMatch && method === "POST") {
    const botId = decodeURIComponent(browseMatch[1]);
    const bot = store.listBots().find((b) => b.id === botId);
    if (!bot) {
      sendJson(res, 404, { error: `Unknown bot: ${botId}` });
      return;
    }
    if (browseBlockedByTakeover(bot.id)) {
      sendJson(res, 409, {
        error: "Human takeover is active — bot browser actions are blocked until control is returned.",
      });
      return;
    }
    sendJson(res, 410, {
      error: "Separate bot browser containers were removed in favor of T3 Code's built-in browser (preview_* / t3 browser).",
      code: "USE_T3_BROWSER",
    });
    return;
  }

  // Resume an expired approval card with a fresh 10-minute window
  const cardResumeMatch = pathname.match(/^\/api\/cards\/([^/]+)\/resume$/);
  if (cardResumeMatch && method === "POST") {
    const cardId = decodeURIComponent(cardResumeMatch[1]);
    const body = await readJsonBody(req);
    const missionId = typeof body.missionId === "string" ? body.missionId : "";
    const mission = store.getMission(missionId);
    if (!mission) {
      sendJson(res, 404, { error: `Unknown mission: ${missionId}` });
      return;
    }
    const found = store
      .getTimeline(missionId)
      .find((e) => e.kind === "card" && e.payload.id === cardId && e.payload.kind === "approval");
    if (!found || found.kind !== "card" || found.payload.kind !== "approval") {
      sendJson(res, 404, { error: `Approval card not found: ${cardId}` });
      return;
    }
    const hasReceipt = store.listApprovalReceipts().some((r) => r.requestId === found.payload.requestId);
    if (found.payload.decision || hasReceipt) {
      sendJson(res, 409, { error: "Already-decided approvals cannot be resumed." });
      return;
    }
    if (!found.payload.expiresAt || Date.parse(found.payload.expiresAt) >= Date.now()) {
      sendJson(res, 409, { error: "Approval card has not expired yet." });
      return;
    }
    const resumeKey = `resumed:${cardId}`;
    if (store.getIdempotent(resumeKey)) {
      sendJson(res, 409, { error: "This expired approval was already re-requested." });
      return;
    }
    const now = new Date().toISOString();
    const renewed: Card = {
      ...found.payload,
      id: `c-${randomUUID().slice(0, 8)}`,
      requestId: `req-${randomUUID().slice(0, 8)}`,
      decision: undefined,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      // The re-request itself is always a person's explicit act; the original
      // action keeps its recorded initiator when there was one.
      initiator: found.payload.initiator ?? "person",
      createdAt: now,
    };
    const prevBotAction = store.getPendingBotAction(found.payload.requestId);
    if (prevBotAction) {
      if (
        prevBotAction.missionId !== missionId ||
        (prevBotAction.cardId !== null && prevBotAction.cardId !== cardId)
      ) {
        sendJson(res, 409, {
          error: "Approval card does not match the pending bot action.",
          code: "CARD_BINDING_MISMATCH",
        });
        return;
      }
      store.consumePendingBotAction(prevBotAction.requestId, "expired", now);
      store.createPendingBotAction({
        requestId: renewed.requestId,
        cardId: renewed.id,
        missionId,
        requestedByBotId: prevBotAction.requestedByBotId,
        action: prevBotAction.action,
        targetBotId: prevBotAction.targetBotId,
        profile: prevBotAction.profile,
        expiresAt: renewed.expiresAt!,
        createdAt: now,
      });
    }
    const prevDraft = store.getIdempotent<PendingDraftRecord>(`pending_draft:${found.payload.requestId}`);
    if (prevDraft) {
      if (found.payload.target) {
        const receipts = store.listApprovalReceipts();
        const hasNewerOpenDraft = store.getTimeline(missionId).some((entry) => {
          if (entry.kind !== "card" || entry.payload.kind !== "approval") return false;
          const other = entry.payload;
          if (other.id === cardId || other.target !== found.payload.target) return false;
          if (other.decision || receipts.some((r) => r.requestId === other.requestId)) return false;
          if (other.expiresAt && Date.parse(other.expiresAt) < Date.now()) return false;
          const otherBinding = store.getIdempotent<PendingDraftRecord>(`pending_draft:${other.requestId}`);
          return Boolean(otherBinding && otherBinding.consumedAt === undefined);
        });
        if (hasNewerOpenDraft) {
          sendJson(res, 409, {
            error: "A newer send approval is already open for this draft.",
            code: "DRAFT_ALREADY_QUEUED",
          });
          return;
        }
      }
      // Carry the content-locked draft over even if an expired approve attempt
      // already stamped consumedAt; approve/deny receipts are rejected above.
      if (prevDraft.consumedAt === undefined) {
        store.setIdempotent(`pending_draft:${found.payload.requestId}`, { ...prevDraft, consumedAt: now });
      }
      const { consumedAt: _expired, ...reboundDraft } = prevDraft;
      store.setIdempotent(`pending_draft:${renewed.requestId}`, { ...reboundDraft, createdAt: now });
    }
    store.setIdempotent(resumeKey, { renewedCardId: renewed.id, at: now });
    store.appendCard(renewed);
    store.upsertMission({ ...mission, status: "waiting_approval", updatedAt: now });
    broadcastEvent("card.appended", { missionId, card: renewed });
    sendJson(res, 201, { ok: true, card: renewed });
    return;
  }

  const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/);
  if (approvalMatch) {
    const requestId = decodeURIComponent(approvalMatch[1]);
    const body = await readJsonBody(req);
    const decision = body.decision as ApprovalDecision;
    const userApproved = body.userApproved === true;
    const expectedHash = typeof body.contentHash === "string" ? body.contentHash : undefined;

    if (!userApproved) {
      sendJson(res, 400, {
        error: "Refusing to answer an approval without explicit user confirmation.",
        code: "USER_APPROVAL_REQUIRED",
      });
      return;
    }
    if (!expectedHash) {
      sendJson(res, 400, {
        error: "Missing contentHash — approval must be bound to the reviewed payload.",
        code: "CONTENT_HASH_REQUIRED",
      });
      return;
    }

    const pending = await adapter.listPendingApprovals();
    const target = pending.find((a) => a.requestId === requestId);
    if (!target) {
      sendJson(res, 404, {
        error: "Pending approval not found or already resolved.",
        code: "REQUEST_NOT_FOUND",
      });
      return;
    }
    if (approvalPayloadHash(target) !== expectedHash) {
      sendJson(res, 409, {
        error: "Approval payload changed since you opened it. Please review again.",
        code: "CONTENT_HASH_MISMATCH",
      });
      return;
    }

    const receipt = await adapter.respondToApproval(requestId, decision, userApproved);
    const stored = store.recordApprovalReceipt({
      requestId,
      missionId: typeof body.missionId === "string" ? body.missionId : "system",
      botId: typeof body.botId === "string" ? body.botId : "system",
      decision,
      actor: "user",
      summary: typeof body.summary === "string" ? body.summary.slice(0, 200) : `Approval ${requestId}`,
      vaultLabel: typeof body.vaultLabel === "string" ? body.vaultLabel : undefined,
      expiresAt: receipt?.expiresAt ?? new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      decidedAt: new Date().toISOString(),
    });
    broadcastEvent("approval.updated", { requestId, decision, receipt: stored });
    sendJson(res, 200, { ok: true, requestId, decision, receipt: stored });
    return;
  }

  const questionMatch = pathname.match(/^\/api\/questions\/([^/]+)$/);
  if (questionMatch) {
    const requestId = decodeURIComponent(questionMatch[1]);
    const body = await readJsonBody(req);
    const userApproved = body.userApproved === true;
    const answer = body.answer;
    if (!userApproved) {
      sendJson(res, 400, {
        error: "Explicit confirmation required to answer a question.",
        code: "USER_APPROVAL_REQUIRED",
      });
      return;
    }
    if (typeof answer !== "string" && !Array.isArray(answer)) {
      sendJson(res, 400, { error: "Answer must be a string or string array." });
      return;
    }
    await adapter.answerQuestion(requestId, answer as string | string[], true);
    broadcastEvent("question.updated", { requestId });
    sendJson(res, 200, { ok: true, requestId });
    return;
  }

  const workflowStartMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/start$/);
  if (workflowStartMatch) {
    const name = decodeURIComponent(workflowStartMatch[1]);
    const body = await readJsonBody(req);
    const key =
      typeof body.key === "string" && body.key.trim() ? body.key.trim() : `t3bot-${randomUUID()}`;
    const existing = store.getIdempotent(`workflow:${key}`);
    if (existing) {
      sendJson(res, 200, existing);
      return;
    }
    const input =
      body.input && typeof body.input === "object" && !Array.isArray(body.input)
        ? (body.input as Record<string, unknown>)
        : {};
    const started = await adapter.startWorkflow(name, key, input);
    const payload = { ok: true, name, key, runId: started.runId };
    store.setIdempotent(`workflow:${key}`, payload);
    broadcastEvent("workflow.started", payload);
    sendJson(res, 201, payload);
    return;
  }

  const botMissionMatch = pathname.match(/^\/api\/bots\/([^/]+)\/missions$/);
  if (botMissionMatch) {
    const botId = decodeURIComponent(botMissionMatch[1]);
    const bot = store.listBots().find((b) => b.id === botId);
    if (!bot) {
      sendJson(res, 404, { error: `Unknown bot: ${botId}` });
      return;
    }
    const policy = checkActionPolicy(bot, "read");
    if (!policy.allowed) {
      sendJson(res, 403, { error: policy.reason ?? "Bot policy forbids starting missions." });
      return;
    }
    const body = await readJsonBody(req);
    const { attachments, promptSuffix } = resolveMessageAttachments(body.attachments);
    const rawPrompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!rawPrompt && attachments.length === 0) {
      sendJson(res, 400, { error: "Prompt or attachment is required." });
      return;
    }
    const prompt = rawPrompt || `Attached ${attachments.length === 1 ? attachments[0].name : `${attachments.length} files`}`;
    const outboundPrompt = `${prompt}${promptSuffix}`;
    const now = new Date().toISOString();
    const missionId = `m-${randomUUID().slice(0, 8)}`;
    const title = prompt.length > 64 ? `${prompt.slice(0, 64)}…` : prompt;

    let t3ThreadId: string | undefined;
    let threadConfigHash: string | undefined;
    let mode: "live" | "preview" = "preview";
    const tempMission: Mission = {
      id: missionId,
      botId: bot.id,
      title,
      status: "idle",
      createdAt: now,
      updatedAt: now,
    };
    if (bot.t3Project) {
      const memory = store.listBotMemory(bot.id);
      const threadPrompt = buildHandoffPrompt({
        bot,
        mission: tempMission,
        timeline: [],
        memory,
        userMessage: outboundPrompt,
      });
      const started = await startThreadWithFallback(bot, threadPrompt, { model: bot.model });
      t3ThreadId = started.threadId;
      threadConfigHash = computeRuntimeConfigHash(bot, RUNTIME_REVISION);
      store.setIdempotent(`mem-hash:${missionId}:${t3ThreadId}`, { hash: computeMemoryHash(memory) });
      mode = "live";
    }

    const mission: Mission = {
      ...tempMission,
      status: mode === "live" ? "working" : "idle",
      t3ThreadId,
      threadConfigHash,
    };
    store.upsertMission(mission);
    store.appendMessage(missionId, bot.id, {
      sender: "user",
      text: prompt,
      ...(attachments.length > 0 ? { attachments } : {}),
      createdAt: now,
    });
    if (mode === "preview") {
      store.appendMessage(missionId, bot.id, {
        sender: "system",
        text: "Saved locally (preview mode). Set T3BOT_DEFAULT_PROJECT to dispatch live to T3 Code.",
        createdAt: now,
      });
    }
    broadcastEvent("mission.updated", { mission });
    sendJson(res, 201, { ok: true, mode, mission });
    return;
  }

  const cardDecideMatch = pathname.match(/^\/api\/cards\/([^/]+)\/decide$/);
  if (cardDecideMatch) {
    const cardId = decodeURIComponent(cardDecideMatch[1]);
    const body = await readJsonBody(req);
    const decision = body.decision as ApprovalDecision;
    const userApproved = body.userApproved === true;
    const missionId = typeof body.missionId === "string" ? body.missionId : "";
    if (!userApproved) {
      sendJson(res, 400, {
        error: "Explicit confirmation required to decide an approval card.",
        code: "USER_APPROVAL_REQUIRED",
      });
      return;
    }
    if (decision !== "approve_once" && decision !== "deny") {
      sendJson(res, 400, { error: "Decision must be approve_once or deny." });
      return;
    }
    const mission = store.getMission(missionId);
    if (!mission) {
      sendJson(res, 404, { error: `Unknown mission: ${missionId}` });
      return;
    }
    const timeline = store.getTimeline(missionId);
    const found = timeline.find(
      (entry) => entry.kind === "card" && entry.payload.id === cardId && entry.payload.kind === "approval",
    );
    if (!found || found.kind !== "card" || found.payload.kind !== "approval") {
      sendJson(res, 404, { error: `Approval card not found: ${cardId}` });
      return;
    }
    const now = new Date().toISOString();
    const pendingBotAction = store.getPendingBotAction(found.payload.requestId);
    const pendingDraftKey = `pending_draft:${found.payload.requestId}`;
    const pendingDraft = pendingBotAction
      ? undefined
      : store.getIdempotent<PendingDraftRecord>(pendingDraftKey);
    const initiator = found.payload.initiator;
    let botActionResult:
      | { action: PendingBotAction["action"]; targetBotId: string; removedRoutines?: number }
      | undefined;
    let approvedDraft: (PendingDraftPayload & { contentHash: string; initiator: ActionInitiator }) | undefined;
    let systemNote: string;

    if (pendingBotAction) {
      if (
        pendingBotAction.missionId !== missionId ||
        (pendingBotAction.cardId !== null && pendingBotAction.cardId !== cardId)
      ) {
        sendJson(res, 409, {
          error: "Approval card does not match the pending bot action.",
          code: "CARD_BINDING_MISMATCH",
        });
        return;
      }
      if (pendingBotAction.status !== "pending") {
        sendJson(res, 409, {
          error: `Bot action proposal was already ${pendingBotAction.status}.`,
          code: "PROPOSAL_ALREADY_HANDLED",
        });
        return;
      }
      const effectiveExpiry = found.payload.expiresAt ?? pendingBotAction.expiresAt;
      if (decision === "deny") {
        const consumed = store.consumePendingBotAction(pendingBotAction.requestId, "denied", now);
        if (!consumed) {
          sendJson(res, 409, { error: "Bot action proposal was already handled.", code: "PROPOSAL_ALREADY_HANDLED" });
          return;
        }
        systemNote = `Denied safely: "${found.payload.title}".`;
      } else {
        if (effectiveExpiry && Date.parse(effectiveExpiry) < Date.now()) {
          store.consumePendingBotAction(pendingBotAction.requestId, "expired", now);
          sendJson(res, 409, {
            error: "Approval card expired. Re-request to open a fresh approval window.",
            code: "APPROVAL_EXPIRED",
          });
          return;
        }
        const expectedHash = computeBotActionHash(
          pendingBotAction.action,
          pendingBotAction.targetBotId,
          pendingBotAction.profile,
        );
        if (expectedHash !== pendingBotAction.contentHash) {
          sendJson(res, 409, {
            error: "Bot action proposal content hash mismatch.",
            code: "CONTENT_HASH_MISMATCH",
          });
          return;
        }

        let validatedProfile: BotProfile | undefined;
        if (pendingBotAction.action === "create") {
          validatedProfile = validateBotProfile({
            ...pendingBotAction.profile,
            t3Project: pendingBotAction.profile?.t3Project ?? DEFAULT_T3_PROJECT,
          });
          if (store.getBot(validatedProfile.id)) {
            sendJson(res, 409, { error: `Bot "${validatedProfile.id}" already exists.` });
            return;
          }
        } else if (pendingBotAction.action === "update") {
          const existing = store.getBot(pendingBotAction.targetBotId);
          if (!existing) {
            sendJson(res, 404, { error: `Unknown bot: ${pendingBotAction.targetBotId}` });
            return;
          }
          validatedProfile = validateBotProfile({
            ...pendingBotAction.profile,
            id: pendingBotAction.targetBotId,
            t3Project: pendingBotAction.profile?.t3Project ?? existing.t3Project ?? DEFAULT_T3_PROJECT,
          });
        } else if (!store.getBot(pendingBotAction.targetBotId)) {
          sendJson(res, 404, { error: `Unknown bot: ${pendingBotAction.targetBotId}` });
          return;
        }

        const consumed = store.consumePendingBotAction(pendingBotAction.requestId, "applied", now);
        if (!consumed) {
          sendJson(res, 409, { error: "Bot action proposal was already handled.", code: "PROPOSAL_ALREADY_HANDLED" });
          return;
        }

        if (pendingBotAction.action === "delete") {
          store.deleteBot(pendingBotAction.targetBotId);
          let removedRoutines = 0;
          for (const r of routineStore.list()) {
            if (r.botId === pendingBotAction.targetBotId) {
              routineStore.remove(r.id);
              removedRoutines += 1;
              broadcastEvent("routine.updated", { routineId: r.id, deleted: true });
            }
          }
          broadcastEvent("bot.updated", { botId: pendingBotAction.targetBotId, deleted: true });
          botActionResult = { action: "delete", targetBotId: pendingBotAction.targetBotId, removedRoutines };
          systemNote =
            removedRoutines > 0
              ? `Approved once: "${found.payload.title}" (${removedRoutines} routine${removedRoutines === 1 ? "" : "s"} removed).`
              : `Approved once: "${found.payload.title}".`;
        } else {
          store.upsertBot(validatedProfile!);
          broadcastEvent("bot.updated", { botId: validatedProfile!.id });
          botActionResult = { action: pendingBotAction.action, targetBotId: validatedProfile!.id };
          systemNote = `Approved once: "${found.payload.title}".`;
        }
      }
    } else if (pendingDraft) {
      if (pendingDraft.consumedAt !== undefined) {
        sendJson(res, 409, { error: "Draft approval was already handled.", code: "PROPOSAL_ALREADY_HANDLED" });
        return;
      }
      if (decision === "deny") {
        store.setIdempotent(pendingDraftKey, { ...pendingDraft, consumedAt: now });
        systemNote = `Denied safely: "${found.payload.title}".`;
      } else {
        // Same TTL rule as pending bot actions: an expired card never approves,
        // and the binding is consumed so no later replay of this request passes.
        if (found.payload.expiresAt && Date.parse(found.payload.expiresAt) < Date.now()) {
          store.setIdempotent(pendingDraftKey, { ...pendingDraft, consumedAt: now });
          sendJson(res, 409, {
            error: "Approval card expired. Re-request to open a fresh approval window.",
            code: "APPROVAL_EXPIRED",
          });
          return;
        }
        const expectedHash = typeof body.contentHash === "string" ? body.contentHash.trim() : "";
        if (!expectedHash) {
          sendJson(res, 409, {
            error: "Missing contentHash — approval must be bound to the reviewed draft.",
            code: "CONTENT_HASH_REQUIRED",
          });
          return;
        }
        if (expectedHash !== pendingDraft.contentHash) {
          sendJson(res, 409, {
            error: "Draft content changed since you reviewed it. Please review again.",
            code: "CONTENT_HASH_MISMATCH",
          });
          return;
        }
        store.setIdempotent(pendingDraftKey, { ...pendingDraft, consumedAt: now });
        const draftInitiator = initiator ?? "person";
        approvedDraft = {
          cardId: pendingDraft.cardId,
          channel: pendingDraft.channel,
          recipient: pendingDraft.recipient,
          subject: pendingDraft.subject,
          body: pendingDraft.body,
          contentHash: pendingDraft.contentHash,
          initiator: draftInitiator,
        };
        // No second model run and no fake send: the kernel has no mailer, so
        // the confirmed text is handed back to the caller and pinned in the audit log.
        systemNote = `Approved once: "${found.payload.title}". Draft bound to contentHash ${pendingDraft.contentHash.slice(0, 16)}.`;
      }
    } else {
      systemNote =
        decision === "approve_once"
          ? `Approved once: "${found.payload.title}".`
          : `Denied safely: "${found.payload.title}".`;
    }

    const receipt = store.recordApprovalReceipt({
      requestId: found.payload.requestId,
      missionId,
      botId: mission.botId,
      decision,
      actor: "user",
      summary: found.payload.title,
      vaultLabel: found.payload.vaultRef
        ? `${found.payload.vaultRef.vault}/${found.payload.vaultRef.item}`
        : undefined,
      expiresAt: found.payload.expiresAt ?? new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      decidedAt: now,
    });
    // The store keeps its schema; the emitted receipt still carries the origin
    // of the decided action so clients can audit it without the timeline.
    const receiptPayload = initiator ? { ...receipt, initiator } : receipt;
    const updatedMission: Mission = {
      ...mission,
      status:
        pendingBotAction || pendingDraft ? "idle" : decision === "approve_once" ? "working" : "idle",
      updatedAt: now,
    };
    store.upsertMission(updatedMission);
    store.appendMessage(missionId, mission.botId, {
      sender: "system",
      text: initiator ? `${systemNote} (initiator: ${initiator})` : systemNote,
      createdAt: now,
    });
    broadcastEvent("approval.updated", {
      cardId,
      missionId,
      decision,
      receipt: receiptPayload,
      botAction: botActionResult,
      ...(initiator ? { initiator } : {}),
      ...(approvedDraft ? { approvedDraft } : {}),
    });
    sendJson(res, 200, {
      ok: true,
      cardId,
      decision,
      receipt: receiptPayload,
      ...(initiator ? { initiator } : {}),
      ...(botActionResult ? { botAction: botActionResult } : {}),
      ...(approvedDraft ? { approvedDraft } : {}),
    });
    return;
  }

  const syncMatch = pathname.match(/^\/api\/missions\/([^/]+)\/sync$/);
  if (syncMatch) {
    const missionId = decodeURIComponent(syncMatch[1]);
    const mission = store.getMission(missionId);
    if (!mission) {
      sendJson(res, 404, { error: `Unknown mission: ${missionId}` });
      return;
    }
    await syncMissionFromT3(mission);
    sendJson(res, 200, { ok: true, mission: store.getMission(missionId) });
    return;
  }

  const missionStopMatch = pathname.match(/^\/api\/missions\/([^/]+)\/stop$/);
  if (missionStopMatch) {
    const missionId = decodeURIComponent(missionStopMatch[1]);
    const mission = store.getMission(missionId);
    if (!mission) {
      sendJson(res, 404, { error: `Unknown mission: ${missionId}` });
      return;
    }
    const now = new Date().toISOString();
    const updated: Mission = { ...mission, status: "idle", updatedAt: now };
    store.upsertMission(updated);
    setTakeover(missionId, false, now);
    const hasLiveThread = Boolean(mission.t3ThreadId);
    store.appendMessage(missionId, mission.botId, {
      sender: "system",
      text: hasLiveThread
        ? "Paused locally in t3bot. Note: T3 Code CLI does not yet expose a remote interrupt command — open T3 Code to halt the active run."
        : "Emergency stop triggered — mission paused locally.",
      createdAt: now,
    });
    broadcastEvent("mission.updated", { mission: updated, stopped: true, stoppedRemote: false });
    sendJson(res, 200, { ok: true, mission: updated, stoppedRemote: false });
    return;
  }

  const takeoverMatch = pathname.match(/^\/api\/missions\/([^/]+)\/takeover$/);
  if (takeoverMatch) {
    const missionId = decodeURIComponent(takeoverMatch[1]);
    const mission = store.getMission(missionId);
    if (!mission) {
      sendJson(res, 404, { error: `Unknown mission: ${missionId}` });
      return;
    }
    const body = await readJsonBody(req);
    const active = body.active === true;
    const now = new Date().toISOString();
    setTakeover(missionId, active, now);
    const updated: Mission = {
      ...mission,
      status: active ? "waiting_input" : body.loginDone === true ? "working" : "idle",
      updatedAt: now,
    };
    store.upsertMission(updated);
    store.appendMessage(missionId, mission.botId, {
      sender: "system",
      text: active
        ? "You are in control — bot paused."
        : body.loginDone === true
          ? "Control returned to bot (login confirmed)."
          : "Control returned to bot.",
      createdAt: now,
    });
    broadcastEvent("takeover.updated", { missionId, active, mission: updated });
    sendJson(res, 200, { ok: true, active, mission: updated });
    return;
  }

  const draftQueueMatch = pathname.match(/^\/api\/missions\/([^/]+)\/drafts\/([^/]+)\/queue$/);
  if (draftQueueMatch) {
    const missionId = decodeURIComponent(draftQueueMatch[1]);
    const cardId = decodeURIComponent(draftQueueMatch[2]);
    const mission = store.getMission(missionId);
    if (!mission) {
      sendJson(res, 404, { error: `Unknown mission: ${missionId}` });
      return;
    }
    const bot = store.listBots().find((b) => b.id === mission.botId);
    if (!bot) {
      sendJson(res, 404, { error: "Bot not found." });
      return;
    }
    // The approval must bind to a real draft card on this mission's timeline;
    // queueing anything else would mint an approval with no content behind it.
    const draftEntry = store
      .getTimeline(missionId)
      .find((e) => e.kind === "card" && e.payload.id === cardId && e.payload.kind === "draft");
    if (!draftEntry || draftEntry.kind !== "card" || draftEntry.payload.kind !== "draft") {
      sendJson(res, 404, { error: `Draft card not found: ${cardId}` });
      return;
    }
    const draftCard = draftEntry.payload;
    const commitPolicy = checkActionPolicy(bot, "commit");
    const body = await readJsonBody(req);
    const now = new Date().toISOString();
    if (!commitPolicy.allowed) {
      sendJson(res, 403, { error: commitPolicy.reason ?? `${bot.name} is not allowed to send externally.` });
      return;
    }
    // The human may edit the text while queueing; whatever gets approved later
    // is exactly this final body, locked by contentHash — never a fresh model run.
    const finalBody = (typeof body.body === "string" ? body.body : draftCard.body).trim();
    if (!finalBody) {
      sendJson(res, 400, { error: "Draft body is required." });
      return;
    }
    // One open binding per draft: a second single-use grant for the same text
    // would let a stale approval window survive a fresh, differently-worded one.
    const receipts = store.listApprovalReceipts();
    for (const entry of store.getTimeline(missionId)) {
      if (entry.kind !== "card" || entry.payload.kind !== "approval") continue;
      const openApproval = entry.payload;
      if (openApproval.target !== cardId) continue;
      if (openApproval.decision || receipts.some((r) => r.requestId === openApproval.requestId)) continue;
      if (openApproval.expiresAt && Date.parse(openApproval.expiresAt) < Date.now()) {
        const staleBinding = store.getIdempotent<PendingDraftRecord>(`pending_draft:${openApproval.requestId}`);
        if (staleBinding && staleBinding.consumedAt === undefined) {
          store.setIdempotent(`pending_draft:${openApproval.requestId}`, { ...staleBinding, consumedAt: now });
        }
        continue;
      }
      const binding = store.getIdempotent<PendingDraftRecord>(`pending_draft:${openApproval.requestId}`);
      if (binding && binding.consumedAt === undefined) {
        sendJson(res, 409, {
          error: "This draft already has an open send approval. Decide it (or let it expire) before queueing again.",
          code: "DRAFT_ALREADY_QUEUED",
        });
        return;
      }
    }
    const draftPayload: PendingDraftPayload = {
      cardId,
      channel: draftCard.channel,
      recipient: draftCard.recipient,
      subject: draftCard.subject,
      body: finalBody,
    };
    const contentHash = draftContentHash(draftPayload);
    const approvalCard: Card = {
      id: `c-${randomUUID().slice(0, 8)}`,
      missionId,
      botId: bot.id,
      kind: "approval",
      tier: "commit",
      title: `Send draft prepared by ${bot.name}`,
      reason:
        typeof body.body === "string"
          ? `Updated text (${finalBody.length} chars) ready to send once.`
          : "Draft ready to send once.",
      target: cardId,
      requestId: `req-${randomUUID().slice(0, 8)}`,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      contentHash,
      draftPreview: finalBody.length > MAX_DRAFT_PREVIEW ? `${finalBody.slice(0, MAX_DRAFT_PREVIEW)}…` : finalBody,
      initiator: "person",
      vaultRef:
        bot.vault.driver === "1password" && bot.vault.allowedVaults?.[0]
          ? { driver: "1password", vault: bot.vault.allowedVaults[0], item: "mail-sender" }
          : undefined,
      createdAt: now,
    };
    store.appendCard(approvalCard);
    store.setIdempotent(`pending_draft:${approvalCard.requestId}`, {
      ...draftPayload,
      contentHash,
      createdAt: now,
    });
    store.upsertMission({ ...mission, status: "waiting_approval", updatedAt: now });
    broadcastEvent("card.appended", { missionId, card: approvalCard });
    sendJson(res, 201, { ok: true, contentHash, approvalCard });
    return;
  }

  const rolloverMatch = pathname.match(/^\/api\/missions\/([^/]+)\/rollover$/);
  if (rolloverMatch) {
    const missionId = decodeURIComponent(rolloverMatch[1]);
    const mission = store.getMission(missionId);
    if (!mission) {
      sendJson(res, 404, { error: `Unknown mission: ${missionId}` });
      return;
    }
    const bot = store.getBot(mission.botId);
    if (!bot) {
      sendJson(res, 404, { error: `Unknown bot: ${mission.botId}` });
      return;
    }
    if (!bot.t3Project) {
      sendJson(res, 400, { error: `${bot.name} has no T3 Code project configured.` });
      return;
    }
    const result = await rolloverMission(mission, bot, { reason: "manual" });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  const missionMessageMatch = pathname.match(/^\/api\/missions\/([^/]+)\/messages$/);
  if (missionMessageMatch) {
    const missionId = decodeURIComponent(missionMessageMatch[1]);
    const mission = store.getMission(missionId);
    if (!mission) {
      sendJson(res, 404, { error: `Unknown mission: ${missionId}` });
      return;
    }
    const bot = store.getBot(mission.botId);
    const body = await readJsonBody(req);
    const { attachments, promptSuffix } = resolveMessageAttachments(body.attachments);
    const rawText = typeof body.text === "string" ? body.text.trim() : "";
    if (!rawText && attachments.length === 0) {
      sendJson(res, 400, { error: "Message text or attachment is required." });
      return;
    }
    const text = rawText || `Attached ${attachments.length === 1 ? attachments[0].name : `${attachments.length} files`}`;
    const outboundText = `${text}${promptSuffix}`;
    const now = new Date().toISOString();
    let mode: "live" | "preview" = "preview";
    let rolledOver = false;
    let rolloverReason: RolloverReason | undefined;
    let activeMission = mission;
    let rateLimitDeadEnd: RateLimitDeadEnd | null = null;

    // Exactly one automatic fallback switch per rate limit: a fresh thread on
    // bot.fallbackModel with a compact handoff, the old thread settled like any
    // rollover — and never a second attempt or a retry loop.
    const switchToFallbackAfterRateLimit = async (): Promise<void> => {
      const fallback = usableFallbackModel(bot);
      if (!fallback || !bot?.t3Project) {
        rateLimitDeadEnd = "no_fallback";
        return;
      }
      if (threadOnFallback(mission.t3ThreadId)) {
        rateLimitDeadEnd = "already_on_fallback";
        return;
      }
      try {
        const result = await rolloverMission(mission, bot, {
          reason: "rate_limit",
          userMessage: outboundText,
          model: fallback,
        });
        activeMission = result.mission;
        rolledOver = true;
        rolloverReason = "rate_limit";
      } catch {
        rateLimitDeadEnd = "fallback_failed";
      }
    };

    const sendOrFallback = async (threadId: string): Promise<void> => {
      // When the native T3 MCP attachment bridge is configured, send real T3 attachments
      // without the local-disk `[Attached file ... is saved at: ...]` prompt suffix.
      const useNativeAttachments =
        attachments.length > 0 && hasMcpToken && typeof adapter.sendAttachmentsToThread === "function";
      const baseOutbound = useNativeAttachments ? text : outboundText;
      // Re-sync standing bot memory once whenever the user edits/adds/deletes it.
      let payload = baseOutbound;
      let nextMemHash: string | undefined;
      const memKey = `mem-hash:${mission.id}:${threadId}`;
      if (bot) {
        const memEntries = store.listBotMemory(bot.id);
        const memHash = computeMemoryHash(memEntries);
        const prev = store.getIdempotent<{ hash?: string }>(memKey);
        if (!prev || prev.hash !== memHash) {
          if (memEntries.length > 0 || prev) {
            const rules =
              memEntries.length > 0
                ? memEntries.map((m) => `- ${m.text.replace(/\s+/g, " ").trim()}`).join("\n")
                : "(all previous standing memory rules were cleared by the user)";
            payload = `[Updated standing memory for ${bot.name} — apply going forward]\n${rules}\n[/Updated standing memory]\n\n${baseOutbound}`;
          }
          nextMemHash = memHash;
        }
      }
      try {
        if (useNativeAttachments && adapter.sendAttachmentsToThread) {
          const uploads = await Promise.all(
            attachments.map(async (att) => {
              const filePath = path.resolve(UPLOADS_DIR, att.id);
              if (!filePath.startsWith(`${UPLOADS_DIR}${path.sep}`)) {
                throw new T3AdapterError("INVALID_JSON", "Invalid attachment path.");
              }
              const bytes = await readFile(filePath);
              return {
                type: (att.mimeType.startsWith("image/") ? "image" : "file") as "image" | "file",
                name: att.name,
                mimeType: att.mimeType,
                bytes: new Uint8Array(bytes),
              };
            }),
          );
          await adapter.sendAttachmentsToThread(threadId, payload, uploads);
        } else {
          await adapter.sendToThread(threadId, payload);
        }
        if (nextMemHash !== undefined) {
          store.setIdempotent(memKey, { hash: nextMemHash });
        }
        activeMission = { ...mission, status: "working", updatedAt: now };
        store.upsertMission(activeMission);
      } catch (err) {
        if (err instanceof Error && isThreadNotFoundError(err) && bot && bot.t3Project) {
          const result = await rolloverMission(mission, bot, {
            reason: "thread_not_found",
            userMessage: outboundText,
          });
          activeMission = result.mission;
          rolledOver = true;
          rolloverReason = "thread_not_found";
          return;
        }
        if (!(err instanceof Error) || !isRateLimitError(err)) throw err;
        await switchToFallbackAfterRateLimit();
      }
    };

    if (mission.t3ThreadId && bot && bot.t3Project) {
      const timeline = store.getTimeline(mission.id);
      const currentHash = computeRuntimeConfigHash(bot, RUNTIME_REVISION);
      const check = shouldAutoRollover(mission, timeline, currentHash, {
        messageLimit: ROLLOVER_MESSAGE_LIMIT,
        charLimit: ROLLOVER_CHAR_LIMIT,
      });
      if (check.rollover && check.reason) {
        try {
          const result = await rolloverMission(mission, bot, {
            reason: check.reason,
            userMessage: outboundText,
          });
          activeMission = result.mission;
          rolledOver = true;
          rolloverReason = check.reason;
        } catch (err) {
          if (!(err instanceof Error) || !isRateLimitError(err)) throw err;
          // rolloverMission already spent its one fallback switch on the thread
          // start; classify the dead end instead of starting yet another thread.
          rateLimitDeadEnd = threadOnFallback(mission.t3ThreadId)
            ? "already_on_fallback"
            : usableFallbackModel(bot)
              ? "fallback_failed"
              : "no_fallback";
        }
      } else {
        await sendOrFallback(mission.t3ThreadId);
      }
      mode = "live";
    } else if (mission.t3ThreadId) {
      await sendOrFallback(mission.t3ThreadId);
      mode = "live";
    } else {
      activeMission = { ...mission, updatedAt: now };
      store.upsertMission(activeMission);
    }

    if (rateLimitDeadEnd) {
      noteRateLimitDeadEnd(mission, rateLimitDeadEnd, now);
      sendJson(res, 502, { error: rateLimitDeadEndText(rateLimitDeadEnd), code: "RATE_LIMIT_BLOCKED" });
      return;
    }
    const entry = store.appendMessage(mission.id, mission.botId, {
      sender: "user",
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      createdAt: now,
    });
    broadcastEvent("timeline.appended", { missionId: mission.id, entry });
    sendJson(res, 201, {
      ok: true,
      mode,
      rolledOver,
      ...(rolloverReason ? { rolloverReason } : {}),
      message: entry,
      mission: activeMission,
    });
    return;
  }

  sendJson(res, 404, { error: "API route not found" });
}

type PendingSettleEntry = { attempts: number; nextAt: number; missionId: string };

function readPendingSettles(): Record<string, PendingSettleEntry> {
  const stored = store.getIdempotent<unknown>(PENDING_SETTLE_KEY);
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  return stored as Record<string, PendingSettleEntry>;
}

function writePendingSettles(map: Record<string, PendingSettleEntry>): void {
  store.setIdempotent(PENDING_SETTLE_KEY, map);
}

let drainingSettles = false;

async function settleOldThread(threadId: string, missionId: string): Promise<boolean> {
  if (!adapter.settleThread) return false;
  const pending = readPendingSettles();
  try {
    await adapter.settleThread(threadId);
    if (threadId in pending) {
      delete pending[threadId];
      writePendingSettles(pending);
    }
    return true;
  } catch (err) {
    const prevAttempts = pending[threadId]?.attempts ?? 0;
    const attempts = prevAttempts + 1;
    const reason = err instanceof Error ? err.message : String(err);
    if (attempts >= MAX_SETTLE_ATTEMPTS) {
      delete pending[threadId];
      console.warn(
        `t3bot: giving up settling old thread ${threadId} (mission ${missionId}) after ${attempts} attempts: ${reason}`,
      );
    } else {
      pending[threadId] = {
        attempts,
        nextAt: Date.now() + SETTLE_RETRY_BASE_MS * attempts,
        missionId,
      };
      console.warn(
        `t3bot: failed to settle old thread ${threadId} (mission ${missionId}, attempt ${attempts}/${MAX_SETTLE_ATTEMPTS}), will retry: ${reason}`,
      );
    }
    writePendingSettles(pending);
    return false;
  }
}

async function drainPendingSettles(onlyMissionId?: string, excludeThreadId?: string): Promise<void> {
  if (drainingSettles || !adapter.settleThread) return;
  const pending = readPendingSettles();
  const now = Date.now();
  const due = Object.entries(pending).filter(
    ([threadId, entry]) =>
      threadId !== excludeThreadId &&
      (onlyMissionId ? entry.missionId === onlyMissionId : entry.nextAt <= now),
  );
  if (due.length === 0) return;
  drainingSettles = true;
  try {
    for (const [threadId, entry] of due) {
      await settleOldThread(threadId, entry.missionId);
    }
  } finally {
    drainingSettles = false;
  }
}

/** A fallback is usable only when it is fully named and differs from the primary model. */
function usableFallbackModel(bot: BotProfile | undefined): ModelPreference | null {
  const fallback = bot?.fallbackModel;
  if (!fallback?.provider || !fallback?.model) return null;
  if (bot?.model?.provider === fallback.provider && bot?.model?.model === fallback.model) return null;
  return fallback;
}

function sameModelPreference(a: ModelPreference | undefined, b: ModelPreference | undefined): boolean {
  return a?.provider === b?.provider && a?.model === b?.model;
}

/** True when a thread is marked as already running the bot's fallback model. */
function threadOnFallback(threadId: string | undefined | null): boolean {
  if (!threadId) return false;
  return store.getIdempotent<{ fallback?: boolean }>(`thread-model:${threadId}`)?.fallback === true;
}

interface ThreadStartOutcome {
  threadId: string;
  /** The model the new thread runs; undefined when T3 Code picked its own default. */
  model?: ModelPreference;
  /** True when a rate limit on the first attempt switched to bot.fallbackModel. */
  usedFallback: boolean;
}

/**
 * Starts a T3 thread for a bot and, when the start hits a rate limit, switches
 * exactly once to bot.fallbackModel — marking the new thread so a later rate
 * limit on it stops instead of churning into yet another fallback thread.
 */
async function startThreadWithFallback(
  bot: BotProfile,
  prompt: string,
  options: { model?: ModelPreference; title?: string } = {},
): Promise<ThreadStartOutcome> {
  const title = options.title ?? `${bot.name.trim() || bot.id} Chat`;
  try {
    const started = await adapter.startThread(bot.t3Project!, prompt, options.model, title);
    return { ...started, model: options.model, usedFallback: false };
  } catch (err) {
    if (!(err instanceof Error) || !isRateLimitError(err)) throw err;
    const fallback = usableFallbackModel(bot);
    // Exactly one switch: never when the requested model already is the fallback.
    if (!fallback || sameModelPreference(options.model, fallback)) throw err;
    const started = await adapter.startThread(bot.t3Project!, prompt, fallback, title);
    store.setIdempotent(`thread-model:${started.threadId}`, { fallback: true });
    return { ...started, model: fallback, usedFallback: true };
  }
}

type RateLimitDeadEnd = "no_fallback" | "already_on_fallback" | "fallback_failed";

/** The one clean sentence for every way a rate limit cannot be recovered; carries no secrets. */
function rateLimitDeadEndText(outcome: RateLimitDeadEnd): string {
  if (outcome === "no_fallback") {
    return "Rate limit hit and no usable fallback model is configured. Set a fallbackModel on the bot or retry later. Message was not delivered and remains in the composer.";
  }
  if (outcome === "already_on_fallback") {
    return "Rate limit hit on the fallback model too. Message was not delivered and remains in the composer. Retry later.";
  }
  return "Rate limit hit and the fallback model could not be started. Message was not delivered and remains in the composer. Retry later.";
}

/**
 * Stops a rate-limited dispatch cleanly: a clear secret-free system note that
 * says the message was not delivered and still sits in the composer, an error
 * status, and no retry.
 */
function noteRateLimitDeadEnd(mission: Mission, outcome: RateLimitDeadEnd, now: string): Mission {
  const updated: Mission = { ...mission, status: "error", updatedAt: now };
  store.upsertMission(updated);
  const entry = store.appendMessage(mission.id, mission.botId, {
    sender: "system",
    text: rateLimitDeadEndText(outcome),
    createdAt: now,
  });
  broadcastEvent("timeline.appended", { missionId: mission.id, entry });
  broadcastEvent("mission.updated", { mission: updated });
  return updated;
}

async function rolloverMission(
  mission: Mission,
  bot: BotProfile,
  options: { reason: RolloverReason; userMessage?: string; model?: ModelPreference },
): Promise<{ mission: Mission; previousThreadId: string | null; settledOldThread: boolean }> {
  const now = new Date().toISOString();
  const oldThreadId = mission.t3ThreadId ?? null;
  const timeline = store.getTimeline(mission.id);
  const memory = store.listBotMemory(bot.id);
  const handoffPrompt = buildHandoffPrompt({
    bot,
    mission,
    timeline,
    memory,
    reason: options.reason,
    userMessage: options.userMessage,
  });
  // A length rollover from a fallback-marked thread stays on the fallback model —
  // the primary was already rate-limited. A config change may freely return to
  // the primary, because the user may have just switched models on purpose.
  const stayingOnFallback =
    oldThreadId !== null &&
    (options.reason === "message_limit" || options.reason === "char_limit") &&
    threadOnFallback(oldThreadId);
  const fallback = usableFallbackModel(bot);
  const model = options.model ?? (stayingOnFallback && fallback ? fallback : bot.model);
  const started = await startThreadWithFallback(bot, handoffPrompt, { model });
  store.setIdempotent(`mem-hash:${mission.id}:${started.threadId}`, { hash: computeMemoryHash(memory) });
  if (!started.usedFallback && sameModelPreference(model, fallback)) {
    // Remember that this thread runs the fallback, so a later rate limit on it
    // stops instead of churning into yet another fallback thread.
    store.setIdempotent(`thread-model:${started.threadId}`, { fallback: true });
  }
  let settledOldThread = false;
  if (oldThreadId && options.reason !== "thread_not_found" && adapter.settleThread) {
    settledOldThread = await settleOldThread(oldThreadId, mission.id);
  }
  await drainPendingSettles(mission.id, oldThreadId ?? undefined);
  const previousThreadIds = [...(mission.previousThreadIds ?? [])];
  if (oldThreadId && !previousThreadIds.includes(oldThreadId)) {
    previousThreadIds.push(oldThreadId);
  }
  const updated: Mission = {
    ...mission,
    t3ThreadId: started.threadId,
    previousThreadIds: previousThreadIds.length > 0 ? previousThreadIds : undefined,
    threadConfigHash: computeRuntimeConfigHash(bot, RUNTIME_REVISION),
    status: "working",
    updatedAt: now,
  };
  store.upsertMission(updated);
  const reasonLabel =
    options.reason === "config_changed"
      ? "config updated"
      : options.reason === "message_limit"
        ? "thread length limit"
        : options.reason === "char_limit"
          ? "context size limit"
          : options.reason === "rate_limit"
            ? "rate limit"
            : options.reason === "thread_not_found"
              ? "previous thread not found"
              : "manual refresh";
  let markerText =
    !oldThreadId || options.reason === "thread_not_found"
      ? `Context moved to a fresh thread (${reasonLabel}).`
      : settledOldThread
        ? `Context moved to a fresh thread (${reasonLabel}) — previous thread settled.`
        : `Context moved to a fresh thread (${reasonLabel}) — settling previous thread failed, retrying automatically.`;
  const switchedModel = started.usedFallback
    ? started.model
    : options.reason === "rate_limit" && options.model
      ? options.model
      : undefined;
  if (switchedModel?.provider && switchedModel?.model) {
    markerText = rateLimitSwitchNote(switchedModel.provider, switchedModel.model);
  }
  const marker = store.appendMessage(mission.id, bot.id, {
    sender: "system",
    text: markerText,
    createdAt: now,
  });
  broadcastEvent("timeline.appended", { missionId: mission.id, entry: marker });
  broadcastEvent("mission.updated", { mission: updated });
  return { mission: updated, previousThreadId: oldThreadId, settledOldThread };
}

function syncThreadPending(threadId: string, pending: { id: string; kind?: string } | null | undefined): void {
  const mission = store.findMissionByThreadId(threadId);
  if (!mission) return;
  void syncMissionFromT3(mission);
  if (pending === undefined) return;
  const nextStatus = pending
    ? pending.kind === "user_input"
      ? "waiting_input"
      : "waiting_approval"
    : mission.status === "waiting_approval" || mission.status === "waiting_input"
      ? "working"
      : mission.status;
  if (nextStatus === mission.status) return;
  const updated: Mission = { ...mission, status: nextStatus, updatedAt: new Date().toISOString() };
  store.upsertMission(updated);
  broadcastEvent("mission.updated", { mission: updated });
}

async function runRoutineCheck(routine: RoutineDefinition) {
  const prev = routineStore.getState(routine.id);
  const evalResult = await evaluateRoutine(routine, prev);
  routineStore.saveState(routine.id, evalResult.nextState);
  let dispatchedMission: Mission | undefined;
  if (evalResult.triggered) {
    const bot = store.listBots().find((b) => b.id === routine.botId);
    if (bot && checkActionPolicy(bot, "read").allowed) {
      const now = new Date().toISOString();
      const missionId = `m-${randomUUID().slice(0, 8)}`;
      const prompt = `[Routine: ${routine.name} — ${evalResult.reason}]\n${routine.prompt}`;
      let t3ThreadId: string | undefined;
      if (bot.t3Project) {
        const started = await startThreadWithFallback(
          bot,
          `You are acting as ${bot.name} (${bot.role}) inside t3bot.\n\n${prompt}`,
          { model: bot.model },
        );
        t3ThreadId = started.threadId;
      }
      dispatchedMission = {
        id: missionId,
        botId: bot.id,
        title: `${routine.name}`,
        status: t3ThreadId ? "working" : "idle",
        t3ThreadId,
        createdAt: now,
        updatedAt: now,
      };
      store.upsertMission(dispatchedMission);
      store.appendMessage(missionId, bot.id, { sender: "system", text: prompt, createdAt: now });
      broadcastEvent("mission.updated", { mission: dispatchedMission });
    }
  }
  broadcastEvent("routine.updated", { routineId: routine.id, triggered: evalResult.triggered });
  return { evaluation: evalResult, mission: dispatchedMission };
}

function startLiveEventSync(controller: AbortController): void {
  if (!hasWsToken || !adapter.subscribeEvents) return;
  adapter
    .subscribeEvents((event: T3ShellEvent) => {
      if (event.type === "connected") {
        cachedLiveEventStatus = "connected";
        broadcastEvent("stream.status", { stream: cachedLiveEventStatus });
        return;
      }
      if (event.type === "reconnecting") {
        cachedLiveEventStatus = "reconnecting";
        broadcastEvent("stream.status", { stream: cachedLiveEventStatus });
        return;
      }
      if (event.type === "snapshot") {
        cachedLiveEventStatus = "connected";
        for (const t of event.threads) {
          syncThreadPending(t.id, t.pendingRuntimeRequest);
        }
        broadcastEvent("t3.event", { type: "snapshot", threadCount: event.threads.length });
        return;
      }
      if (event.type === "change") {
        cachedLiveEventStatus = "connected";
        if (event.threadId) syncThreadPending(event.threadId, event.pending);
        broadcastEvent("t3.event", { type: "change", kind: event.kind, threadId: event.threadId });
      }
    }, controller.signal)
    .catch(() => {
      cachedLiveEventStatus = "reconnecting";
      broadcastEvent("stream.status", { stream: cachedLiveEventStatus });
    });
}

async function main(): Promise<void> {
  const bots = await loadBotsIntoStore(BOTS_DIR);
  if (!NO_SEED) seedSampleDataIfEmpty(store);
  recoverOnStartup();

  const abortController = new AbortController();
  startLiveEventSync(abortController);
  // Warm snapshot cache before accepting traffic so first UI paint is instant.
  await fetchLiveSnapshot();

  const seenPendingBotActions = new Set(store.listPendingBotActions("pending").map((a) => a.requestId));

  // Keep live T3 replies and MCP-emitted bot-action approval cards flowing.
  const pollTimer = setInterval(() => {
    for (const mission of store.listMissions()) {
      if (mission.t3ThreadId && (mission.status === "working" || mission.status === "waiting_input" || mission.status === "waiting_approval")) {
        void syncMissionFromT3(mission);
      }
    }
    for (const pending of store.listPendingBotActions("pending")) {
      if (seenPendingBotActions.has(pending.requestId)) continue;
      seenPendingBotActions.add(pending.requestId);
      broadcastEvent("card.appended", { missionId: pending.missionId, requestId: pending.requestId });
    }
    void drainPendingSettles();
  }, 4_000);
  pollTimer.unref();

  // Deterministic heartbeat for enabled routines (LLM wakes only on transition).
  const routineTimer = setInterval(() => {
    for (const routine of routineStore.list()) {
      if (!routine.enabled) continue;
      void runRoutineCheck(routine).catch(() => {});
    }
  }, 60_000);
  routineTimer.unref();

  const server = createServer(async (req, res) => {
    try {
      const hostHeader = req.headers.host;
      const forwardedProto = trustedForwardedProto(req);
      if (!isAllowedHost(hostHeader, PORT, EXTRA_ALLOWED_HOSTS, { forwardedProto })) {
        sendJson(res, 403, { error: "Host header rejected.", code: "HOST_FORBIDDEN" });
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, hostHeader, { forwardedProto })) {
        sendJson(res, 403, { error: "Origin header rejected.", code: "ORIGIN_FORBIDDEN" });
        return;
      }
      const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
      if (url.pathname.startsWith("/api/")) {
        await handleApi(req, res, url.pathname);
        return;
      }
      await serveStatic(req, url.pathname, res);
    } catch (err) {
      if (err instanceof PolicyError) {
        sendJson(res, 403, { error: err.message, code: "POLICY_DENIED" });
        return;
      }
      if (err instanceof NotesError) {
        const status =
          err.code === "NOT_FOUND"
            ? 404
            : err.code === "SYMLINK_FORBIDDEN"
              ? 403
              : err.code === "TOO_LARGE"
                ? 413
                : 400;
        sendJson(res, status, { error: err.message, code: err.code });
        return;
      }
      if (
        err instanceof BotProfileValidationError ||
        err instanceof RoutineValidationError ||
        err instanceof RoutineUrlError
      ) {
        sendJson(res, 400, { error: err.message, code: "VALIDATION_ERROR" });
        return;
      }
      if (err instanceof T3AdapterError) {
        const status =
          err.code === "BODY_TOO_LARGE"
            ? 413
            : err.code === "USER_APPROVAL_REQUIRED" || err.code === "INVALID_JSON"
              ? 400
              : 502;
        sendJson(res, status, { error: err.message, code: err.code });
        return;
      }
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : "Internal server error",
      });
    }
  });

  const shutdown = () => {
    abortController.abort();
    for (const client of sseClients) client.end();
    sseClients.clear();
    server.close(() => {
      routineStore.close();
      store.close();
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  server.listen(PORT, HOST, () => {
    console.log(
      `t3bot listening on http://${HOST}:${PORT} (${bots.length} bots, db=${DB_PATH}, stream=${cachedLiveEventStatus})`,
    );
    if (REQUIRE_PAIRING) {
      console.log(`t3bot pairing token (one-time): ${auth.ensurePairingToken()}`);
    }
  });
}

await main();
