/**
 * Zero-dependency MCP stdio server exposing t3bot card and bot-management tools.
 *
 * The JSON-RPC 2.0 dispatch is separated from the stdio loop so the protocol
 * layer is testable in-process; `runCardsMcpStdio` wires it to real stdin/
 * stdout and to a `T3BotStore` at `T3BOT_DB_PATH`. Mutating bot tools
 * (`t3bot_create_bot`, `t3bot_update_bot`, `t3bot_delete_bot`) never modify
 * bots directly — they persist a content-bound `pending_bot_actions` entry
 * and emit a single-use `approval` card that a human must confirm in the UI.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { T3BotStore, type BotActionKind } from "./db.ts";
import { BotProfileValidationError, validateBotProfile } from "./policy.ts";
import type { ApprovalCard, ApprovalDecision, BotProfile, Card } from "../../contracts/src/index.ts";

const CARD_KINDS = ["info", "choice", "draft", "approval", "progress", "live_screen", "link"] as const;
type CardKind = (typeof CARD_KINDS)[number];

const CARD_CHANNELS = ["email", "message", "post", "document"] as const;
const CARD_ACTION_STYLES = ["primary", "secondary", "danger"] as const;
const STEP_STATUSES = ["pending", "active", "done", "failed"] as const;
const LINK_TARGETS = ["external", "t3code"] as const;
const APPROVAL_DECISIONS: readonly ApprovalDecision[] = ["approve_once", "deny"];
const ACTION_TIERS = ["read", "draft", "commit"] as const;

const SECRET_KEY_PATTERN =
  /secret|password|passwd|passphrase|token|credential|api[-_]?key|private[-_]?key|bearer|auth[-_]?cookie/i;

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2024-11-05"] as const;
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const BOT_ACTION_APPROVAL_TTL_MS = 10 * 60 * 1000;
const BOT_PROFILE_ALLOWED_SECRET_KEYS = new Set(["browser.allowCredentials"]);

export class CardValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid card: ${issues.join("; ")}`);
    this.name = "CardValidationError";
    this.issues = issues;
  }
}

export interface JsonRpcErrorShape {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: unknown;
  result?: unknown;
  error?: JsonRpcErrorShape;
}

export interface CardsMcpOptions {
  serverName?: string;
  serverVersion?: string;
  now?: () => string;
}

export interface CardsMcpServer {
  /** Handle one raw JSON-RPC message object; null means notification (no response). */
  handle(message: unknown): Promise<JsonRpcResponse | null>;
  /** Handle one stdin line (JSON text); null means nothing to write back. */
  handleLine(line: string): Promise<string | null>;
  close(): void;
}

export const T3BOT_EMIT_CARD_TOOL = {
  name: "t3bot_emit_card",
  description:
    "Emit a structured t3bot card into a mission's timeline. Card kinds and their required fields: " +
    "info{summary}, choice{options[]}, draft{channel,recipient?,subject?,body,actions[]}, " +
    "approval{tier,reason,target?,requestId}, progress{steps[]}, " +
    "live_screen{driver,streamUrl,requiresHumanTakeover}, link{label,url,target}. " +
    "'id' and 'createdAt' are generated when omitted. " +
    "Approval cards must never contain secret values; the approval sheet shows vault/item metadata only.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      missionId: { type: "string", description: "Mission the card belongs to." },
      botId: { type: "string", description: "Id of the bot emitting the card." },
      card: {
        type: "object",
        description: "Card payload. 'kind' and 'title' are always required; other fields depend on kind.",
        required: ["kind", "title"],
        properties: {
          kind: { type: "string", enum: [...CARD_KINDS] },
          title: { type: "string" },
        },
      },
    },
    required: ["missionId", "botId", "card"],
  },
} as const;

export const T3BOT_LIST_BOTS_TOOL = {
  name: "t3bot_list_bots",
  description:
    "List all configured t3bot bots (profiles and policy metadata only — never secret values).",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
} as const;

export const T3BOT_CREATE_BOT_TOOL = {
  name: "t3bot_create_bot",
  description:
    "Propose creating a new t3bot bot. Never writes directly — persists a content-bound proposal " +
    "and emits a single-use approval card that a human must confirm in the UI.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      missionId: { type: "string", description: "Mission where the approval card is posted." },
      botId: { type: "string", description: "Id of the bot proposing this creation." },
      profile: {
        type: "object",
        description: "Full BotProfile object (id, name, role, description, allowedTiers, approvalRequiredTiers, workflows, browser, vault).",
      },
    },
    required: ["missionId", "botId", "profile"],
  },
} as const;

export const T3BOT_UPDATE_BOT_TOOL = {
  name: "t3bot_update_bot",
  description:
    "Propose editing an existing t3bot bot. Never writes directly — validates the merged profile, " +
    "persists a content-bound proposal, and emits a single-use approval card for human confirmation.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      missionId: { type: "string", description: "Mission where the approval card is posted." },
      botId: { type: "string", description: "Id of the bot proposing this edit." },
      targetBotId: { type: "string", description: "Id of the bot to update." },
      patch: {
        type: "object",
        description: "Partial BotProfile fields to merge onto the existing bot profile (id cannot be changed).",
      },
    },
    required: ["missionId", "botId", "targetBotId", "patch"],
  },
} as const;

export const T3BOT_DELETE_BOT_TOOL = {
  name: "t3bot_delete_bot",
  description:
    "Propose permanently deleting an existing t3bot bot and its routines. Never deletes directly — " +
    "persists a content-bound proposal and emits a single-use approval card for human confirmation.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      missionId: { type: "string", description: "Mission where the approval card is posted." },
      botId: { type: "string", description: "Id of the bot proposing this deletion." },
      targetBotId: { type: "string", description: "Id of the bot to delete." },
      reason: { type: "string", description: "Optional short explanation shown on the approval card." },
    },
    required: ["missionId", "botId", "targetBotId"],
  },
} as const;

export const T3BOT_TOOLS = [
  T3BOT_EMIT_CARD_TOOL,
  T3BOT_LIST_BOTS_TOOL,
  T3BOT_CREATE_BOT_TOOL,
  T3BOT_UPDATE_BOT_TOOL,
  T3BOT_DELETE_BOT_TOOL,
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectNonEmptyString(value: unknown, field: string, issues: string[]): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    issues.push(`${field}: expected a non-empty string`);
    return undefined;
  }
  return value;
}

function expectEnum<T extends string>(value: unknown, allowed: readonly T[], field: string, issues: string[]): T | undefined {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    issues.push(`${field}: expected one of: ${allowed.join(", ")}`);
    return undefined;
  }
  return value as T;
}

function expectBoolean(value: unknown, field: string, issues: string[]): boolean | undefined {
  if (typeof value !== "boolean") {
    issues.push(`${field}: expected a boolean`);
    return undefined;
  }
  return value;
}

function expectOptionalNonEmptyString(value: unknown, field: string, issues: string[]): string | undefined {
  if (value === undefined) return undefined;
  return expectNonEmptyString(value, field, issues);
}

function checkCardUrl(value: unknown, field: string, issues: string[]): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    issues.push(`${field}: expected a non-empty URL string`);
    return;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        issues.push(`${field}: only http(s) URLs are allowed`);
      }
    } catch {
      issues.push(`${field}: malformed URL`);
    }
    return;
  }
  if (!value.startsWith("/") && !value.startsWith("#")) {
    issues.push(`${field}: expected an http(s) URL or a path/fragment-relative URL`);
  }
}

function expectLabelValuePairs(value: unknown, field: string, issues: string[]): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    issues.push(`${field}: expected an array`);
    return;
  }
  value.forEach((entry, index) => {
    if (
      !isRecord(entry) ||
      typeof entry.label !== "string" ||
      entry.label.trim().length === 0 ||
      typeof entry.value !== "string"
    ) {
      issues.push(`${field}[${index}]: expected { label: string, value: string }`);
    }
  });
}

function findSecretKeyPaths(
  value: unknown,
  prefix: string,
  allowedPaths?: ReadonlySet<string>,
): string[] {
  const paths: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      paths.push(...findSecretKeyPaths(entry, `${prefix}[${index}]`, allowedPaths));
    });
    return paths;
  }
  if (!isRecord(value)) return paths;
  for (const [key, child] of Object.entries(value)) {
    const location = prefix.length > 0 ? `${prefix}.${key}` : key;
    if (SECRET_KEY_PATTERN.test(key) && !allowedPaths?.has(location)) paths.push(location);
    paths.push(...findSecretKeyPaths(child, location, allowedPaths));
  }
  return paths;
}

function validateBaseCard(input: Record<string, unknown>, issues: string[]): void {
  expectNonEmptyString(input.id, "id", issues);
  expectNonEmptyString(input.missionId, "missionId", issues);
  expectNonEmptyString(input.botId, "botId", issues);
  expectNonEmptyString(input.title, "title", issues);
  if (typeof input.createdAt !== "string" || Number.isNaN(Date.parse(input.createdAt))) {
    issues.push("createdAt: expected a valid date-time string");
  }
}

function validateInfoCard(input: Record<string, unknown>, issues: string[]): void {
  expectNonEmptyString(input.summary, "summary", issues);
  expectLabelValuePairs(input.facts, "facts", issues);
}

function validateChoiceCard(input: Record<string, unknown>, issues: string[]): void {
  const options = input.options;
  if (!Array.isArray(options) || options.length === 0) {
    issues.push("options: expected a non-empty array");
    return;
  }
  const optionIds: string[] = [];
  options.forEach((option, index) => {
    if (!isRecord(option)) {
      issues.push(`options[${index}]: expected an option object`);
      return;
    }
    const id = expectNonEmptyString(option.id, `options[${index}].id`, issues);
    if (id !== undefined) optionIds.push(id);
    expectNonEmptyString(option.title, `options[${index}].title`, issues);
    expectOptionalNonEmptyString(option.subtitle, `options[${index}].subtitle`, issues);
    expectLabelValuePairs(option.meta, `options[${index}].meta`, issues);
    if (option.url !== undefined) checkCardUrl(option.url, `options[${index}].url`, issues);
  });
  const selectedOptionId = expectOptionalNonEmptyString(input.selectedOptionId, "selectedOptionId", issues);
  if (selectedOptionId !== undefined && !optionIds.includes(selectedOptionId)) {
    issues.push("selectedOptionId: must match one of the option ids");
  }
}

function validateDraftCard(input: Record<string, unknown>, issues: string[]): void {
  expectEnum(input.channel, CARD_CHANNELS, "channel", issues);
  expectOptionalNonEmptyString(input.recipient, "recipient", issues);
  expectOptionalNonEmptyString(input.subject, "subject", issues);
  expectNonEmptyString(input.body, "body", issues);
  const actions = input.actions;
  if (!Array.isArray(actions) || actions.length === 0) {
    issues.push("actions: expected a non-empty array");
    return;
  }
  actions.forEach((action, index) => {
    if (!isRecord(action)) {
      issues.push(`actions[${index}]: expected an action object`);
      return;
    }
    expectNonEmptyString(action.id, `actions[${index}].id`, issues);
    expectNonEmptyString(action.label, `actions[${index}].label`, issues);
    if (action.style !== undefined) expectEnum(action.style, CARD_ACTION_STYLES, `actions[${index}].style`, issues);
  });
}

function validateApprovalCard(input: Record<string, unknown>, issues: string[]): void {
  expectEnum(input.tier, ACTION_TIERS, "tier", issues);
  expectNonEmptyString(input.reason, "reason", issues);
  expectOptionalNonEmptyString(input.target, "target", issues);
  expectNonEmptyString(input.requestId, "requestId", issues);
  if (input.decision !== undefined) {
    expectEnum(input.decision, APPROVAL_DECISIONS, "decision", issues);
  }
  const secretPaths = findSecretKeyPaths(input, "");
  if (secretPaths.length > 0) {
    issues.push(`approval: cards must never carry secret material; suspicious fields: ${secretPaths.join(", ")}`);
  }
}

function validateProgressCard(input: Record<string, unknown>, issues: string[]): void {
  const steps = input.steps;
  if (!Array.isArray(steps) || steps.length === 0) {
    issues.push("steps: expected a non-empty array");
    return;
  }
  steps.forEach((step, index) => {
    if (!isRecord(step)) {
      issues.push(`steps[${index}]: expected a step object`);
      return;
    }
    expectNonEmptyString(step.id, `steps[${index}].id`, issues);
    expectNonEmptyString(step.label, `steps[${index}].label`, issues);
    expectEnum(step.status, STEP_STATUSES, `steps[${index}].status`, issues);
  });
}

function validateLiveScreenCard(input: Record<string, unknown>, issues: string[]): void {
  if (input.driver !== "chromium-novnc") {
    issues.push("driver: expected 'chromium-novnc' for live_screen cards");
  }
  checkCardUrl(input.streamUrl, "streamUrl", issues);
  expectBoolean(input.requiresHumanTakeover, "requiresHumanTakeover", issues);
  expectOptionalNonEmptyString(input.reason, "reason", issues);
}

function validateLinkCard(input: Record<string, unknown>, issues: string[]): void {
  expectNonEmptyString(input.label, "label", issues);
  checkCardUrl(input.url, "url", issues);
  expectEnum(input.target, LINK_TARGETS, "target", issues);
}

/**
 * Strict validation of one card object against the `Card` union. Collects all
 * issues and throws a single `CardValidationError` listing them.
 */
export function validateCard(input: unknown): Card {
  if (!isRecord(input)) throw new CardValidationError(["expected a card object"]);
  const issues: string[] = [];
  const kind =
    typeof input.kind === "string" && (CARD_KINDS as readonly string[]).includes(input.kind)
      ? (input.kind as CardKind)
      : undefined;
  if (kind === undefined) {
    issues.push(`kind: expected one of: ${CARD_KINDS.join(", ")}`);
  }
  validateBaseCard(input, issues);
  switch (kind) {
    case "info":
      validateInfoCard(input, issues);
      break;
    case "choice":
      validateChoiceCard(input, issues);
      break;
    case "draft":
      validateDraftCard(input, issues);
      break;
    case "approval":
      validateApprovalCard(input, issues);
      break;
    case "progress":
      validateProgressCard(input, issues);
      break;
    case "live_screen":
      validateLiveScreenCard(input, issues);
      break;
    case "link":
      validateLinkCard(input, issues);
      break;
    case undefined:
      break;
  }
  if (issues.length > 0) throw new CardValidationError(issues);
  return input as unknown as Card;
}

function errorResponse(id: unknown, code: number, message: string, data?: unknown): JsonRpcResponse {
  const error: JsonRpcErrorShape = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

function textResult(id: unknown, payload: Record<string, unknown>, isError: boolean): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      isError,
    },
  };
}

function prepareAndValidateCard(args: Record<string, unknown>, nowIso: string): Card {
  const missionId = expectNonEmptyString(args.missionId, "missionId", []);
  const botId = expectNonEmptyString(args.botId, "botId", []);
  if (missionId === undefined || botId === undefined) {
    throw new CardValidationError(["missionId and botId are required"]);
  }
  const rawCard = args.card;
  if (!isRecord(rawCard)) throw new CardValidationError(["card: expected a card object"]);
  const card: Record<string, unknown> = { ...rawCard };
  card.missionId = missionId;
  card.botId = botId;
  if (typeof card.id !== "string" || card.id.length === 0) {
    card.id = `c-${randomUUID().slice(0, 8)}`;
  }
  if (typeof card.createdAt !== "string" || card.createdAt.length === 0) {
    card.createdAt = nowIso;
  }
  return validateCard(card);
}

function sanitizeBotSummary(bot: BotProfile): Record<string, unknown> {
  return {
    id: bot.id,
    name: bot.name,
    role: bot.role,
    description: bot.description,
    t3Project: bot.t3Project ?? null,
    allowedTiers: bot.allowedTiers,
    approvalRequiredTiers: bot.approvalRequiredTiers,
    workflows: bot.workflows,
    browser: {
      gear: bot.browser.gear,
      allowCredentials: bot.browser.allowCredentials,
      ...(bot.browser.driver ? { driver: bot.browser.driver } : {}),
      ...(bot.browser.allowedDomains ? { allowedDomains: bot.browser.allowedDomains } : {}),
    },
    vault: {
      driver: bot.vault.driver,
      requireApprovalOnUse: bot.vault.requireApprovalOnUse,
      ...(bot.vault.accountRef ? { accountRef: bot.vault.accountRef } : {}),
      ...(bot.vault.allowedVaults ? { allowedVaults: bot.vault.allowedVaults } : {}),
    },
  };
}

function diffBotProfileFields(before: BotProfile, after: BotProfile): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];
  for (const key of [...keys].sort()) {
    const prevVal = (before as unknown as Record<string, unknown>)[key];
    const nextVal = (after as unknown as Record<string, unknown>)[key];
    if (JSON.stringify(prevVal) !== JSON.stringify(nextVal)) changed.push(key);
  }
  return changed;
}

function queueBotActionApproval(
  store: T3BotStore,
  params: {
    missionId: string;
    requestedByBotId: string;
    action: BotActionKind;
    targetBotId: string;
    profile: BotProfile | null;
    title: string;
    reason: string;
    nowIso: string;
  },
): { card: ApprovalCard; contentHash: string } {
  const cardId = `c-${randomUUID().slice(0, 8)}`;
  const requestId = `req-${randomUUID().slice(0, 8)}`;
  const expiresAt = new Date(Date.parse(params.nowIso) + BOT_ACTION_APPROVAL_TTL_MS).toISOString();
  const pending = store.createPendingBotAction({
    requestId,
    cardId,
    missionId: params.missionId,
    requestedByBotId: params.requestedByBotId,
    action: params.action,
    targetBotId: params.targetBotId,
    profile: params.profile,
    expiresAt,
    createdAt: params.nowIso,
  });
  const card: ApprovalCard = {
    id: cardId,
    missionId: params.missionId,
    botId: params.requestedByBotId,
    kind: "approval",
    tier: "commit",
    title: params.title,
    reason: params.reason,
    target: `bot:${params.targetBotId}`,
    requestId,
    expiresAt,
    createdAt: params.nowIso,
  };
  validateCard(card);
  store.appendCard(card);
  const mission = store.getMission(params.missionId);
  if (mission) {
    store.upsertMission({ ...mission, status: "waiting_approval", updatedAt: params.nowIso });
  }
  return { card, contentHash: pending.contentHash };
}

function handleBotActionTool(
  id: unknown,
  toolName: "t3bot_create_bot" | "t3bot_update_bot" | "t3bot_delete_bot",
  args: Record<string, unknown>,
  store: T3BotStore,
  nowIso: string,
): JsonRpcResponse {
  const issues: string[] = [];
  const missionId = expectNonEmptyString(args.missionId, "missionId", issues);
  const botId = expectNonEmptyString(args.botId, "botId", issues);
  if (issues.length > 0 || !missionId || !botId) {
    return textResult(id, { ok: false, error: `Invalid arguments: ${issues.join("; ")}`, issues }, true);
  }

  try {
    if (toolName === "t3bot_create_bot") {
      if (!isRecord(args.profile)) {
        return textResult(id, { ok: false, error: "profile: expected a bot profile object" }, true);
      }
      const secretPaths = findSecretKeyPaths(args.profile, "", BOT_PROFILE_ALLOWED_SECRET_KEYS);
      if (secretPaths.length > 0) {
        return textResult(
          id,
          {
            ok: false,
            error: `Bot profiles must never carry secret material; suspicious fields: ${secretPaths.join(", ")}`,
          },
          true,
        );
      }
      const profile = validateBotProfile(args.profile);
      if (store.getBot(profile.id)) {
        return textResult(id, { ok: false, error: `Bot '${profile.id}' already exists.` }, true);
      }
      const { card, contentHash } = queueBotActionApproval(store, {
        missionId,
        requestedByBotId: botId,
        action: "create",
        targetBotId: profile.id,
        profile,
        title: `Create bot "${profile.name}" (${profile.id})`,
        reason: `Role: ${profile.role} · Tiers: ${profile.allowedTiers.join(", ")} · Requested by ${botId}. Single-use approval required.`,
        nowIso,
      });
      return textResult(
        id,
        {
          ok: true,
          status: "approval_required",
          action: "create",
          targetBotId: profile.id,
          cardId: card.id,
          requestId: card.requestId,
          expiresAt: card.expiresAt,
          contentHash,
        },
        false,
      );
    }

    const targetIssues: string[] = [];
    const targetBotId = expectNonEmptyString(args.targetBotId, "targetBotId", targetIssues);
    if (targetIssues.length > 0 || !targetBotId) {
      return textResult(id, { ok: false, error: targetIssues.join("; "), issues: targetIssues }, true);
    }
    const existing = store.getBot(targetBotId);
    if (!existing) {
      return textResult(id, { ok: false, error: `Unknown bot: ${targetBotId}` }, true);
    }

    if (toolName === "t3bot_update_bot") {
      if (!isRecord(args.patch)) {
        return textResult(id, { ok: false, error: "patch: expected a partial bot profile object" }, true);
      }
      if (args.patch.id !== undefined && args.patch.id !== targetBotId) {
        return textResult(id, { ok: false, error: "patch.id cannot rename an existing bot id." }, true);
      }
      const secretPaths = findSecretKeyPaths(args.patch, "", BOT_PROFILE_ALLOWED_SECRET_KEYS);
      if (secretPaths.length > 0) {
        return textResult(
          id,
          {
            ok: false,
            error: `Bot profile patches must never carry secret material; suspicious fields: ${secretPaths.join(", ")}`,
          },
          true,
        );
      }
      const merged: Record<string, unknown> = {
        ...existing,
        ...args.patch,
        id: targetBotId,
        browser: isRecord(args.patch.browser)
          ? { ...existing.browser, ...args.patch.browser }
          : args.patch.browser ?? existing.browser,
        vault: isRecord(args.patch.vault)
          ? { ...existing.vault, ...args.patch.vault }
          : args.patch.vault ?? existing.vault,
      };
      const updated = validateBotProfile(merged);
      const changedFields = diffBotProfileFields(existing, updated);
      if (changedFields.length === 0) {
        return textResult(id, { ok: false, error: `No effective changes proposed for bot '${targetBotId}'.` }, true);
      }
      const summaryBits = [
        `Role: ${updated.role}`,
        `Tiers: ${updated.allowedTiers.join(", ")}`,
        `Browser: ${updated.browser.gear}`,
        `Vault: ${updated.vault.driver}`,
      ].join(" · ");
      const { card, contentHash } = queueBotActionApproval(store, {
        missionId,
        requestedByBotId: botId,
        action: "update",
        targetBotId,
        profile: updated,
        title: `Update bot "${existing.name}" (${targetBotId})`,
        reason: `Changes: ${changedFields.join(", ")} (${summaryBits}) · Requested by ${botId}. Single-use approval required.`,
        nowIso,
      });
      return textResult(
        id,
        {
          ok: true,
          status: "approval_required",
          action: "update",
          targetBotId,
          changedFields,
          cardId: card.id,
          requestId: card.requestId,
          expiresAt: card.expiresAt,
          contentHash,
        },
        false,
      );
    }

    const customReason = typeof args.reason === "string" && args.reason.trim() ? `${args.reason.trim()} · ` : "";
    const { card, contentHash } = queueBotActionApproval(store, {
      missionId,
      requestedByBotId: botId,
      action: "delete",
      targetBotId,
      profile: null,
      title: `Delete bot "${existing.name}" (${targetBotId})`,
      reason: `${customReason}Permanently deletes this bot and its routines · Requested by ${botId}. Single-use approval required.`,
      nowIso,
    });
    return textResult(
      id,
      {
        ok: true,
        status: "approval_required",
        action: "delete",
        targetBotId,
        cardId: card.id,
        requestId: card.requestId,
        expiresAt: card.expiresAt,
        contentHash,
      },
      false,
    );
  } catch (err) {
    if (err instanceof BotProfileValidationError || err instanceof CardValidationError) {
      return textResult(id, { ok: false, error: err.message, issues: err.issues }, true);
    }
    return errorResponse(
      id,
      -32603,
      `Internal error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function createCardsMcpServer(store: T3BotStore, options: CardsMcpOptions = {}): CardsMcpServer {
  const serverName = options.serverName ?? "t3bot-cards";
  const serverVersion = options.serverVersion ?? "0.1.0";
  const now = options.now ?? (() => new Date().toISOString());

  async function handle(message: unknown): Promise<JsonRpcResponse | null> {
    if (!isRecord(message)) {
      return errorResponse(null, -32600, "Invalid Request: expected a JSON-RPC 2.0 object.");
    }
    if (message.jsonrpc !== "2.0") {
      return errorResponse(message.id ?? null, -32600, "Invalid Request: jsonrpc must be '2.0'.");
    }
    if (typeof message.method !== "string" || message.method.length === 0) {
      return errorResponse(message.id ?? null, -32600, "Invalid Request: method must be a non-empty string.");
    }
    if (!("id" in message)) return null;
    const id = message.id;
    const params = isRecord(message.params) ? message.params : {};

    switch (message.method) {
      case "initialize": {
        const requested =
          typeof params.protocolVersion === "string" &&
          (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(params.protocolVersion)
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: requested,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: serverName, version: serverVersion },
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: [...T3BOT_TOOLS] } };
      case "tools/call": {
        const args = isRecord(params.arguments) ? params.arguments : {};
        switch (params.name) {
          case "t3bot_emit_card":
            try {
              const card = prepareAndValidateCard(args, now());
              if (card.kind === "approval") {
                return textResult(
                  id,
                  {
                    ok: false,
                    error: "Approval cards may only be minted by kernel or bot-action tools, not t3bot_emit_card.",
                  },
                  true,
                );
              }
              const stored = store.appendCard(card);
              return textResult(
                id,
                { ok: true, cardId: stored.id, missionId: stored.missionId, createdAt: stored.createdAt },
                false,
              );
            } catch (err) {
              if (err instanceof CardValidationError) {
                return textResult(id, { ok: false, error: err.message, issues: err.issues }, true);
              }
              return errorResponse(
                id,
                -32603,
                `Internal error: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          case "t3bot_list_bots":
            return textResult(
              id,
              { ok: true, bots: store.listBots().map(sanitizeBotSummary) },
              false,
            );
          case "t3bot_create_bot":
          case "t3bot_update_bot":
          case "t3bot_delete_bot":
            return handleBotActionTool(id, params.name, args, store, now());
          default:
            return errorResponse(id, -32602, `Unknown tool: ${String(params.name)}`);
        }
      }
      default:
        return errorResponse(id, -32601, `Method not found: ${message.method}`);
    }
  }

  async function handleLine(line: string): Promise<string | null> {
    const text = line.trim();
    if (text.length === 0) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return JSON.stringify(errorResponse(null, -32700, "Parse error: invalid JSON."));
    }
    const response = await handle(parsed);
    return response === null ? null : JSON.stringify(response);
  }

  return {
    handle,
    handleLine,
    close: () => store.close(),
  };
}

/**
 * Run the MCP stdio loop: newline-delimited JSON-RPC on stdin/stdout, logs
 * on stderr only. Resolves when stdin closes so the process exits cleanly.
 */
export async function runCardsMcpStdio(): Promise<void> {
  const dbPath = process.env.T3BOT_DB_PATH ?? ":memory:";
  if (dbPath === ":memory:") {
    process.stderr.write("t3bot-cards: T3BOT_DB_PATH is not set; cards are stored in memory only.\n");
  }
  const store = new T3BotStore(dbPath);
  const server = createCardsMcpServer(store);
  const rl = createInterface({ input: process.stdin, terminal: false });
  let queue: Promise<void> = Promise.resolve();
  rl.on("line", (line: string) => {
    queue = queue
      .then(async () => {
        const response = await server.handleLine(line);
        if (response !== null) process.stdout.write(`${response}\n`);
      })
      .catch((err: unknown) => {
        process.stderr.write(
          `t3bot-cards: failed to handle message: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
  });
  await once(rl, "close");
  await queue;
  server.close();
}

const invokedAsMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsMain) {
  await runCardsMcpStdio();
}
