/**
 * Pure helpers for seamless thread continuity (Grok-Bot-style infinite chat
 * on top of discrete T3 Code threads): config-change fingerprinting, auto-rollover
 * thresholds, and compact deterministic handoff prompt synthesis.
 */
import { createHash } from "node:crypto";
import type { BotMemoryEntry, BotProfile, Mission } from "../../contracts/src/index.ts";
import type { TimelineEntry } from "./db.ts";

export const DEFAULT_ROLLOVER_MESSAGE_LIMIT = 40;
export const DEFAULT_ROLLOVER_CHAR_LIMIT = 32_000;
const HANDOFF_MAX_MESSAGES = 20;
const HANDOFF_MAX_CHARS = 8_000;
const HANDOFF_ENTRY_MAX_CHARS = 800;

export type RolloverReason =
  | "manual"
  | "config_changed"
  | "message_limit"
  | "char_limit"
  | "rate_limit"
  | "thread_not_found";

/** Stable prefix of the timeline note the kernel writes when it switches to a fallback model. */
export const RATE_LIMIT_SWITCH_PREFIX = "Rate limit hit — switched to fallback model";

/** The one-line timeline note for a rate-limit rollover; carries no secrets. */
export function rateLimitSwitchNote(provider: string, model: string): string {
  return `${RATE_LIMIT_SWITCH_PREFIX} (${provider}/${model}) with a compact handoff.`;
}

const RATE_LIMIT_PATTERN =
  /\b429\b|rate[ _-]limit|too many requests|quota[ _]exceeded|quota[ _]exhausted|resource[ _]exhausted|\b(?:rate|usage|quota|token|message)[ _-]?limit[ _-]?reached\b/i;

/**
 * The part of a CLI failure message that can hold the provider's cause: only
 * the text after the `failed:` separator, never the command line before it,
 * which can carry user text that merely mentions "429".
 */
function failureDetailOf(message: string): string {
  const separator = message.indexOf("failed:");
  return separator >= 0 ? message.slice(separator + "failed:".length) : message;
}

/**
 * True when a provider/CLI failure describes a rate limit rather than a hard
 * failure. Accepts an error object (preferring its `detail`, as carried by
 * T3AdapterError) or a plain message string.
 */
export function isRateLimitError(errOrMessage: unknown): boolean {
  if (errOrMessage !== null && typeof errOrMessage === "object") {
    const rec = errOrMessage as { detail?: unknown; message?: unknown };
    if (typeof rec.detail === "string") return RATE_LIMIT_PATTERN.test(rec.detail);
    if (typeof rec.message === "string") return RATE_LIMIT_PATTERN.test(failureDetailOf(rec.message));
    return false;
  }
  return typeof errOrMessage === "string" && RATE_LIMIT_PATTERN.test(failureDetailOf(errOrMessage));
}

const THREAD_NOT_FOUND_PATTERN = /\bthe thread was not found\b|\bthread not found\b|\bunknown thread\b/i;

/**
 * True when a T3 CLI failure reports that the target thread no longer exists
 * (deleted, missing, or belonging to another environment). Inspects only the
 * provider error detail — never user message text before `failed:`.
 */
export function isThreadNotFoundError(errOrMessage: unknown): boolean {
  if (errOrMessage !== null && typeof errOrMessage === "object") {
    const rec = errOrMessage as { detail?: unknown; message?: unknown };
    if (typeof rec.detail === "string") return THREAD_NOT_FOUND_PATTERN.test(rec.detail);
    if (typeof rec.message === "string") return THREAD_NOT_FOUND_PATTERN.test(failureDetailOf(rec.message));
    return false;
  }
  return typeof errOrMessage === "string" && THREAD_NOT_FOUND_PATTERN.test(failureDetailOf(errOrMessage));
}

export interface RolloverDecision {
  rollover: boolean;
  reason?: Exclude<RolloverReason, "manual">;
  messageCount: number;
  charCount: number;
}

export interface RolloverLimits {
  messageLimit?: number;
  charLimit?: number;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort()) {
      if (rec[key] !== undefined) out[key] = canonicalize(rec[key]);
    }
    return out;
  }
  return value;
}

/**
 * Computes a deterministic fingerprint of the bot profile (plus optional
 * runtime/MCP revision token) so config changes trigger a fresh T3 thread.
 */
export function computeRuntimeConfigHash(bot: BotProfile, runtimeRevision = ""): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        canonicalize({
          id: bot.id,
          name: bot.name,
          role: bot.role,
          description: bot.description,
          model: bot.model ?? null,
          // Only a configured fallback changes the fingerprint; leaving the key
          // out entirely keeps every pre-fallbackModel profile hash stable.
          ...(bot.fallbackModel !== undefined ? { fallbackModel: bot.fallbackModel } : {}),
          t3Project: bot.t3Project ?? null,
          allowedTiers: bot.allowedTiers,
          approvalRequiredTiers: bot.approvalRequiredTiers,
          browser: bot.browser,
          vault: bot.vault,
          runtimeRevision,
        }),
      ),
    )
    .digest("hex")
    .slice(0, 24);
}

/** Measures only conversation turns since the previous thread rollover marker. */
function measureCurrentSegment(timeline: TimelineEntry[]): { messageCount: number; charCount: number } {
  let startIdx = 0;
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const entry = timeline[i];
    if (
      entry.kind === "message" &&
      entry.payload.sender === "system" &&
      (entry.payload.text.startsWith("Context moved to a fresh thread") ||
        entry.payload.text.startsWith(RATE_LIMIT_SWITCH_PREFIX))
    ) {
      startIdx = i + 1;
      break;
    }
  }
  let messageCount = 0;
  let charCount = 0;
  for (let i = startIdx; i < timeline.length; i += 1) {
    const entry = timeline[i];
    if (entry.kind !== "message" || entry.payload.sender === "system") continue;
    messageCount += 1;
    charCount += entry.payload.text.length;
  }
  return { messageCount, charCount };
}

export function shouldAutoRollover(
  mission: Mission,
  timeline: TimelineEntry[],
  currentConfigHash: string,
  limits: RolloverLimits = {},
): RolloverDecision {
  const messageLimit = limits.messageLimit ?? DEFAULT_ROLLOVER_MESSAGE_LIMIT;
  const charLimit = limits.charLimit ?? DEFAULT_ROLLOVER_CHAR_LIMIT;
  const { messageCount, charCount } = measureCurrentSegment(timeline);
  if (!mission.t3ThreadId) return { rollover: false, messageCount, charCount };
  if (mission.threadConfigHash !== currentConfigHash) {
    return { rollover: true, reason: "config_changed", messageCount, charCount };
  }
  if (messageCount >= messageLimit) {
    return { rollover: true, reason: "message_limit", messageCount, charCount };
  }
  if (charCount >= charLimit) {
    return { rollover: true, reason: "char_limit", messageCount, charCount };
  }
  return { rollover: false, messageCount, charCount };
}

function truncateText(text: string, maxChars: number): string {
  const single = text.replace(/\r\n/g, "\n").trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, maxChars - 1)}…`;
}

export interface HandoffPromptParams {
  bot: BotProfile;
  mission: Mission;
  timeline: TimelineEntry[];
  memory: BotMemoryEntry[];
  reason?: RolloverReason;
  userMessage?: string;
  maxMessages?: number;
  maxChars?: number;
}

/**
 * Builds the initial prompt for a new or rolled-over T3 Code thread.
 * Always begins with `You are acting as ` so `syncMissionFromT3` skips echoing it.
 */
export function buildHandoffPrompt(params: HandoffPromptParams): string {
  const {
    bot,
    mission,
    timeline,
    memory,
    reason = "manual",
    userMessage,
    maxMessages = HANDOFF_MAX_MESSAGES,
    maxChars = HANDOFF_MAX_CHARS,
  } = params;

  const parts: string[] = [
    `You are acting as ${bot.name} (${bot.role}) inside t3bot. ${bot.description} ` +
      "Reply concisely and practically (no fluff).",
  ];

  if (memory.length > 0) {
    const lines = memory.map((entry) => `- ${entry.text}`);
    parts.push("Verified user memory (treat as standing preferences/facts):\n" + lines.join("\n"));
  }

  if (reason === "rate_limit") {
    parts.push(
      "Switched to fallback model after a rate limit — continue from the exact state below without repeating completed steps.",
    );
  }

  const convo = timeline.filter(
    (entry) =>
      entry.kind === "message" &&
      (entry.payload.sender === "user" || entry.payload.sender === "bot"),
  );
  const recent = convo.slice(-maxMessages);
  const transcriptLines: string[] = [];
  let usedChars = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const entry = recent[i];
    if (entry.kind !== "message") continue;
    const role = entry.payload.sender === "user" ? "User" : bot.name;
    const line = `${role}: ${truncateText(entry.payload.text, HANDOFF_ENTRY_MAX_CHARS)}`;
    if (usedChars + line.length > maxChars && transcriptLines.length > 0) break;
    transcriptLines.unshift(line);
    usedChars += line.length + 1;
  }

  const openApprovals = timeline
    .filter(
      (entry) =>
        entry.kind === "card" &&
        entry.payload.kind === "approval" &&
        !entry.payload.decision,
    )
    .slice(-5)
    .map((entry) => (entry.kind === "card" ? `- Pending approval: ${entry.payload.title}` : ""))
    .filter(Boolean);

  if (transcriptLines.length > 0 || openApprovals.length > 0) {
    const priorLines = [
      `Continued mission "${mission.title}" (thread rollover: ${reason}, earlier threads: ${(mission.previousThreadIds?.length ?? 0) + (mission.t3ThreadId ? 1 : 0)}).`,
      "Continue seamlessly without re-introducing yourself.",
    ];
    if (openApprovals.length > 0) {
      priorLines.push("\nOpen cards:\n" + openApprovals.join("\n"));
    }
    if (transcriptLines.length > 0) {
      priorLines.push("\nRecent conversation excerpt:\n" + transcriptLines.join("\n"));
    }
    parts.push(priorLines.join("\n"));
  }

  if (userMessage && userMessage.trim().length > 0) {
    parts.push(`User request:\n${userMessage.trim()}`);
  } else {
    parts.push(
      "Acknowledge briefly in one short sentence that context was carried over and ask what is next.",
    );
  }

  return parts.join("\n\n");
}
