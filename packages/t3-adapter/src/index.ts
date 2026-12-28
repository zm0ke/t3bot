import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { promisify } from "node:util";
import type {
  ApprovalDecision,
  ApprovalReceipt,
  ModelPreference,
  PendingApproval,
  PendingQuestion,
  PendingQuestionOption,
  QuestionAnswer,
  T3Adapter,
  T3AttachmentUpload,
  T3ShellEvent,
  T3ShellThread,
  ThreadMessageSnapshot,
  ThreadSnapshot,
  UsageSnapshot,
  WorkflowHookSummary,
  WorkflowRun,
} from "../../contracts/src/index.ts";

const execFileAsync = promisify(execFile);

const APPROVAL_KINDS = new Set([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);
const QUESTION_KIND = "user_input";
const DECISION_MAP: Record<ApprovalDecision, "accept" | "decline"> = {
  approve_once: "accept",
  deny: "decline",
};
const DECISION_WORDS = new Set(["approve", "deny"]);
const NO_DETAILS = "T3 Code returned no details for this request; open it in T3 Code.";
const MAX_ANSWER_LENGTH = 4000;
const MAX_TOKEN_LENGTH = 8192;
// The token goes into an HTTP header, so whitespace and control characters are refused.
const TOKEN_PATTERN = /^[\x21-\x7e]+$/;
const RPC_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 10_000;
const INTERRUPT_GRACE_MS = 2_000;
const RECONNECT_BASE_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 30_000;
const DEFAULT_RECEIPT_TTL_MS = 15 * 60_000;
const LOOPBACK_HOSTNAMES = new Set(["localhost", "::1"]);
const LOOPBACK_IPV4 = /^127(?:\.\d{1,3}){3}$/;
const LOOPBACK_IPV4_MAPPED = /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/;

export interface T3AdapterConfig {
  cli?: string;
  baseDir?: string;
  /** WebSocket URL of the T3 Code server. It must point at this machine unless `allowRemoteWs` is set. */
  wsUrl?: string;
  /** Opt-in for a T3 Code server on another machine. Its URL must then use wss://. */
  allowRemoteWs?: boolean;
  /** Path to a 0600 file owned by this user that holds a T3 bearer session token, or env var T3BOT_T3_TOKEN. */
  tokenPath?: string;
  token?: string;
  /** Local T3 MCP endpoint used for native attachment uploads. */
  mcpUrl?: string;
  /** Path to a 0600 file holding a T3 MCP credential (`subject: mcp-client`). */
  mcpTokenPath?: string;
  mcpToken?: string;
  commandTimeoutMs?: number;
  /** How long an ApprovalReceipt stays valid after the decision. Default 15 minutes. */
  approvalReceiptTtlMs?: number;
}

interface RpcEnvelope {
  _tag?: string;
  id?: string;
  requestId?: string;
  values?: unknown[];
  exit?: {
    _tag?: string;
    value?: unknown;
    cause?: Array<{ _tag?: string; error?: Record<string, unknown>; defect?: unknown }>;
  };
  defect?: unknown;
}

type LocalErrorMessage = { _tag: "LocalError"; error: T3AdapterError };

type RpcMessage = RpcEnvelope | LocalErrorMessage;

function isLocalError(message: RpcMessage): message is LocalErrorMessage {
  return message._tag === "LocalError";
}

interface ShellThread {
  id: string;
  title?: string;
  pendingRuntimeRequest: Record<string, unknown> | null;
}

interface RuntimeRequest {
  id: string;
  kind: string;
  status: string;
  createdAt?: string;
  summary?: string;
  responseCapability?: { type?: string; reason?: string };
}

interface TurnItem {
  requestId?: string;
  type?: string;
  summary?: string;
  title?: string;
  prompt?: string;
  options?: Array<{ decision?: unknown }>;
  questions?: unknown;
}

type QuestionRecord = {
  id?: unknown;
  question?: unknown;
  options?: unknown;
  allowCustomAnswer?: unknown;
  multiSelect?: unknown;
  minSelections?: unknown;
  required?: unknown;
};

interface T3Stream {
  readonly id: string;
  /** Settles once the server ended the stream or acknowledged an interrupt; rejects if the connection failed first. */
  readonly ended: Promise<void>;
  /** Asks the server to end the stream. Safe to call more than once. */
  interrupt(): void;
}

type PendingKind = "approval" | "question";

interface FoundRequest {
  threadId: string;
  request: RuntimeRequest;
  item: TurnItem | undefined;
}

export class T3AdapterError extends Error {
  readonly code: string;
  /** The provider's own failure output, kept apart from the display message so classifiers never see echoed arguments. */
  readonly detail?: string;
  constructor(code: string, message: string, detail?: string) {
    super(message);
    this.name = "T3AdapterError";
    this.code = code;
    this.detail = detail;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function parseJson(raw: string, source: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new T3AdapterError("INVALID_JSON", `Expected JSON from ${source}.`);
  }
}

function pickString(source: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = stringOf(source[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function parseExitValue(exit: RpcEnvelope["exit"]): unknown {
  if (exit?._tag === "Success") return exit.value;
  for (const cause of exit?.cause ?? []) {
    if (cause?._tag === "Interrupt") {
      throw new T3AdapterError("WS_CLOSED", "T3 Code interrupted the stream.");
    }
    const err = cause.error;
    if (err) {
      if (err._tag === "EnvironmentAuthorizationError") {
        throw new T3AdapterError("TOKEN_SCOPE", String(err.message ?? "Unauthorized scope"));
      }
      const msg = err.detail ?? err.message ?? err._tag ?? "Server rejected request";
      throw new T3AdapterError("SERVER_REJECTED", String(msg).slice(0, 500));
    }
    if ("defect" in cause) {
      throw new T3AdapterError("SERVER_REJECTED", String(cause.defect).slice(0, 500));
    }
  }
  throw new T3AdapterError("SERVER_REJECTED", "Request ended without a result");
}

function shortSummary(text: string | undefined, max = 500): string {
  if (!text) return "";
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

// --- Workflow CLI output ---------------------------------------------------

/**
 * Reads `t3 workflow list --json`, which prints runs, not workflow definitions.
 * Entries t3bot cannot make sense of are skipped rather than guessed.
 */
export function parseWorkflowRuns(raw: string): WorkflowRun[] {
  const parsed = parseJson(raw, "`t3 workflow list --json`");
  const list = Array.isArray(parsed) ? parsed : asRecord(parsed)?.runs;
  if (!Array.isArray(list)) {
    throw new T3AdapterError("INVALID_JSON", "Expected an array of workflow runs from `t3 workflow list --json`.");
  }
  const runs: WorkflowRun[] = [];
  for (const entry of list) {
    const record = asRecord(asRecord(entry)?.run) ?? asRecord(entry);
    const runId = record ? pickString(record, "runId", "id") : undefined;
    const workflow = record ? pickString(record, "workflow", "name") : undefined;
    if (!record || !runId || !workflow) continue;
    const title = pickString(record, "title");
    const status = pickString(record, "status");
    runs.push({ runId, workflow, ...(title ? { title } : {}), ...(status ? { status } : {}) });
  }
  return runs;
}

/** Reads `t3 workflow start --json`: `{ run: { runId, ... }, steps }`, or a flat `{ runId }`. */
export function parseStartWorkflowOutput(raw: string): { runId: string } {
  const record = asRecord(parseJson(raw, "`t3 workflow start --json`"));
  const nested = record?.run;
  const nestedRun = asRecord(nested);
  const nestedId =
    typeof nested === "string"
      ? stringOf(nested)
      : nestedRun
        ? pickString(nestedRun, "runId", "id")
        : undefined;
  const runId = nestedId ?? (record ? pickString(record, "runId", "id") : undefined);
  if (!runId) {
    throw new T3AdapterError("INVALID_JSON", "Missing run id from `t3 workflow start --json`.");
  }
  return { runId };
}

// --- Workflow hooks CLI output (STRICTLY secret-safe) ------------------------

const HOOK_PATH_REDACTED = "/…/<redacted>";

/**
 * Reduces a hook URL or path to its fixed prefix (everything up to and including
 * the last `hooks` segment). The hook id, the secret token, any query string,
 * and any host never survive; a path without a `hooks` segment is redacted
 * whole, because any of its segments could be the token.
 */
function maskHookPath(rawPath: string): string {
  // A query string or fragment can hold its own secret; both are cut before anything else.
  let path = rawPath.split(/[?#]/, 1)[0] ?? "";
  try {
    // Absolute URLs keep only their pathname: scheme, host, and userinfo drop away.
    path = new URL(path).pathname;
  } catch {
    // Not an absolute URL — the raw string is already just a path.
  }
  const segments = path.split("/").filter((segment) => segment.length > 0);
  let markerIdx = -1;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i]!.toLowerCase() === "hooks") {
      markerIdx = i;
      break;
    }
  }
  // Without a `hooks` marker no segment is provably safe to show.
  if (markerIdx < 0) return HOOK_PATH_REDACTED;
  const preview = `/${segments.slice(0, markerIdx + 1).join("/")}${HOOK_PATH_REDACTED}`;
  // Belt and braces: the presumed token is the last segment; if it (or a query
  // marker) somehow survived, redact the whole preview instead of leaking it.
  const token = segments.at(-1) ?? "";
  if (preview.includes("?") || preview.includes("#") || (token !== "" && preview.includes(token))) {
    return HOOK_PATH_REDACTED;
  }
  return preview;
}

/**
 * True when a display value is really a URL, a path, or a machine token (long,
 * compact, identifier alphabet) rather than a human label. Such values can
 * carry secrets and are never echoed into hook summaries.
 */
function looksLikeStructuredValue(value: string): boolean {
  if (/[/?#]/.test(value)) return true;
  if (/\s/.test(value)) return false;
  return value.length >= 24 && /^[A-Za-z0-9_.=+-]+$/.test(value);
}

/**
 * Reads `t3 workflow hooks --json`, whose entries each hold their hook's secret
 * inside `path`. The output keeps only workflow, an optional display name, and
 * a masked `pathPreview` — the raw path is never echoed, and structured-looking
 * display values are dropped or skip the hook entirely.
 */
export function parseWorkflowHooks(raw: string): WorkflowHookSummary[] {
  const parsed = parseJson(raw, "`t3 workflow hooks --json`");
  const list = Array.isArray(parsed) ? parsed : asRecord(parsed)?.hooks;
  if (!Array.isArray(list)) {
    throw new T3AdapterError("INVALID_JSON", "Expected an array of workflow hooks from `t3 workflow hooks --json`.");
  }
  const hooks: WorkflowHookSummary[] = [];
  for (const entry of list) {
    const record = asRecord(entry);
    if (!record) continue;
    const explicitWorkflow = stringOf(record.workflow);
    const workflow = explicitWorkflow ?? stringOf(record.name);
    const path = pickString(record, "path", "url");
    // A token-, URL-, or path-shaped workflow value cannot be shown safely at all.
    if (!workflow || !path || looksLikeStructuredValue(workflow)) continue;
    // t3 names the trigger in `name`; when `name` had to stand in for the
    // workflow, only hook/label/id remain as display-name aliases.
    const name =
      pickString(record, "hook", "label", "id") ??
      (explicitWorkflow !== undefined ? stringOf(record.name) : undefined);
    hooks.push({
      workflow,
      ...(name !== undefined && !looksLikeStructuredValue(name) ? { name } : {}),
      pathPreview: maskHookPath(path),
      configured: true as const,
    });
  }
  return hooks;
}

// --- Token transport and storage -------------------------------------------

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return LOOPBACK_HOSTNAMES.has(host) || LOOPBACK_IPV4.test(host) || LOOPBACK_IPV4_MAPPED.test(host);
}

/**
 * The bearer token is sent to whatever `wsUrl` names, so only ws:// or wss:// URLs pointing
 * at this machine pass. `allowRemoteWs` opts into another machine, but never over clear text.
 */
export function parseThreadSnapshot(raw: string): ThreadSnapshot {
  const parsed = asRecord(parseJson(raw, "`t3 thread show --json`"));
  const thread = parsed ? asRecord(parsed.thread) : null;
  const threadId = thread ? pickString(thread, "threadId", "id") : undefined;
  if (!threadId) {
    throw new T3AdapterError("INVALID_JSON", "Missing thread id from `t3 thread show --json`.");
  }
  const rawMessages = Array.isArray(parsed?.messages) ? parsed.messages : [];
  const messages: ThreadMessageSnapshot[] = [];
  for (const item of rawMessages) {
    const rec = asRecord(item);
    if (!rec) continue;
    const role = rec.role === "assistant" ? "assistant" : rec.role === "user" ? "user" : null;
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (!role || !text) continue;
    messages.push({
      role,
      runId: typeof rec.runId === "string" ? rec.runId : undefined,
      text,
    });
  }
  return {
    threadId,
    title: thread ? pickString(thread, "title") : undefined,
    status: (thread ? pickString(thread, "status") : undefined) ?? "idle",
    updatedAt: thread ? pickString(thread, "updatedAt") : undefined,
    pendingRequestCount:
      typeof thread?.pendingRequestCount === "number" ? thread.pendingRequestCount : undefined,
    messages,
  };
}

export function assertLoopbackWsUrl(wsUrl: string, allowRemoteWs = false): string {
  let parsed: URL;
  try {
    parsed = new URL(wsUrl);
  } catch {
    throw new T3AdapterError("INSECURE_WS_URL", "T3 WebSocket URL is not a valid URL.");
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new T3AdapterError("INSECURE_WS_URL", `T3 WebSocket URL must use ws:// or wss://, got ${parsed.protocol}//.`);
  }
  if (parsed.username || parsed.password) {
    throw new T3AdapterError("INSECURE_WS_URL", "T3 WebSocket URL must not embed credentials.");
  }
  if (isLoopbackHost(parsed.hostname)) return wsUrl;
  if (!allowRemoteWs) {
    throw new T3AdapterError(
      "INSECURE_WS_URL",
      `Refusing to send the T3 token to ${parsed.host}. Pass allowRemoteWs: true to reach a T3 Code server on another machine.`,
    );
  }
  if (parsed.protocol !== "wss:") {
    throw new T3AdapterError(
      "INSECURE_WS_URL",
      `Remote T3 WebSocket URL ${parsed.host} must use wss:// so the token is never sent in clear text.`,
    );
  }
  return wsUrl;
}

function tokenFileError(err: unknown, tokenPath: string): T3AdapterError {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "ENOENT") {
    return new T3AdapterError("NO_TOKEN", `No token file at ${tokenPath}.`);
  }
  if (code === "ELOOP") {
    return new T3AdapterError("TOKEN_INSECURE", `${tokenPath} is a symbolic link; point T3BOT_T3_TOKEN_PATH at the real file.`);
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new T3AdapterError("TOKEN_INSECURE", `Cannot open ${tokenPath} safely (${detail}).`);
}

/**
 * Reads a token only from a regular file owned by this user that nobody else can read (mode 0600).
 * The file is opened with O_NOFOLLOW and checked through that same handle, so neither a symlink
 * nor a file swapped in between the checks is ever read.
 */
export async function readSecureTokenFile(tokenPath: string): Promise<string> {
  let handle: FileHandle;
  try {
    const before = await lstat(tokenPath);
    if (before.isSymbolicLink()) {
      throw Object.assign(new Error("symbolic link"), { code: "ELOOP" });
    }
    if (!before.isFile()) {
      throw new T3AdapterError("TOKEN_INSECURE", `${tokenPath} is not a regular file.`);
    }
    handle = await open(
      tokenPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    throw err instanceof T3AdapterError ? err : tokenFileError(err, tokenPath);
  }
  try {
    const info = await handle.stat();
    const uid = process.getuid?.();
    if (!info.isFile()) {
      throw new T3AdapterError("TOKEN_INSECURE", `${tokenPath} is not a regular file.`);
    }
    if (uid !== undefined) {
      if (info.uid !== uid) {
        throw new T3AdapterError("TOKEN_INSECURE", `${tokenPath} belongs to another user; the token file must be owned by the user running t3bot.`);
      }
      if ((info.mode & 0o077) !== 0) {
        throw new T3AdapterError("TOKEN_INSECURE", `${tokenPath} is readable by group or others; run chmod 600 on it.`);
      }
    }
    const token = (await handle.readFile("utf8")).trim();
    if (!token) {
      throw new T3AdapterError("NO_TOKEN", `Token file ${tokenPath} is empty.`);
    }
    return token;
  } finally {
    await handle.close();
  }
}

function assertUsableToken(token: string, source: string): string {
  if (token.length > MAX_TOKEN_LENGTH || !TOKEN_PATTERN.test(token)) {
    throw new T3AdapterError("NO_TOKEN", `${source} does not hold a usable token.`);
  }
  return token;
}

// --- Pending request shaping ------------------------------------------------

function notAnswerableReason(request: RuntimeRequest): string | null {
  if (request.responseCapability?.type !== "not_resumable") return null;
  return request.responseCapability.reason ?? "Request can no longer be answered.";
}

function asRuntimeRequest(value: unknown): RuntimeRequest | null {
  const record = asRecord(value);
  const id = record ? stringOf(record.id) : undefined;
  if (!record || !id || typeof record.kind !== "string" || typeof record.status !== "string") return null;
  const capability = asRecord(record.responseCapability);
  return {
    id,
    kind: record.kind,
    status: record.status,
    createdAt: stringOf(record.createdAt),
    summary: stringOf(record.summary),
    responseCapability: capability
      ? { type: stringOf(capability.type), reason: stringOf(capability.reason) }
      : undefined,
  };
}

function questionsOf(item: TurnItem | undefined): QuestionRecord[] {
  return arrayOf(item?.questions)
    .map(asRecord)
    .filter((question): question is QuestionRecord => question !== null);
}

function questionOptions(question: QuestionRecord): PendingQuestionOption[] {
  const options: PendingQuestionOption[] = [];
  for (const raw of arrayOf(question.options)) {
    const option = asRecord(raw);
    const label = option ? stringOf(option.label) : undefined;
    if (!option || !label) continue;
    // T3 Code's app sends an option's value when it has one, otherwise its label.
    const answer = stringOf(option.value) ?? label;
    const description = stringOf(option.description);
    options.push({ answer, label, ...(description ? { description } : {}) });
  }
  return options;
}

function accepts(kind: PendingKind, requestKind: string): boolean {
  return kind === "approval" ? APPROVAL_KINDS.has(requestKind) : requestKind === QUESTION_KIND;
}

function itemType(kind: PendingKind): string {
  return kind === "approval" ? "approval_request" : "user_input_request";
}

function describeApproval(threadId: string, request: RuntimeRequest, item: TurnItem | undefined): PendingApproval {
  return {
    requestId: request.id,
    threadId,
    kind: request.kind,
    summary: shortSummary(
      item?.summary ?? item?.title ?? item?.prompt ?? request.summary ?? `${request.kind} approval`,
    ),
    createdAt: request.createdAt ?? new Date().toISOString(),
  };
}

function describeQuestion(threadId: string, request: RuntimeRequest, item: TurnItem | undefined): PendingQuestion {
  const questions = questionsOf(item);
  const [question] = questions;
  const single = questions.length === 1;
  const prompt = questions.map((entry) => stringOf(entry.question) ?? "").join(" / ");
  return {
    requestId: request.id,
    threadId,
    kind: "user_input",
    prompt: prompt || NO_DETAILS,
    // A request with several questions cannot be answered from t3bot; T3 Code's UI can.
    options: single ? questionOptions(question) : [],
    allowCustomAnswer: single && question.allowCustomAnswer !== false,
    multiSelect: single && question.multiSelect === true,
    createdAt: request.createdAt ?? new Date().toISOString(),
  };
}

function normalizeAnswer(answer: string | string[], userApproved: boolean): string[] {
  const parts = (Array.isArray(answer) ? answer : [answer]).map((part) => {
    if (typeof part !== "string") {
      throw new T3AdapterError("INVALID_ANSWER", "The answer must be text.");
    }
    return part.trim();
  });
  if (parts.some((part) => part === "")) {
    throw new T3AdapterError("INVALID_ANSWER", "The answer text is empty.");
  }
  if (parts.some((part) => part.length > MAX_ANSWER_LENGTH)) {
    throw new T3AdapterError("INVALID_ANSWER", `The answer text is over ${MAX_ANSWER_LENGTH} characters.`);
  }
  const decisionWord = parts.find((part) => DECISION_WORDS.has(part));
  if (decisionWord !== undefined && !userApproved) {
    throw new T3AdapterError(
      "USER_APPROVAL_REQUIRED",
      `Answering a question with "${decisionWord}" needs userApproved: true, which records that a human made this decision.`,
    );
  }
  return parts;
}

function resolveQuestionAnswer(question: QuestionRecord, answers: string[]): string | string[] {
  const multiSelect = question.multiSelect === true;
  const allowCustom = question.allowCustomAnswer !== false;
  if (answers.length === 0) {
    if (multiSelect && question.required === false) return [];
    throw new T3AdapterError("INVALID_ANSWER", "This question requires an answer.");
  }
  if (!multiSelect && answers.length > 1) {
    throw new T3AdapterError("INVALID_ANSWER", "This question takes a single answer.");
  }
  const minSelections = multiSelect ? (positiveInt(question.minSelections) ?? 1) : 1;
  if (answers.length < minSelections) {
    throw new T3AdapterError(
      "INVALID_ANSWER",
      `This question needs at least ${minSelections} choices; answer it in the T3 Code UI.`,
    );
  }
  const options = questionOptions(question);
  const picks = answers.map((text) => {
    const option = options.find((candidate) => text === candidate.answer || text === candidate.label);
    if (option) return { fromOption: true, value: option.answer };
    if (!allowCustom) {
      throw new T3AdapterError("ANSWER_NOT_A_CHOICE", "This question only accepts one of its choices.");
    }
    return { fromOption: false, value: text };
  });
  if (!multiSelect) return picks[0].value;
  // T3 Code takes chosen options as an array but free text as it is.
  if (picks.length === 1 && !picks[0].fromOption) return picks[0].value;
  return [...new Set(picks.map((pick) => pick.value))];
}

function approvalReceipt(
  threadId: string,
  requestId: string,
  decision: ApprovalDecision,
  commandId: string,
  ttlMs: number,
): ApprovalReceipt {
  const issuedAt = Date.now();
  return {
    requestId,
    threadId,
    decision,
    commandId,
    issuedAt: new Date(issuedAt).toISOString(),
    expiresAt: new Date(issuedAt + ttlMs).toISOString(),
  };
}

/** Delay before retry number `failedAttempts + 1`: exponential from 1 s up to 30 s, with jitter. */
export function reconnectDelayMs(failedAttempts: number, random: () => number = Math.random): number {
  const ceiling = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** failedAttempts);
  return Math.round(ceiling * (0.5 + 0.5 * random()));
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal?.aborted) done();
    else signal?.addEventListener("abort", done, { once: true });
  });
}

// --- Shell stream items -------------------------------------------------------

function pendingRequestOf(value: unknown): T3ShellThread["pendingRuntimeRequest"] {
  const request = asRecord(value);
  const id = request ? stringOf(request.id) : undefined;
  if (!request || !id) return null;
  const kind = stringOf(request.kind);
  return { id, ...(kind ? { kind } : {}) };
}

/** Threads of one chunk's snapshot items. T3 Code sends its shell snapshot and an empty project snapshot together. */
function shellThreadsOf(snapshotItems: Array<Record<string, unknown>>): ShellThread[] {
  const threads = new Map<string, ShellThread>();
  for (const snapshotItem of snapshotItems) {
    const snapshot = asRecord(snapshotItem.snapshot);
    const listed = snapshot?.threads;
    if (snapshotItem.ids !== undefined || (listed !== undefined && !Array.isArray(listed))) {
      throw new T3AdapterError("T3_PROTOCOL", "T3 Code sent a shell snapshot in a format t3bot cannot read.");
    }
    for (const raw of arrayOf(listed)) {
      const thread = asRecord(raw);
      const id = thread ? stringOf(thread.id) : undefined;
      if (!thread || !id) continue;
      threads.set(id, {
        id,
        title: stringOf(thread.title),
        pendingRuntimeRequest: asRecord(thread.pendingRuntimeRequest),
      });
    }
  }
  return [...threads.values()];
}

function snapshotEvent(snapshotItems: Array<Record<string, unknown>>): T3ShellEvent {
  const threads = shellThreadsOf(snapshotItems).map((thread) => ({
    id: thread.id,
    ...(thread.title ? { title: thread.title } : {}),
    pendingRuntimeRequest: pendingRequestOf(thread.pendingRuntimeRequest),
  }));
  return { type: "snapshot", threads };
}

function shellItemToEvent(item: Record<string, unknown>): T3ShellEvent | null {
  const kind = stringOf(item.kind);
  switch (kind) {
    case "thread.updated": {
      const thread = asRecord(item.thread);
      const threadId = thread ? stringOf(thread.id) : stringOf(item.threadId);
      return { type: "change", kind, threadId, pending: pendingRequestOf(thread?.pendingRuntimeRequest) };
    }
    case "thread.patched": {
      const patch = asRecord(item.patch);
      return {
        type: "change",
        kind,
        threadId: stringOf(item.threadId),
        ...(patch && "pendingRuntimeRequest" in patch
          ? { pending: pendingRequestOf(patch.pendingRuntimeRequest) }
          : {}),
      };
    }
    case "thread.removed":
      return { type: "change", kind, threadId: stringOf(item.threadId), pending: null };
    default:
      return kind ? { type: "change", kind } : null;
  }
}

/**
 * Minimal RPC client speaking T3 Code's orchestrationProtocol=2 WebSocket wire format.
 * Isolated here so upstream protocol updates only affect this module.
 */
class T3WsClient {
  private readonly ws: WebSocket;
  private readonly handlers = new Map<string, (message: RpcMessage) => void>();
  private failure: T3AdapterError | null = null;
  private nextId = 1;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      let messages: unknown[];
      try {
        const decoded = JSON.parse(String(event.data));
        messages = Array.isArray(decoded) ? decoded : [decoded];
      } catch {
        this.fail(new T3AdapterError("T3_PROTOCOL", "T3 Code sent a message that is not JSON."));
        return;
      }
      for (const message of messages) this.route(message);
    });
    ws.addEventListener("close", (event) => {
      this.fail(new T3AdapterError("WS_CLOSED", `WebSocket closed (code ${event.code}).`));
    });
    ws.addEventListener("error", () => {
      this.fail(new T3AdapterError("WS_ERROR", "WebSocket error."));
    });
  }

  static async connect(wsUrl: string, token: string, timeoutMs = CONNECT_TIMEOUT_MS): Promise<T3WsClient> {
    const WebSocketWithHeaders = WebSocket as unknown as new (
      url: string,
      init?: { headers?: Record<string, string> },
    ) => WebSocket;
    const ws = new WebSocketWithHeaders(wsUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });

    const connected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new T3AdapterError("WS_TIMEOUT", `Timed out connecting to ${wsUrl}`)),
        timeoutMs,
      );
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new T3AdapterError("WS_CONNECT_FAILED", `Could not connect to T3 Code at ${wsUrl}`));
      }, { once: true });
      ws.addEventListener("close", () => {
        clearTimeout(timer);
        reject(new T3AdapterError("WS_CONNECT_FAILED", `The connection to ${wsUrl} closed before it opened.`));
      }, { once: true });
    });
    try {
      await connected;
    } catch (err) {
      closeQuietly(ws);
      throw err;
    }
    return new T3WsClient(ws);
  }

  private register(handler: (message: RpcMessage) => void): string {
    const id = String(this.nextId++);
    this.handlers.set(id, handler);
    return id;
  }

  private route(message: unknown): void {
    const envelope = asRecord(message) as RpcEnvelope | null;
    if (!envelope) {
      this.fail(new T3AdapterError("T3_PROTOCOL", "T3 Code sent a malformed message."));
      return;
    }
    const id = stringOf(envelope.requestId);
    const handler = id === undefined ? undefined : this.handlers.get(id);
    if (envelope._tag === "Defect") {
      const error = new T3AdapterError("T3_PROTOCOL", `T3 Code rejected a request: ${String(envelope.defect).slice(0, 500)}`);
      if (id !== undefined && handler) {
        this.handlers.delete(id);
        handler({ _tag: "LocalError", error });
      } else {
        this.fail(error);
      }
      return;
    }
    if (handler) handler(envelope);
  }

  private fail(error: T3AdapterError): void {
    if (this.failure) return;
    this.failure = error;
    const pending = [...this.handlers.values()];
    this.handlers.clear();
    for (const handler of pending) handler({ _tag: "LocalError", error });
  }

  private notOpen(): T3AdapterError {
    return this.failure ?? new T3AdapterError("WS_CLOSED", "WebSocket is not open.");
  }

  private trySend(payload: Record<string, unknown>): boolean {
    if (this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  call<T = unknown>(tag: string, payload: Record<string, unknown>, timeoutMs = RPC_TIMEOUT_MS): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const id = this.register((message) => {
        if (message._tag === "Chunk") return;
        clearTimeout(timer);
        this.handlers.delete(id);
        if (message._tag === "Exit") {
          try {
            resolve(parseExitValue(message.exit) as T);
          } catch (err) {
            reject(err);
          }
        } else if (isLocalError(message)) {
          reject(message.error);
        } else {
          reject(new T3AdapterError("T3_PROTOCOL", `T3 Code answered ${tag} with an unexpected message.`));
        }
      });
      timer = setTimeout(() => {
        this.handlers.delete(id);
        reject(new T3AdapterError("RPC_TIMEOUT", `T3 Code did not answer ${tag} within ${timeoutMs} ms.`));
      }, timeoutMs);
      if (!this.trySend({ _tag: "Request", id, tag, payload, headers: [] })) {
        clearTimeout(timer);
        this.handlers.delete(id);
        reject(this.notOpen());
      }
    });
  }

  /**
   * Starts a server stream. Every chunk is acknowledged unless `onValues` asks for an interrupt,
   * which ends the stream; T3 Code sends the next chunk only after each acknowledgement.
   */
  openStream(
    tag: string,
    payload: Record<string, unknown>,
    onValues: (values: unknown[]) => "ack" | "interrupt",
  ): T3Stream {
    let resolveEnded!: () => void;
    let rejectEnded!: (error: Error) => void;
    const ended = new Promise<void>((resolve, reject) => {
      resolveEnded = resolve;
      rejectEnded = reject;
    });
    let grace: ReturnType<typeof setTimeout> | undefined;
    let interruptRequested = false;
    let interruptSent = false;
    const finish = (error?: Error): void => {
      clearTimeout(grace);
      this.handlers.delete(id);
      if (error) rejectEnded(error);
      else resolveEnded();
    };
    const id = this.register((message) => {
      if (message._tag === "Chunk") {
        let next: "ack" | "interrupt" = "ack";
        try {
          if (Array.isArray(message.values)) next = onValues(message.values);
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        // onValues may itself have interrupted the stream, e.g. from an abort listener.
        if (next === "interrupt" || interruptRequested) stream.interrupt();
        else if (!this.trySend({ _tag: "Ack", requestId: id })) this.fail(this.notOpen());
        return;
      }
      if (message._tag === "Exit") {
        // T3 Code acknowledges an interrupt with an Exit whose cause is tagged "Interrupt".
        if (interruptRequested) {
          finish();
          return;
        }
        try {
          parseExitValue(message.exit);
          finish();
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
        return;
      }
      finish(isLocalError(message) ? message.error : new T3AdapterError("T3_PROTOCOL", "T3 Code sent an unexpected message."));
    });
    const stream: T3Stream = {
      id,
      ended,
      interrupt: () => {
        interruptRequested = true;
        if (interruptSent || !this.handlers.has(id)) return;
        if (!this.trySend({ _tag: "Interrupt", requestId: id })) return;
        interruptSent = true;
        // T3 Code answers an interrupt with Exit; never wait for it for long.
        grace = setTimeout(() => finish(), INTERRUPT_GRACE_MS);
      },
    };
    if (!this.trySend({ _tag: "Request", id, tag, payload, headers: [] })) finish(this.notOpen());
    return stream;
  }

  /** First snapshot of the shell stream, which is interrupted right after. */
  shellSnapshot(timeoutMs = RPC_TIMEOUT_MS): Promise<{ threads: ShellThread[] }> {
    return new Promise<{ threads: ShellThread[] }>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stream = this.openStream("orchestration.subscribeShell", {}, (values) => {
        const snapshots = values
          .map(asRecord)
          .filter((item): item is Record<string, unknown> => item?.kind === "snapshot");
        if (snapshots.length === 0) return "ack";
        settled = true;
        clearTimeout(timer);
        resolve({ threads: shellThreadsOf(snapshots) });
        return "interrupt";
      });
      const miss = (error: Error): void => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      stream.ended.then(
        () => miss(new T3AdapterError("T3_PROTOCOL", "T3 Code ended the shell stream before sending a snapshot.")),
        miss,
      );
      if (settled) return;
      timer = setTimeout(() => {
        stream.interrupt();
        miss(new T3AdapterError("RPC_TIMEOUT", `T3 Code sent no shell snapshot within ${timeoutMs} ms.`));
      }, timeoutMs);
    });
  }

  close(): void {
    closeQuietly(this.ws);
    this.fail(new T3AdapterError("WS_CLOSED", "WebSocket closed by t3bot."));
  }
}

function closeQuietly(ws: WebSocket): void {
  try {
    ws.close();
  } catch {
    // The socket can already be gone during teardown.
  }
}

const MAX_CLI_DETAIL_CHARS = 500;

/**
 * The provider's own failure output — never the command line Node echoes into
 * `err.message`, because that line carries the user's prompt or message. When
 * the output is long, its tail survives: that is where a provider's verdict
 * (rate limit, quota) usually lands.
 */
function cliFailureDetail(err: unknown): string {
  const rec = err as { stderr?: unknown; stdout?: unknown; code?: unknown; killed?: unknown } | null;
  const stderr = typeof rec?.stderr === "string" ? rec.stderr.trim() : "";
  const stdout = typeof rec?.stdout === "string" ? rec.stdout.trim() : "";
  const output = stderr || stdout;
  if (output !== "") return output.length > MAX_CLI_DETAIL_CHARS ? output.slice(-MAX_CLI_DETAIL_CHARS) : output;
  if (rec?.killed) return "command timed out";
  if (typeof rec?.code === "number") return `command exited with code ${rec.code}`;
  // String codes are spawn errors ("spawn /path ENOENT"); they never carry user arguments.
  return err instanceof Error ? err.message : String(err);
}

export class LocalT3Adapter implements T3Adapter {
  private readonly cli: string;
  private readonly baseDir?: string;
  private readonly wsUrl: string;
  private readonly allowRemoteWs: boolean;
  private readonly tokenPath?: string;
  private readonly inlineToken?: string;
  private readonly mcpUrl: string;
  private readonly mcpTokenPath?: string;
  private readonly inlineMcpToken?: string;
  private readonly commandTimeoutMs: number;
  private readonly approvalReceiptTtlMs: number;

  constructor(config: T3AdapterConfig = {}) {
    this.cli = config.cli ?? process.env.T3BOT_T3_CLI ?? "t3";
    this.baseDir = config.baseDir ?? process.env.T3BOT_T3_BASE_DIR;
    this.wsUrl =
      config.wsUrl ??
      process.env.T3BOT_T3_WS_URL ??
      "ws://127.0.0.1:3773/ws?orchestrationProtocol=2";
    this.allowRemoteWs = config.allowRemoteWs === true;
    this.tokenPath = config.tokenPath ?? process.env.T3BOT_T3_TOKEN_PATH;
    this.inlineToken = config.token ?? process.env.T3BOT_T3_TOKEN;
    this.mcpUrl = config.mcpUrl ?? process.env.T3BOT_T3_MCP_URL ?? "http://127.0.0.1:3773/mcp";
    this.mcpTokenPath = config.mcpTokenPath ?? process.env.T3BOT_T3_MCP_TOKEN_PATH;
    this.inlineMcpToken = config.mcpToken ?? process.env.T3BOT_T3_MCP_TOKEN;
    this.commandTimeoutMs = config.commandTimeoutMs ?? 30_000;
    this.approvalReceiptTtlMs = positiveInt(config.approvalReceiptTtlMs) ?? DEFAULT_RECEIPT_TTL_MS;
  }

  private async runCli(args: string[]): Promise<string> {
    const fullArgs = this.baseDir ? [...args, "--base-dir", this.baseDir] : args;
    try {
      const { stdout } = await execFileAsync(this.cli, fullArgs, {
        timeout: this.commandTimeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      });
      return stdout.trim();
    } catch (err) {
      // Only the verb survives in the command label; positional payloads
      // (prompt, message, input JSON) never echo into the error text.
      const detail = cliFailureDetail(err);
      throw new T3AdapterError("CLI_FAILED", `t3 ${args.slice(0, 2).join(" ")} failed: ${detail}`, detail);
    }
  }

  private async resolveToken(): Promise<string> {
    if (this.inlineToken?.trim()) return assertUsableToken(this.inlineToken.trim(), "T3BOT_T3_TOKEN");
    if (!this.tokenPath) {
      throw new T3AdapterError(
        "NO_TOKEN",
        "Set T3BOT_T3_TOKEN or T3BOT_T3_TOKEN_PATH to use WebSocket approval operations.",
      );
    }
    return assertUsableToken(await readSecureTokenFile(this.tokenPath), `Token file ${this.tokenPath}`);
  }

  private async connect(): Promise<T3WsClient> {
    const wsUrl = assertLoopbackWsUrl(this.wsUrl, this.allowRemoteWs);
    return T3WsClient.connect(wsUrl, await this.resolveToken());
  }

  private async withRpc<T>(fn: (rpc: T3WsClient) => Promise<T>): Promise<T> {
    const rpc = await this.connect();
    try {
      return await fn(rpc);
    } finally {
      rpc.close();
    }
  }

  async health(): Promise<{ ok: boolean; version?: string; detail?: string }> {
    try {
      const versionOut = await this.runCli(["--version"]);
      const version = versionOut.replace(/^t3\s+/, "").trim() || versionOut;
      const statusOut = await this.runCli(["status"]);
      return { ok: true, version, detail: statusOut.split("\n")[0] };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  async listWorkflows(): Promise<Array<{ name: string }>> {
    const names = new Set<string>();
    for (const run of await this.listWorkflowRuns()) names.add(run.workflow);
    return [...names].map((name) => ({ name }));
  }

  async listWorkflowRuns(): Promise<WorkflowRun[]> {
    return parseWorkflowRuns(await this.runCli(["workflow", "list", "--json"]));
  }

  async listWorkflowHooks(): Promise<WorkflowHookSummary[]> {
    return parseWorkflowHooks(await this.runCli(["workflow", "hooks", "--json"]));
  }

  async startWorkflow(
    name: string,
    key: string,
    input: Record<string, unknown> = {},
  ): Promise<{ runId: string }> {
    const raw = await this.runCli([
      "workflow",
      "start",
      name,
      "--key",
      key,
      "--input",
      JSON.stringify(input),
      "--json",
    ]);
    return parseStartWorkflowOutput(raw);
  }

  async startThread(
    project: string,
    prompt: string,
    model?: ModelPreference,
    title?: string,
  ): Promise<{ threadId: string }> {
    const args = ["thread", "start", project, prompt, "--json"];
    if (typeof title === "string" && title.trim().length > 0) {
      args.push("--title", title.trim());
    }
    if (model?.provider && model?.model) {
      args.push("--provider", model.provider, "--model", model.model);
      for (const [k, v] of Object.entries(model.options ?? {})) {
        args.push("--option", `${k}=${String(v)}`);
      }
    }
    const raw = await this.runCli(args);
    const parsed = asRecord(parseJson(raw, "`t3 thread start --json`"));
    const threadId = parsed ? pickString(parsed, "threadId", "id") : undefined;
    if (!threadId) {
      throw new T3AdapterError("INVALID_JSON", "Missing thread id from `t3 thread start --json`.");
    }
    return { threadId };
  }

  async sendToThread(threadId: string, message: string): Promise<void> {
    await this.runCli(["thread", "send", threadId, message, "--json"]);
  }

  private assertSafeMcpUrl(rawUrl: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new T3AdapterError("INSECURE_MCP_URL", `Invalid T3 MCP URL: ${rawUrl}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new T3AdapterError("INSECURE_MCP_URL", `Unsupported T3 MCP scheme: ${parsed.protocol}`);
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
    if (!isLoopback && (!this.allowRemoteWs || parsed.protocol !== "https:")) {
      throw new T3AdapterError(
        "INSECURE_MCP_URL",
        `Refusing to send T3 MCP credentials to non-loopback origin ${parsed.origin}.`,
      );
    }
    return parsed;
  }

  private async resolveMcpToken(): Promise<string> {
    if (this.inlineMcpToken?.trim()) return this.inlineMcpToken.trim();
    if (this.mcpTokenPath) return readSecureTokenFile(this.mcpTokenPath);
    throw new T3AdapterError("NO_MCP_TOKEN", "No T3 MCP credential configured (T3BOT_T3_MCP_TOKEN_PATH).");
  }

  private async mcpRpc(
    mcpUrl: URL,
    token: string,
    method: string,
    params: Record<string, unknown>,
    id: number,
    sessionId?: string | null,
  ): Promise<{ sessionId: string | null; result: Record<string, unknown> }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    const res = await fetch(mcpUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(this.commandTimeoutMs),
    });
    const nextSessionId = res.headers.get("mcp-session-id") ?? sessionId ?? null;
    const raw = await res.text();
    if (!res.ok) {
      throw new T3AdapterError("MCP_HTTP_ERROR", `T3 MCP ${method} failed (${res.status}): ${raw.slice(0, 300)}`);
    }
    const dataLine =
      raw
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5)
        .trim() ?? raw;
    const envelope = asRecord(parseJson(dataLine, `T3 MCP ${method}`));
    if (!envelope) throw new T3AdapterError("INVALID_JSON", `Malformed T3 MCP ${method} response.`);
    if (envelope.error) {
      const errObj = asRecord(envelope.error);
      throw new T3AdapterError(
        "MCP_ERROR",
        `T3 MCP ${method} error: ${typeof errObj?.message === "string" ? errObj.message : JSON.stringify(envelope.error)}`,
      );
    }
    const result = asRecord(envelope.result);
    if (!result) throw new T3AdapterError("INVALID_JSON", `Missing result from T3 MCP ${method}.`);
    if (result.isError === true) {
      const content = Array.isArray(result.content) ? asRecord(result.content[0]) : undefined;
      const errText = typeof content?.text === "string" ? content.text : "T3 MCP tool returned an error.";
      throw new T3AdapterError("MCP_TOOL_ERROR", errText.slice(0, 400));
    }
    return { sessionId: nextSessionId, result };
  }

  async sendAttachmentsToThread(
    threadId: string,
    message: string,
    attachments: T3AttachmentUpload[],
  ): Promise<void> {
    if (!threadId.trim()) {
      throw new T3AdapterError("INVALID_THREAD_ID", "Thread id must be a non-empty string.");
    }
    if (attachments.length === 0) {
      await this.sendToThread(threadId, message);
      return;
    }
    if (attachments.length > 8) {
      throw new T3AdapterError("INVALID_JSON", "T3 Code accepts at most 8 attachments per message.");
    }
    const mcpUrl = this.assertSafeMcpUrl(this.mcpUrl);
    const token = await this.resolveMcpToken();
    const init = await this.mcpRpc(
      mcpUrl,
      token,
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "t3bot", version: "0.3.0" },
      },
      1,
    );
    const sessionId = init.sessionId;
    const preparedIds: string[] = [];
    const sentRefs: Array<{ type: "image" | "file"; id: string; name: string; mimeType: string; sizeBytes: number }> = [];
    let rpcId = 2;

    const extractToolJson = (result: Record<string, unknown>): Record<string, unknown> => {
      const structured = asRecord(result.structuredContent);
      if (structured) return structured;
      const content = Array.isArray(result.content) ? asRecord(result.content[0]) : undefined;
      if (typeof content?.text === "string") {
        const parsed = asRecord(parseJson(content.text, "T3 MCP tool result"));
        if (parsed) return parsed;
      }
      throw new T3AdapterError("INVALID_JSON", "Could not parse T3 MCP tool result.");
    };

    try {
      for (const file of attachments) {
        const prep = await this.mcpRpc(
          mcpUrl,
          token,
          "tools/call",
          {
            name: "t3_attachment_prepare_upload",
            arguments: {
              upload: {
                type: file.type,
                name: file.name,
                mimeType: file.mimeType,
                sizeBytes: file.bytes.byteLength,
              },
            },
          },
          rpcId++,
          sessionId,
        );
        const data = extractToolJson(prep.result);
        const attachmentId = pickString(data, "attachmentId", "id");
        const rawUploadUrl =
          pickString(data, "uploadUrl") ??
          (typeof data.relativeUrl === "string" ? new URL(data.relativeUrl, mcpUrl.origin).toString() : undefined);
        if (!attachmentId || !rawUploadUrl) {
          throw new T3AdapterError("INVALID_JSON", "Missing attachmentId or uploadUrl from T3 MCP.");
        }
        preparedIds.push(attachmentId);
        const targetUrl = new URL(rawUploadUrl, mcpUrl.origin);
        if (targetUrl.origin !== mcpUrl.origin) {
          throw new T3AdapterError("INSECURE_MCP_URL", "Upload URL origin mismatch.");
        }
        const uploadRes = await fetch(targetUrl, {
          method: "POST",
          headers: {
            "Content-Type": file.mimeType,
            "Content-Length": String(file.bytes.byteLength),
          },
          body: file.bytes,
          signal: AbortSignal.timeout(this.commandTimeoutMs),
        });
        if (!uploadRes.ok) {
          throw new T3AdapterError(
            "UPLOAD_FAILED",
            `T3 attachment upload failed (${uploadRes.status}) for ${file.name}.`,
          );
        }
        sentRefs.push({
          type: file.type,
          id: attachmentId,
          name: file.name,
          mimeType: file.mimeType,
          sizeBytes: file.bytes.byteLength,
        });
      }

      await this.mcpRpc(
        mcpUrl,
        token,
        "tools/call",
        {
          name: "t3_thread_send_attachments",
          arguments: {
            threadId,
            clientRequestId: `t3bot-${randomUUID()}`,
            message,
            attachments: sentRefs,
          },
        },
        rpcId++,
        sessionId,
      );
    } catch (err) {
      for (const id of preparedIds) {
        await this.mcpRpc(
          mcpUrl,
          token,
          "tools/call",
          { name: "t3_attachment_discard", arguments: { attachmentId: id } },
          rpcId++,
          sessionId,
        ).catch(() => {});
      }
      throw err;
    }
  }

  async settleThread(threadId: string): Promise<void> {
    if (!threadId || !threadId.trim()) {
      throw new T3AdapterError("INVALID_THREAD_ID", "Thread id must be a non-empty string.");
    }
    await this.runCli(["thread", "settle", threadId.trim(), "--json"]);
  }

  async getThread(threadId: string, messageLimit = 40): Promise<ThreadSnapshot> {
    const raw = await this.runCli([
      "thread",
      "show",
      threadId,
      "--messages",
      String(messageLimit),
      "--json",
    ]);
    return parseThreadSnapshot(raw);
  }

  /** Visits every pending request of `kind`; stops early once `visit` returns true. */
  private async forEachPending(
    rpc: T3WsClient,
    kind: PendingKind,
    visit: (found: FoundRequest) => boolean,
  ): Promise<void> {
    const { threads } = await rpc.shellSnapshot();
    for (const thread of threads) {
      if (!thread.pendingRuntimeRequest) continue;
      const projection = asRecord(await rpc.call("orchestration.getThreadProjection", { threadId: thread.id }));
      const items = new Map<string, TurnItem>();
      for (const raw of arrayOf(projection?.turnItems)) {
        const item = asRecord(raw);
        const requestId = item ? stringOf(item.requestId) : undefined;
        if (item && requestId && item.type === itemType(kind)) items.set(requestId, item as TurnItem);
      }
      for (const raw of arrayOf(projection?.runtimeRequests)) {
        const request = asRuntimeRequest(raw);
        if (!request || request.status !== "pending" || !accepts(kind, request.kind)) continue;
        if (visit({ threadId: thread.id, request, item: items.get(request.id) })) return;
      }
    }
  }

  async listPendingApprovals(): Promise<PendingApproval[]> {
    return this.withRpc(async (rpc) => {
      const pending: PendingApproval[] = [];
      await this.forEachPending(rpc, "approval", ({ threadId, request, item }) => {
        pending.push(describeApproval(threadId, request, item));
        return false;
      });
      return pending;
    });
  }

  async listPendingQuestions(): Promise<PendingQuestion[]> {
    return this.withRpc(async (rpc) => {
      const pending: PendingQuestion[] = [];
      await this.forEachPending(rpc, "question", ({ threadId, request, item }) => {
        pending.push(describeQuestion(threadId, request, item));
        return false;
      });
      return pending;
    });
  }

  private async findPending(rpc: T3WsClient, requestId: string, kind: PendingKind): Promise<FoundRequest | null> {
    let found: FoundRequest | null = null;
    await this.forEachPending(rpc, kind, (candidate) => {
      if (candidate.request.id !== requestId) return false;
      found = candidate;
      return true;
    });
    return found;
  }

  async respondToApproval(
    requestId: string,
    decision: ApprovalDecision,
    userApproved: boolean,
  ): Promise<ApprovalReceipt> {
    if (!userApproved) {
      throw new T3AdapterError(
        "USER_APPROVAL_REQUIRED",
        "Refusing to answer an approval without explicit user confirmation.",
      );
    }
    const mapped = DECISION_MAP[decision];
    if (!mapped) {
      throw new T3AdapterError("INVALID_DECISION", `Unsupported approval decision: ${String(decision)}`);
    }
    return this.withRpc(async (rpc) => {
      const found = await this.findPending(rpc, requestId, "approval");
      if (!found) throw new T3AdapterError("REQUEST_NOT_FOUND", `No pending approval found for ${requestId}.`);
      const stalled = notAnswerableReason(found.request);
      if (stalled) throw new T3AdapterError("NOT_ANSWERABLE", stalled);
      if (!found.item) {
        throw new T3AdapterError(
          "DETAILS_UNAVAILABLE",
          "Missing approval details from T3 Code; answer it in the T3 Code UI.",
        );
      }
      const offered = arrayOf(found.item.options)
        .map((option) => stringOf(asRecord(option)?.decision))
        .filter((option): option is string => option !== undefined);
      if (offered.length > 0 && !offered.includes(mapped)) {
        throw new T3AdapterError(
          "DECISION_NOT_OFFERED",
          `Decision ${mapped} is not offered for request ${requestId}.`,
        );
      }
      const commandId = `t3bot:${randomUUID()}`;
      await rpc.call("orchestration.dispatchCommand", {
        type: "runtime-request.respond",
        commandId,
        threadId: found.threadId,
        requestId,
        decision: mapped,
      });
      return approvalReceipt(found.threadId, requestId, decision, commandId, this.approvalReceiptTtlMs);
    });
  }

  async answerQuestion(
    requestId: string,
    answer: string | string[],
    userApproved: boolean,
  ): Promise<QuestionAnswer> {
    const answers = normalizeAnswer(answer, userApproved);
    return this.withRpc(async (rpc) => {
      const found = await this.findPending(rpc, requestId, "question");
      if (!found) throw new T3AdapterError("REQUEST_NOT_FOUND", `No pending question found for ${requestId}.`);
      const stalled = notAnswerableReason(found.request);
      if (stalled) throw new T3AdapterError("NOT_ANSWERABLE", stalled);
      const questions = questionsOf(found.item);
      if (!found.item || questions.length === 0) {
        throw new T3AdapterError(
          "DETAILS_UNAVAILABLE",
          "Missing question details from T3 Code; answer it in the T3 Code UI.",
        );
      }
      if (questions.length !== 1) {
        throw new T3AdapterError(
          "MULTI_QUESTION",
          `Request ${requestId} has ${questions.length} questions; one answer cannot cover them. Answer it in the T3 Code UI.`,
        );
      }
      const questionId = stringOf(questions[0].id);
      if (!questionId) {
        throw new T3AdapterError("DETAILS_UNAVAILABLE", "T3 Code did not say which question to answer; answer it in the T3 Code UI.");
      }
      const sent: Record<string, string | string[]> = {
        [questionId]: resolveQuestionAnswer(questions[0], answers),
      };
      const commandId = `t3bot:${randomUUID()}`;
      await rpc.call("orchestration.dispatchCommand", {
        type: "runtime-request.respond",
        commandId,
        threadId: found.threadId,
        requestId,
        answers: sent,
      });
      return { requestId, threadId: found.threadId, answers: sent };
    });
  }

  async getUsage(): Promise<UsageSnapshot> {
    const raw = await this.runCli(["usage", "limits"]);
    return {
      raw: parseJson(raw, "`t3 usage limits`"),
      fetchedAt: new Date().toISOString(),
    };
  }

  /** Keeps one `orchestration.subscribeShell` stream open until `signal` is aborted. */
  async subscribeEvents(onEvent: (event: T3ShellEvent) => void, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const wsUrl = assertLoopbackWsUrl(this.wsUrl, this.allowRemoteWs);
    await this.resolveToken();
    const emit = (event: T3ShellEvent) => {
      try {
        onEvent(event);
      } catch (err) {
        // A listener bug must not take the subscription down with it.
        queueMicrotask(() => {
          throw err;
        });
      }
    };
    let failures = 0;
    while (!signal?.aborted) {
      try {
        // The token file is read again on every attempt so a renewed token is picked up.
        const rpc = await T3WsClient.connect(wsUrl, await this.resolveToken());
        try {
          if (!signal?.aborted) await this.followShell(rpc, emit, signal);
        } finally {
          rpc.close();
        }
        return;
      } catch (err) {
        // A protocol mismatch does not heal by retrying; a lost connection does.
        if (signal?.aborted || (err instanceof T3AdapterError && err.code === "T3_PROTOCOL")) throw err;
        const retryInMs = reconnectDelayMs(failures);
        failures += 1;
        emit({
          type: "reconnecting",
          attempt: failures,
          retryInMs,
          detail: err instanceof Error ? err.message : String(err),
        });
        await delay(retryInMs, signal);
      }
    }
  }

  private followShell(rpc: T3WsClient, emit: (event: T3ShellEvent) => void, signal?: AbortSignal): Promise<void> {
    emit({ type: "connected" });
    return new Promise<void>((resolve, reject) => {
      const openStream = (): void => {
        let restart = false;
        const stream = rpc.openStream("orchestration.subscribeShell", {}, (values) => {
          const snapshots: Array<Record<string, unknown>> = [];
          for (const raw of values) {
            const item = asRecord(raw);
            if (item?.kind === "snapshot") {
              snapshots.push(item);
              continue;
            }
            // T3 Code asks for a fresh subscription when it can no longer stream from the client's position.
            if (item?.kind === "snapshot-required") restart = true;
            const event = item ? shellItemToEvent(item) : null;
            if (event) emit(event);
          }
          if (snapshots.length > 0) emit(snapshotEvent(snapshots));
          return restart ? "interrupt" : "ack";
        });
        const onAbort = () => stream.interrupt();
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) stream.interrupt();
        stream.ended.then(
          () => {
            signal?.removeEventListener("abort", onAbort);
            if (signal?.aborted) resolve();
            else if (restart) openStream();
            else reject(new T3AdapterError("WS_CLOSED", "T3 Code ended the shell stream."));
          },
          (err: Error) => {
            signal?.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      };
      openStream();
    });
  }
}

export function createT3Adapter(config?: T3AdapterConfig): T3Adapter {
  return new LocalT3Adapter(config);
}
