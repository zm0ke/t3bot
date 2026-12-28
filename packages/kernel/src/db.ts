/**
 * SQLite-backed persistence for the t3bot kernel (Node 22 built-ins only,
 * via `node:sqlite` DatabaseSync).
 *
 * `timeline_items` is one interleaved, chronological stream per mission so
 * messages and cards render in the exact order the bot produced them; `seq`
 * (AUTOINCREMENT) is the single source of ordering truth, `created_at` is
 * informational.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";
import type { ApprovalDecision, BotMemoryEntry, BotProfile, Card, Mission } from "../../contracts/src/index.ts";

export const MEMORY_DB_PATH = ":memory:";

export type TimelineSender = "user" | "bot" | "system";

export interface TimelineAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
}

export interface TimelineMessage {
  id: string;
  missionId: string;
  botId: string;
  sender: TimelineSender;
  text: string;
  attachments?: TimelineAttachment[];
  createdAt: string;
}

export interface NewTimelineMessage {
  sender: TimelineSender;
  text: string;
  attachments?: TimelineAttachment[];
  id?: string;
  createdAt?: string;
}

export type TimelineEntry =
  | { seq: number; kind: "message"; payload: TimelineMessage }
  | { seq: number; kind: "card"; payload: Card };

export interface ApprovalReceipt {
  requestId: string;
  missionId: string | null;
  botId: string | null;
  decision: ApprovalDecision;
  actor: string;
  summary: string;
  vaultLabel: string | null;
  expiresAt: string | null;
  decidedAt: string;
}

export interface ApprovalReceiptInput {
  requestId: string;
  missionId?: string;
  botId?: string;
  decision: ApprovalDecision;
  actor: string;
  summary: string;
  vaultLabel?: string;
  expiresAt?: string;
  decidedAt?: string;
}

export interface GetTimelineOptions {
  afterSeq?: number;
  limit?: number;
}

export type BotActionKind = "create" | "update" | "delete";

export type PendingBotActionStatus = "pending" | "applied" | "denied" | "expired";

export interface PendingBotAction {
  requestId: string;
  cardId: string | null;
  missionId: string;
  requestedByBotId: string;
  action: BotActionKind;
  targetBotId: string;
  profile: BotProfile | null;
  contentHash: string;
  status: PendingBotActionStatus;
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
}

export interface PendingBotActionInput {
  requestId: string;
  cardId?: string | null;
  missionId: string;
  requestedByBotId: string;
  action: BotActionKind;
  targetBotId: string;
  profile?: BotProfile | null;
  expiresAt: string;
  createdAt?: string;
}

export interface ListMissionsOptions {
  botId?: string;
}

const TIMELINE_SENDERS: readonly TimelineSender[] = ["user", "bot", "system"];
const MISSION_STATUSES = ["idle", "working", "waiting_input", "waiting_approval", "error"];
const CARD_KINDS = ["info", "choice", "draft", "approval", "progress", "live_screen", "link"];
const APPROVAL_DECISIONS: readonly ApprovalDecision[] = ["approve_once", "deny"];
const BOT_ACTION_KINDS: readonly BotActionKind[] = ["create", "update", "delete"];
const PENDING_BOT_ACTION_STATUSES: readonly PendingBotActionStatus[] = [
  "pending",
  "applied",
  "denied",
  "expired",
];

const MISSION_COLUMNS =
  "id, bot_id, title, status, t3_thread_id, previous_thread_ids_json, thread_config_hash, t3_workflow_run_id, created_at, updated_at";
const RECEIPT_COLUMNS =
  "request_id, mission_id, bot_id, decision, actor, summary, vault_label, expires_at, decided_at";
const BOT_ACTION_COLUMNS =
  "request_id, card_id, mission_id, requested_by_bot_id, action, target_bot_id, payload_json, content_hash, status, expires_at, created_at, decided_at";
const BOT_MEMORY_COLUMNS = "id, bot_id, text, source, created_at";

const MAX_BOT_MEMORY_CHARS = 500;

interface PendingBotActionRow {
  request_id: string;
  card_id: string | null;
  mission_id: string;
  requested_by_bot_id: string;
  action: string;
  target_bot_id: string;
  payload_json: string | null;
  content_hash: string;
  status: string;
  expires_at: string;
  created_at: string;
  decided_at: string | null;
}

interface MissionRow {
  id: string;
  bot_id: string;
  title: string;
  status: string;
  t3_thread_id: string | null;
  previous_thread_ids_json: string | null;
  thread_config_hash: string | null;
  t3_workflow_run_id: string | null;
  created_at: string;
  updated_at: string;
}

export type SkillStatus = "draft" | "ready";

export interface BotSkill {
  id: string;
  name: string;
  description: string;
  steps: string;
  status: SkillStatus;
  createdAt: string;
  updatedAt: string;
}

interface BotSkillRow {
  id: string;
  name: string;
  description: string;
  steps: string;
  status: string;
  created_at: string;
  updated_at: string;
}

function rowToSkill(row: BotSkillRow): BotSkill {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    steps: row.steps,
    status: row.status === "ready" ? "ready" : "draft",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const BOT_SKILL_COLUMNS = "id, name, description, steps, status, created_at, updated_at";
const SKILL_STATUSES = ["draft", "ready"] as const;

interface BotMemoryRow {
  id: string;
  bot_id: string;
  text: string;
  source: string;
  created_at: string;
}

interface ReceiptRow {
  request_id: string;
  mission_id: string | null;
  bot_id: string | null;
  decision: string;
  actor: string;
  summary: string;
  vault_label: string | null;
  expires_at: string | null;
  decided_at: string;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,
  profile_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  t3_thread_id TEXT,
  previous_thread_ids_json TEXT,
  thread_config_hash TEXT,
  t3_workflow_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_missions_thread_id ON missions (t3_thread_id);
CREATE TABLE IF NOT EXISTS bot_memory (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source = 'user'),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_memory_bot ON bot_memory (bot_id, created_at ASC);
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  steps TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'ready')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS timeline_items (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('message', 'card')),
  mission_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_timeline_items_mission ON timeline_items (mission_id, seq);
CREATE TABLE IF NOT EXISTS approval_receipts (
  request_id TEXT PRIMARY KEY,
  mission_id TEXT,
  bot_id TEXT,
  decision TEXT NOT NULL,
  actor TEXT NOT NULL,
  summary TEXT NOT NULL,
  vault_label TEXT,
  expires_at TEXT,
  decided_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_approval_receipts_mission ON approval_receipts (mission_id);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_bot_actions (
  request_id TEXT PRIMARY KEY,
  card_id TEXT,
  mission_id TEXT NOT NULL,
  requested_by_bot_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete')),
  target_bot_id TEXT NOT NULL,
  payload_json TEXT,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'denied', 'expired')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_pending_bot_actions_status ON pending_bot_actions (status);
`;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

/** Deterministic SHA-256 hash binding an approval card to one exact bot mutation. */
export function computeBotActionHash(
  action: BotActionKind,
  targetBotId: string,
  profile: BotProfile | null,
): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize({ action, targetBotId, profile })))
    .digest("hex");
}

function rowToPendingBotAction(row: PendingBotActionRow): PendingBotAction {
  return {
    requestId: row.request_id,
    cardId: row.card_id ?? null,
    missionId: row.mission_id,
    requestedByBotId: row.requested_by_bot_id,
    action: row.action as BotActionKind,
    targetBotId: row.target_bot_id,
    profile: row.payload_json ? (JSON.parse(row.payload_json) as BotProfile) : null,
    contentHash: row.content_hash,
    status: row.status as PendingBotActionStatus,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function assertOneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new Error(`${field} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function rowToMission(row: MissionRow): Mission {
  let previousThreadIds: string[] | undefined;
  if (row.previous_thread_ids_json) {
    try {
      const parsed = JSON.parse(row.previous_thread_ids_json);
      if (Array.isArray(parsed) && parsed.length > 0) {
        previousThreadIds = parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
      }
    } catch {
      previousThreadIds = undefined;
    }
  }
  return {
    id: row.id,
    botId: row.bot_id,
    title: row.title,
    status: row.status as Mission["status"],
    t3ThreadId: row.t3_thread_id ?? undefined,
    previousThreadIds: previousThreadIds && previousThreadIds.length > 0 ? previousThreadIds : undefined,
    threadConfigHash: row.thread_config_hash ?? undefined,
    t3WorkflowRunId: row.t3_workflow_run_id ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToBotMemory(row: BotMemoryRow): BotMemoryEntry {
  return {
    id: row.id,
    botId: row.bot_id,
    text: row.text,
    source: row.source as "user",
    createdAt: row.created_at,
  };
}

function rowToReceipt(row: ReceiptRow): ApprovalReceipt {
  return {
    requestId: row.request_id,
    missionId: row.mission_id,
    botId: row.bot_id,
    decision: row.decision as ApprovalDecision,
    actor: row.actor,
    summary: row.summary,
    vaultLabel: row.vault_label,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
  };
}

export class T3BotStore {
  private readonly db: DatabaseSync;
  private readonly upsertBotStmt: StatementSync;
  private readonly getBotStmt: StatementSync;
  private readonly listBotsStmt: StatementSync;
  private readonly deleteBotStmt: StatementSync;
  private readonly upsertMissionStmt: StatementSync;
  private readonly getMissionStmt: StatementSync;
  private readonly listMissionsStmt: StatementSync;
  private readonly listMissionsByBotStmt: StatementSync;
  private readonly findMissionByThreadIdStmt: StatementSync;
  private readonly insertTimelineStmt: StatementSync;
  private readonly updateTimelinePayloadStmt: StatementSync;
  private readonly getTimelineByMissionStmt: StatementSync;
  private readonly upsertReceiptStmt: StatementSync;
  private readonly listReceiptsStmt: StatementSync;
  private readonly listReceiptsByMissionStmt: StatementSync;
  private readonly getIdempotentStmt: StatementSync;
  private readonly setIdempotentStmt: StatementSync;
  private readonly insertBotActionStmt: StatementSync;
  private readonly getBotActionStmt: StatementSync;
  private readonly listBotActionsStmt: StatementSync;
  private readonly consumeBotActionStmt: StatementSync;
  private readonly listBotMemoryStmt: StatementSync;
  private readonly insertBotMemoryStmt: StatementSync;
  private readonly deleteBotMemoryStmt: StatementSync;
  private readonly deleteAllBotMemoryStmt: StatementSync;
  private readonly listSkillsStmt: StatementSync;
  private readonly upsertSkillStmt: StatementSync;
  private readonly deleteSkillStmt: StatementSync;
  private closed = false;

  constructor(dbPath: string = MEMORY_DB_PATH) {
    if (dbPath === MEMORY_DB_PATH) {
      this.db = new DatabaseSync(MEMORY_DB_PATH);
    } else {
      const resolved = path.resolve(dbPath);
      mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
      this.db = new DatabaseSync(resolved);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA_SQL);
    const missionCols = new Set(
      (this.db.prepare("PRAGMA table_info(missions)").all() as unknown as Array<{ name: string }>).map(
        (col) => col.name,
      ),
    );
    if (!missionCols.has("previous_thread_ids_json")) {
      this.db.exec("ALTER TABLE missions ADD COLUMN previous_thread_ids_json TEXT;");
    }
    if (!missionCols.has("thread_config_hash")) {
      this.db.exec("ALTER TABLE missions ADD COLUMN thread_config_hash TEXT;");
    }
    const botActionCols = new Set(
      (this.db.prepare("PRAGMA table_info(pending_bot_actions)").all() as unknown as Array<{ name: string }>).map(
        (col) => col.name,
      ),
    );
    if (!botActionCols.has("card_id")) {
      this.db.exec("ALTER TABLE pending_bot_actions ADD COLUMN card_id TEXT;");
    }

    this.upsertBotStmt = this.db.prepare(
      "INSERT INTO bots (id, profile_json, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT (id) DO UPDATE SET profile_json = excluded.profile_json, updated_at = excluded.updated_at",
    );
    this.getBotStmt = this.db.prepare("SELECT profile_json FROM bots WHERE id = ?");
    this.listBotsStmt = this.db.prepare("SELECT profile_json FROM bots ORDER BY id ASC");
    this.deleteBotStmt = this.db.prepare("DELETE FROM bots WHERE id = ?");
    this.upsertMissionStmt = this.db.prepare(
      "INSERT INTO missions (id, bot_id, title, status, t3_thread_id, previous_thread_ids_json, thread_config_hash, t3_workflow_run_id, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (id) DO UPDATE SET bot_id = excluded.bot_id, title = excluded.title, status = excluded.status, " +
        "t3_thread_id = excluded.t3_thread_id, previous_thread_ids_json = excluded.previous_thread_ids_json, " +
        "thread_config_hash = excluded.thread_config_hash, t3_workflow_run_id = excluded.t3_workflow_run_id, " +
        "updated_at = excluded.updated_at",
    );
    this.getMissionStmt = this.db.prepare(`SELECT ${MISSION_COLUMNS} FROM missions WHERE id = ?`);
    this.listMissionsStmt = this.db.prepare(
      `SELECT ${MISSION_COLUMNS} FROM missions ORDER BY created_at DESC, id ASC`,
    );
    this.listMissionsByBotStmt = this.db.prepare(
      `SELECT ${MISSION_COLUMNS} FROM missions WHERE bot_id = ? ORDER BY created_at DESC, id ASC`,
    );
    this.findMissionByThreadIdStmt = this.db.prepare(
      `SELECT ${MISSION_COLUMNS} FROM missions WHERE t3_thread_id = ? ORDER BY created_at DESC, id ASC LIMIT 1`,
    );
    this.insertTimelineStmt = this.db.prepare(
      "INSERT INTO timeline_items (kind, mission_id, bot_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    this.updateTimelinePayloadStmt = this.db.prepare(
      "UPDATE timeline_items SET payload_json = ? WHERE seq = ?",
    );
    this.getTimelineByMissionStmt = this.db.prepare(
      "SELECT seq, payload_json FROM timeline_items WHERE mission_id = ? AND kind = 'message' ORDER BY seq ASC",
    );
    this.upsertReceiptStmt = this.db.prepare(
      `INSERT INTO approval_receipts (${RECEIPT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ` +
        "ON CONFLICT (request_id) DO UPDATE SET mission_id = excluded.mission_id, bot_id = excluded.bot_id, " +
        "decision = excluded.decision, actor = excluded.actor, summary = excluded.summary, " +
        "vault_label = excluded.vault_label, expires_at = excluded.expires_at, decided_at = excluded.decided_at",
    );
    this.listReceiptsStmt = this.db.prepare(
      `SELECT ${RECEIPT_COLUMNS} FROM approval_receipts ORDER BY decided_at DESC, request_id ASC`,
    );
    this.listReceiptsByMissionStmt = this.db.prepare(
      `SELECT ${RECEIPT_COLUMNS} FROM approval_receipts WHERE mission_id = ? ORDER BY decided_at DESC, request_id ASC`,
    );
    this.getIdempotentStmt = this.db.prepare("SELECT result_json FROM idempotency_keys WHERE key = ?");
    this.setIdempotentStmt = this.db.prepare(
      "INSERT INTO idempotency_keys (key, result_json, created_at) VALUES (?, ?, ?) " +
        "ON CONFLICT (key) DO UPDATE SET result_json = excluded.result_json",
    );
    this.insertBotActionStmt = this.db.prepare(
      `INSERT INTO pending_bot_actions (${BOT_ACTION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.getBotActionStmt = this.db.prepare(
      `SELECT ${BOT_ACTION_COLUMNS} FROM pending_bot_actions WHERE request_id = ?`,
    );
    this.listBotActionsStmt = this.db.prepare(
      `SELECT ${BOT_ACTION_COLUMNS} FROM pending_bot_actions WHERE status = ? ORDER BY created_at DESC, request_id ASC`,
    );
    this.consumeBotActionStmt = this.db.prepare(
      "UPDATE pending_bot_actions SET status = ?, decided_at = ? WHERE request_id = ? AND status = 'pending'",
    );
    this.listBotMemoryStmt = this.db.prepare(
      `SELECT ${BOT_MEMORY_COLUMNS} FROM bot_memory WHERE bot_id = ? ORDER BY created_at ASC, id ASC`,
    );
    this.insertBotMemoryStmt = this.db.prepare(
      `INSERT INTO bot_memory (${BOT_MEMORY_COLUMNS}) VALUES (?, ?, ?, ?, ?)`,
    );
    this.deleteBotMemoryStmt = this.db.prepare("DELETE FROM bot_memory WHERE bot_id = ? AND id = ?");
    this.deleteAllBotMemoryStmt = this.db.prepare("DELETE FROM bot_memory WHERE bot_id = ?");
    this.listSkillsStmt = this.db.prepare(
      `SELECT ${BOT_SKILL_COLUMNS} FROM skills ORDER BY updated_at DESC, id ASC`,
    );
    this.upsertSkillStmt = this.db.prepare(
      `INSERT INTO skills (${BOT_SKILL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?) ` +
        "ON CONFLICT (id) DO UPDATE SET name = excluded.name, description = excluded.description, " +
        "steps = excluded.steps, status = excluded.status, updated_at = excluded.updated_at",
    );
    this.deleteSkillStmt = this.db.prepare("DELETE FROM skills WHERE id = ?");
  }

  upsertBot(bot: BotProfile): void {
    if (!isRecord(bot) || typeof bot.id !== "string" || bot.id.length === 0) {
      throw new Error("upsertBot: bot.id must be a non-empty string");
    }
    this.upsertBotStmt.run(bot.id, JSON.stringify(bot), new Date().toISOString());
  }

  getBot(id: string): BotProfile | undefined {
    assertNonEmptyString(id, "getBot: id");
    const row = this.getBotStmt.get(id) as unknown as { profile_json: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.profile_json) as BotProfile);
  }

  listBots(): BotProfile[] {
    const rows = this.listBotsStmt.all() as unknown as Array<{ profile_json: string }>;
    return rows.map((row) => JSON.parse(row.profile_json) as BotProfile);
  }

  deleteBot(id: string): boolean {
    assertNonEmptyString(id, "deleteBot: id");
    const info = this.deleteBotStmt.run(id);
    if (Number(info.changes ?? 0) > 0) {
      this.deleteAllBotMemoryStmt.run(id);
      return true;
    }
    return false;
  }

  upsertMission(mission: Mission): void {
    if (!isRecord(mission)) throw new Error("upsertMission: expected a mission object");
    assertNonEmptyString(mission.id, "upsertMission: mission.id");
    assertNonEmptyString(mission.botId, "upsertMission: mission.botId");
    assertNonEmptyString(mission.title, "upsertMission: mission.title");
    assertOneOf(mission.status, MISSION_STATUSES, "upsertMission: mission.status");
    assertNonEmptyString(mission.createdAt, "upsertMission: mission.createdAt");
    assertNonEmptyString(mission.updatedAt, "upsertMission: mission.updatedAt");
    const previousJson =
      Array.isArray(mission.previousThreadIds) && mission.previousThreadIds.length > 0
        ? JSON.stringify(mission.previousThreadIds)
        : null;
    this.upsertMissionStmt.run(
      mission.id,
      mission.botId,
      mission.title,
      mission.status,
      mission.t3ThreadId ?? null,
      previousJson,
      mission.threadConfigHash ?? null,
      mission.t3WorkflowRunId ?? null,
      mission.createdAt,
      mission.updatedAt,
    );
  }

  getMission(id: string): Mission | undefined {
    assertNonEmptyString(id, "getMission: id");
    const row = this.getMissionStmt.get(id) as unknown as MissionRow | undefined;
    return row === undefined ? undefined : rowToMission(row);
  }

  listMissions(options?: ListMissionsOptions): Mission[] {
    const botId = options?.botId;
    const rows =
      typeof botId === "string" && botId.length > 0
        ? (this.listMissionsByBotStmt.all(botId) as unknown as MissionRow[])
        : (this.listMissionsStmt.all() as unknown as MissionRow[]);
    return rows.map(rowToMission);
  }

  findMissionByThreadId(threadId: string): Mission | undefined {
    assertNonEmptyString(threadId, "findMissionByThreadId: threadId");
    const row = this.findMissionByThreadIdStmt.get(threadId) as unknown as MissionRow | undefined;
    return row === undefined ? undefined : rowToMission(row);
  }

  appendMessage(missionId: string, botId: string, message: NewTimelineMessage): TimelineMessage {
    assertNonEmptyString(missionId, "appendMessage: missionId");
    assertNonEmptyString(botId, "appendMessage: botId");
    if (!isRecord(message)) throw new Error("appendMessage: expected a message object");
    const sender = assertOneOf(message.sender, TIMELINE_SENDERS, "appendMessage: message.sender");
    if (typeof message.text !== "string" || message.text.trim().length === 0) {
      throw new Error("appendMessage: message.text must be a non-empty string");
    }
    const payload: TimelineMessage = {
      id: typeof message.id === "string" && message.id.length > 0 ? message.id : `msg-${randomUUID().slice(0, 8)}`,
      missionId,
      botId,
      sender,
      text: message.text,
      ...(Array.isArray(message.attachments) && message.attachments.length > 0
        ? { attachments: message.attachments }
        : {}),
      createdAt:
        typeof message.createdAt === "string" && message.createdAt.length > 0
          ? message.createdAt
          : new Date().toISOString(),
    };
    this.insertTimelineStmt.run("message", missionId, botId, JSON.stringify(payload), payload.createdAt);
    return payload;
  }

  updateMessageText(
    missionId: string,
    messageId: string,
    text: string,
    updatedAt?: string,
  ): TimelineMessage | undefined {
    assertNonEmptyString(missionId, "updateMessageText: missionId");
    assertNonEmptyString(messageId, "updateMessageText: messageId");
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new Error("updateMessageText: text must be a non-empty string");
    }
    const rows = this.getTimelineByMissionStmt.all(missionId) as unknown as Array<{
      seq: number;
      payload_json: string;
    }>;
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as TimelineMessage;
      if (payload.id !== messageId) continue;
      const next: TimelineMessage = {
        ...payload,
        text,
        createdAt: typeof updatedAt === "string" && updatedAt.length > 0 ? updatedAt : payload.createdAt,
      };
      this.updateTimelinePayloadStmt.run(JSON.stringify(next), row.seq);
      return next;
    }
    return undefined;
  }

  appendCard(card: Card): Card {
    if (!isRecord(card)) throw new Error("appendCard: expected a card object");
    assertNonEmptyString(card.missionId, "appendCard: card.missionId");
    assertNonEmptyString(card.botId, "appendCard: card.botId");
    assertNonEmptyString(card.id, "appendCard: card.id");
    assertNonEmptyString(card.title, "appendCard: card.title");
    assertOneOf(card.kind, CARD_KINDS, "appendCard: card.kind");
    if (card.kind === "approval" && typeof card.requestId === "string" && card.requestId.length > 0) {
      const existingRows = this.db
        .prepare("SELECT payload_json FROM timeline_items WHERE kind = 'card'")
        .all() as unknown as Array<{ payload_json: string }>;
      for (const row of existingRows) {
        try {
          const prev = JSON.parse(row.payload_json) as { kind?: string; requestId?: string };
          if (prev.kind === "approval" && prev.requestId === card.requestId) {
            throw new Error(`appendCard: duplicate approval requestId '${card.requestId}'`);
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("appendCard: duplicate approval")) throw err;
        }
      }
    }
    const createdAt = assertNonEmptyString(card.createdAt, "appendCard: card.createdAt");
    this.insertTimelineStmt.run("card", card.missionId, card.botId, JSON.stringify(card), createdAt);
    return card;
  }

  getTimeline(missionId: string, options?: GetTimelineOptions): TimelineEntry[] {
    assertNonEmptyString(missionId, "getTimeline: missionId");
    let sql = "SELECT seq, kind, payload_json FROM timeline_items WHERE mission_id = ?";
    const params: Array<string | number> = [missionId];
    if (options !== undefined && typeof options.afterSeq === "number" && Number.isFinite(options.afterSeq)) {
      sql += " AND seq > ?";
      params.push(options.afterSeq);
    }
    sql += " ORDER BY seq ASC";
    const rows = this.db.prepare(sql).all(...params) as unknown as Array<{
      seq: number;
      kind: string;
      payload_json: string;
    }>;
    const entries: TimelineEntry[] = [];
    for (const row of rows) {
      const payload: unknown = JSON.parse(row.payload_json);
      if (row.kind === "message") {
        if (!isRecord(payload) || typeof payload.sender !== "string" || typeof payload.text !== "string") {
          throw new Error(`getTimeline: corrupt message payload at seq ${row.seq}`);
        }
        entries.push({ seq: row.seq, kind: "message", payload: payload as unknown as TimelineMessage });
      } else if (row.kind === "card") {
        if (!isRecord(payload) || !CARD_KINDS.includes(String(payload.kind))) {
          throw new Error(`getTimeline: corrupt card payload at seq ${row.seq}`);
        }
        entries.push({ seq: row.seq, kind: "card", payload: payload as unknown as Card });
      } else {
        throw new Error(`getTimeline: unknown timeline kind '${row.kind}' at seq ${row.seq}`);
      }
    }
    if (options !== undefined && typeof options.limit === "number" && Number.isFinite(options.limit)) {
      return entries.slice(0, Math.max(0, options.limit));
    }
    return entries;
  }

  recordApprovalReceipt(input: ApprovalReceiptInput): ApprovalReceipt {
    if (!isRecord(input)) throw new Error("recordApprovalReceipt: expected a receipt object");
    const requestId = assertNonEmptyString(input.requestId, "recordApprovalReceipt: requestId");
    const decision = assertOneOf(input.decision, APPROVAL_DECISIONS, "recordApprovalReceipt: decision");
    const actor = assertNonEmptyString(input.actor, "recordApprovalReceipt: actor");
    const summary = assertNonEmptyString(input.summary, "recordApprovalReceipt: summary");
    const missionId = input.missionId ?? null;
    const botId = input.botId ?? null;
    const vaultLabel = input.vaultLabel ?? null;
    const expiresAt = input.expiresAt ?? null;
    const decidedAt =
      typeof input.decidedAt === "string" && input.decidedAt.length > 0
        ? input.decidedAt
        : new Date().toISOString();
    this.upsertReceiptStmt.run(requestId, missionId, botId, decision, actor, summary, vaultLabel, expiresAt, decidedAt);
    return { requestId, missionId, botId, decision, actor, summary, vaultLabel, expiresAt, decidedAt };
  }

  listApprovalReceipts(missionId?: string): ApprovalReceipt[] {
    const rows =
      typeof missionId === "string" && missionId.length > 0
        ? (this.listReceiptsByMissionStmt.all(missionId) as unknown as ReceiptRow[])
        : (this.listReceiptsStmt.all() as unknown as ReceiptRow[]);
    return rows.map(rowToReceipt);
  }

  getIdempotent<T = unknown>(key: string): T | undefined {
    assertNonEmptyString(key, "getIdempotent: key");
    const row = this.getIdempotentStmt.get(key) as unknown as { result_json: string } | undefined;
    if (row === undefined) return undefined;
    return JSON.parse(row.result_json) as T;
  }

  setIdempotent(key: string, result: unknown): void {
    assertNonEmptyString(key, "setIdempotent: key");
    this.setIdempotentStmt.run(key, JSON.stringify(result), new Date().toISOString());
  }

  createPendingBotAction(input: PendingBotActionInput): PendingBotAction {
    if (!isRecord(input)) throw new Error("createPendingBotAction: expected an object");
    const requestId = assertNonEmptyString(input.requestId, "createPendingBotAction: requestId");
    const missionId = assertNonEmptyString(input.missionId, "createPendingBotAction: missionId");
    const requestedByBotId = assertNonEmptyString(
      input.requestedByBotId,
      "createPendingBotAction: requestedByBotId",
    );
    const action = assertOneOf(input.action, BOT_ACTION_KINDS, "createPendingBotAction: action");
    const targetBotId = assertNonEmptyString(input.targetBotId, "createPendingBotAction: targetBotId");
    const expiresAt = assertNonEmptyString(input.expiresAt, "createPendingBotAction: expiresAt");
    const profile = action === "delete" ? null : (input.profile ?? null);
    if (action !== "delete" && profile === null) {
      throw new Error(`createPendingBotAction: profile is required for action '${action}'`);
    }
    const contentHash = computeBotActionHash(action, targetBotId, profile);
    const createdAt =
      typeof input.createdAt === "string" && input.createdAt.length > 0
        ? input.createdAt
        : new Date().toISOString();
    const cardId = typeof input.cardId === "string" && input.cardId.length > 0 ? input.cardId : null;
    this.insertBotActionStmt.run(
      requestId,
      cardId,
      missionId,
      requestedByBotId,
      action,
      targetBotId,
      profile ? JSON.stringify(profile) : null,
      contentHash,
      "pending",
      expiresAt,
      createdAt,
      null,
    );
    return {
      requestId,
      cardId,
      missionId,
      requestedByBotId,
      action,
      targetBotId,
      profile,
      contentHash,
      status: "pending",
      expiresAt,
      createdAt,
      decidedAt: null,
    };
  }

  getPendingBotAction(requestId: string): PendingBotAction | undefined {
    assertNonEmptyString(requestId, "getPendingBotAction: requestId");
    const row = this.getBotActionStmt.get(requestId) as unknown as PendingBotActionRow | undefined;
    return row === undefined ? undefined : rowToPendingBotAction(row);
  }

  listPendingBotActions(status: PendingBotActionStatus = "pending"): PendingBotAction[] {
    assertOneOf(status, PENDING_BOT_ACTION_STATUSES, "listPendingBotActions: status");
    const rows = this.listBotActionsStmt.all(status) as unknown as PendingBotActionRow[];
    return rows.map(rowToPendingBotAction);
  }

  /** Atomically transitions a pending bot action out of 'pending'. Returns false if already consumed. */
  consumePendingBotAction(
    requestId: string,
    nextStatus: Exclude<PendingBotActionStatus, "pending">,
    decidedAt?: string,
  ): boolean {
    assertNonEmptyString(requestId, "consumePendingBotAction: requestId");
    assertOneOf(
      nextStatus,
      ["applied", "denied", "expired"] as const,
      "consumePendingBotAction: nextStatus",
    );
    const ts = typeof decidedAt === "string" && decidedAt.length > 0 ? decidedAt : new Date().toISOString();
    const info = this.consumeBotActionStmt.run(nextStatus, ts, requestId);
    return Number(info.changes ?? 0) > 0;
  }

  listBotMemory(botId: string): BotMemoryEntry[] {
    assertNonEmptyString(botId, "listBotMemory: botId");
    const rows = this.listBotMemoryStmt.all(botId) as unknown as BotMemoryRow[];
    return rows.map(rowToBotMemory);
  }

  addBotMemory(botId: string, text: string, source: "user", createdAt?: string): BotMemoryEntry {
    assertNonEmptyString(botId, "addBotMemory: botId");
    if (source !== "user") {
      throw new Error("addBotMemory: only user-verified entries may become standing bot memory");
    }
    const cleaned = typeof text === "string" ? text.trim() : "";
    if (cleaned.length === 0) {
      throw new Error("addBotMemory: text must be a non-empty string");
    }
    if (cleaned.length > MAX_BOT_MEMORY_CHARS) {
      throw new Error(`addBotMemory: text must not exceed ${MAX_BOT_MEMORY_CHARS} characters`);
    }
    const entry: BotMemoryEntry = {
      id: `mem-${randomUUID().slice(0, 8)}`,
      botId,
      text: cleaned,
      source: "user",
      createdAt:
        typeof createdAt === "string" && createdAt.length > 0 ? createdAt : new Date().toISOString(),
    };
    this.insertBotMemoryStmt.run(entry.id, entry.botId, entry.text, entry.source, entry.createdAt);
    return entry;
  }

  deleteBotMemory(botId: string, id: string): boolean {
    assertNonEmptyString(botId, "deleteBotMemory: botId");
    assertNonEmptyString(id, "deleteBotMemory: id");
    const info = this.deleteBotMemoryStmt.run(botId, id);
    return Number(info.changes ?? 0) > 0;
  }

  updateBotMemory(botId: string, id: string, text: string): BotMemoryEntry | undefined {
    assertNonEmptyString(botId, "updateBotMemory: botId");
    assertNonEmptyString(id, "updateBotMemory: id");
    const cleaned = typeof text === "string" ? text.trim() : "";
    if (cleaned.length === 0) {
      throw new Error("updateBotMemory: text must be a non-empty string");
    }
    if (cleaned.length > MAX_BOT_MEMORY_CHARS) {
      throw new Error(`updateBotMemory: text must not exceed ${MAX_BOT_MEMORY_CHARS} characters`);
    }
    const existing = this.listBotMemory(botId).find((m) => m.id === id);
    if (!existing) return undefined;
    const info = this.db
      .prepare("UPDATE bot_memory SET text = ? WHERE bot_id = ? AND id = ? AND source = 'user'")
      .run(cleaned, botId, id);
    return Number(info.changes ?? 0) > 0 ? { ...existing, text: cleaned } : undefined;
  }

  listSkills(): BotSkill[] {
    const rows = this.listSkillsStmt.all() as unknown as BotSkillRow[];
    return rows.map(rowToSkill);
  }

  upsertSkill(input: {
    id?: string;
    name: string;
    description?: string;
    steps: string;
    status?: SkillStatus;
  }): BotSkill {
    const name = assertNonEmptyString(input.name, "upsertSkill: name").trim();
    const steps = assertNonEmptyString(input.steps, "upsertSkill: steps").trim();
    const status = assertOneOf(input.status ?? "draft", SKILL_STATUSES, "upsertSkill: status");
    const now = new Date().toISOString();
    const id =
      typeof input.id === "string" && input.id.trim().length > 0
        ? input.id.trim()
        : `sk-${randomUUID().slice(0, 8)}`;
    const existing = this.listSkills().find((s) => s.id === id);
    const skill: BotSkill = {
      id,
      name: name.slice(0, 80),
      description: typeof input.description === "string" ? input.description.trim().slice(0, 300) : "",
      steps: steps.slice(0, 8000),
      status,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.upsertSkillStmt.run(
      skill.id,
      skill.name,
      skill.description,
      skill.steps,
      skill.status,
      skill.createdAt,
      skill.updatedAt,
    );
    return skill;
  }

  deleteSkill(id: string): boolean {
    assertNonEmptyString(id, "deleteSkill: id");
    const info = this.deleteSkillStmt.run(id);
    return Number(info.changes ?? 0) > 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
