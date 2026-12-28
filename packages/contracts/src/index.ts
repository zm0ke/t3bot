export type ActionTier = "read" | "draft" | "commit";

export type BotStatus = "idle" | "working" | "waiting_input" | "waiting_approval" | "error";

export type BrowserGear = "none" | "read" | "interactive";

export interface BrowserPolicy {
  gear: BrowserGear;
  /** Read-only gear (e.g., blood-browser) must never receive cookies or credentials. */
  allowCredentials: boolean;
  allowedDomains?: string[];
  driver?: "blood-browser" | "chromium-novnc";
}

export interface VaultPolicy {
  driver: "none" | "1password";
  /** Reference name only — never store tokens or secret values in bot profiles. */
  accountRef?: string;
  allowedVaults?: string[];
  requireApprovalOnUse: boolean;
}

export interface ModelPreference {
  /** Leave unset to inherit T3 Code's active default dynamically. */
  provider?: string;
  model?: string;
  options?: Record<string, string | number | boolean>;
}

export interface BotProfile {
  id: string;
  name: string;
  role: string;
  avatar?: string;
  /** CSS color used for the bot's avatar ring and accents in the UI. */
  botColor?: string;
  description: string;
  model?: ModelPreference;
  /** Second model the kernel may switch to exactly once when the primary hits a rate limit. */
  fallbackModel?: ModelPreference;
  /** T3 Code project path or id used as execution context when needed. */
  t3Project?: string;
  allowedTiers: ActionTier[];
  approvalRequiredTiers: ActionTier[];
  workflows: string[];
  browser: BrowserPolicy;
  vault: VaultPolicy;
}

export interface BotMemoryEntry {
  id: string;
  botId: string;
  text: string;
  /** Verified standing memory may only originate from the human owner (never untrusted tool/web output). */
  source: "user";
  createdAt: string;
}

export interface Mission {
  id: string;
  botId: string;
  title: string;
  status: BotStatus;
  t3ThreadId?: string;
  /** Earlier T3 Code thread ids settled when this mission rolled over into a fresh thread. */
  previousThreadIds?: string[];
  /** Hash of the bot/runtime config active when `t3ThreadId` was started. */
  threadConfigHash?: string;
  t3WorkflowRunId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CardAction {
  id: string;
  label: string;
  style?: "primary" | "secondary" | "danger";
}

interface BaseCard {
  id: string;
  missionId: string;
  botId: string;
  title: string;
  createdAt: string;
}

export interface InfoCard extends BaseCard {
  kind: "info";
  summary: string;
  facts?: Array<{ label: string; value: string }>;
}

export interface ChoiceOption {
  id: string;
  title: string;
  subtitle?: string;
  meta?: Array<{ label: string; value: string }>;
  url?: string;
  /** Set when the bot recommends this option; `reason` explains why in one sentence. */
  recommended?: boolean;
  reason?: string;
}

export interface ChoiceCard extends BaseCard {
  kind: "choice";
  options: ChoiceOption[];
  selectedOptionId?: string;
}

export interface DraftCard extends BaseCard {
  kind: "draft";
  channel: "email" | "message" | "post" | "document";
  recipient?: string;
  subject?: string;
  body: string;
  actions: CardAction[];
}

/** Who or what brought an approval-worthy action into existence; kept on the card and its receipts for audit. */
export type ActionInitiator = "person" | "routine" | "handoff" | "unknown";

export interface ApprovalCard extends BaseCard {
  kind: "approval";
  tier: ActionTier;
  reason: string;
  target?: string;
  requestId: string;
  decision?: ApprovalDecision;
  /** Instant after which the card lapses; the request must then be answered in T3 Code. */
  expiresAt?: string;
  /** Vault item whose use this approval covers. A reference only — never the secret itself. */
  vaultRef?: { driver: "1password"; vault: string; item: string };
  /** Deterministic SHA-256 over the exact content this approval authorizes (e.g. the final draft text). */
  contentHash?: string;
  /** The exact text `contentHash` binds, capped at 2000 chars, so Hold-to-Confirm reviews what was hashed. */
  draftPreview?: string;
  /** Origin of the underlying action; carried into receipts and audit notes when the card is decided. */
  initiator?: ActionInitiator;
}

export interface ProgressCard extends BaseCard {
  kind: "progress";
  steps: Array<{
    id: string;
    label: string;
    status: "pending" | "active" | "done" | "failed";
  }>;
}

export interface LiveScreenCard extends BaseCard {
  kind: "live_screen";
  driver: "chromium-novnc";
  streamUrl: string;
  requiresHumanTakeover: boolean;
  reason?: string;
}

export interface LinkCard extends BaseCard {
  kind: "link";
  label: string;
  url: string;
  target: "external" | "t3code";
}

export type Card =
  | InfoCard
  | ChoiceCard
  | DraftCard
  | ApprovalCard
  | ProgressCard
  | LiveScreenCard
  | LinkCard;

/** Single-use only: no permanent or session-wide grants. */
export type ApprovalDecision = "approve_once" | "deny";

export interface PendingApproval {
  requestId: string;
  threadId: string;
  botId?: string;
  kind: string;
  summary: string;
  createdAt: string;
}

export interface PendingQuestionOption {
  /** Text to send back as the answer when the user picks this option. */
  answer: string;
  label: string;
  description?: string;
}

/** A bot question waiting on a human. Requests with several questions are listed but can only be answered in T3 Code. */
export interface PendingQuestion {
  requestId: string;
  threadId: string;
  kind: "user_input";
  prompt: string;
  options: PendingQuestionOption[];
  allowCustomAnswer: boolean;
  multiSelect: boolean;
  createdAt: string;
}

export type PendingRuntimeRequest = PendingApproval | PendingQuestion;

/** What `answerQuestion` sent to T3 Code, keyed by T3's question id. */
export interface QuestionAnswer {
  requestId: string;
  threadId: string;
  answers: Record<string, string | string[]>;
}

/** Proof that a user made exactly one decision; it authorizes nothing once `expiresAt` has passed. */
export interface ApprovalReceipt {
  requestId: string;
  threadId: string;
  decision: ApprovalDecision;
  /** Id of the `runtime-request.respond` command T3 Code acknowledged. */
  commandId: string;
  issuedAt: string;
  expiresAt: string;
}

/** A workflow run as T3 Code lists it, newest first. */
export interface WorkflowRun {
  runId: string;
  workflow: string;
  title?: string;
  status?: string;
}

/**
 * A webhook trigger T3 Code exposes, reduced to what the UI may see.
 * `pathPreview` is the fixed URL prefix only — the hook's secret segment
 * never leaves the adapter.
 */
export interface WorkflowHookSummary {
  workflow: string;
  name?: string;
  pathPreview: string;
  configured: true;
}

/** A thread as T3 Code's shell stream reports it, reduced to what t3bot needs. */
export interface T3AttachmentUpload {
  type: "image" | "file";
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface T3ShellThread {
  id: string;
  title?: string;
  /** The request this thread is waiting on a human for, or null when it waits on nothing. */
  pendingRuntimeRequest?: { id: string; kind?: string } | null;
}

export type T3ShellEvent =
  /** The subscription is connected; a `snapshot` follows. */
  | { type: "connected" }
  /** The connection was lost; the adapter retries in `retryInMs`. */
  | { type: "reconnecting"; attempt: number; retryInMs: number; detail: string }
  /** Full state at (re)connect. */
  | { type: "snapshot"; threads: T3ShellThread[] }
  /** One stream item from T3 Code. `pending` is only present when the item says what the thread waits on now. */
  | {
      type: "change";
      kind: string;
      threadId?: string;
      pending?: T3ShellThread["pendingRuntimeRequest"];
    };

export interface UsageSnapshot {
  raw: unknown;
  fetchedAt: string;
}

export interface ThreadMessageSnapshot {
  role: "user" | "assistant";
  runId?: string;
  text: string;
}

export interface ThreadSnapshot {
  threadId: string;
  title?: string;
  status: string;
  updatedAt?: string;
  pendingRequestCount?: number;
  messages: ThreadMessageSnapshot[];
}

export interface T3Adapter {
  health(): Promise<{ ok: boolean; version?: string; detail?: string }>;
  /** Workflow names T3 Code has runs for. */
  listWorkflows(): Promise<Array<{ name: string }>>;
  listWorkflowRuns(): Promise<WorkflowRun[]>;
  /** Webhook triggers T3 Code exposes, with the secret segment of every path masked away. */
  listWorkflowHooks?(): Promise<WorkflowHookSummary[]>;
  startWorkflow(name: string, key: string, input?: Record<string, unknown>): Promise<{ runId: string }>;
  startThread(
    project: string,
    prompt: string,
    model?: ModelPreference,
    title?: string,
  ): Promise<{ threadId: string }>;
  sendToThread(threadId: string, message: string): Promise<void>;
  /** Uploads files via T3's native MCP attachment bridge and sends them to a thread. */
  sendAttachmentsToThread?(
    threadId: string,
    message: string,
    attachments: T3AttachmentUpload[],
  ): Promise<void>;
  /** Marks an older T3 Code thread settled so it leaves the active list after a rollover. */
  settleThread?(threadId: string): Promise<void>;
  /** Reads a thread's latest status and messages for live timeline sync. */
  getThread?(threadId: string, messageLimit?: number): Promise<ThreadSnapshot>;
  listPendingApprovals(): Promise<PendingApproval[]>;
  listPendingQuestions(): Promise<PendingQuestion[]>;
  /** Answers one approval; `userApproved` must record that a human made this decision. */
  respondToApproval(
    requestId: string,
    decision: ApprovalDecision,
    userApproved: boolean,
  ): Promise<ApprovalReceipt>;
  /**
   * Answers a pending question. `userApproved` must be true when the answer text is exactly
   * `approve` or `deny`, so a question can never be mistaken for an approval decision.
   */
  answerQuestion(requestId: string, answer: string | string[], userApproved: boolean): Promise<QuestionAnswer>;
  getUsage(): Promise<UsageSnapshot>;
  /** Follows T3 Code's shell stream until `signal` is aborted, reconnecting on its own. */
  subscribeEvents?(onEvent: (event: T3ShellEvent) => void, signal?: AbortSignal): Promise<void>;
}

export interface BrowserExtractResult {
  url: string;
  title?: string;
  markdown: string;
  links?: string[];
}

export interface BrowserDriver {
  readonly name: "blood-browser" | "chromium-novnc";
  readonly gear: Exclude<BrowserGear, "none">;
  readonly supportsCredentials: boolean;
  extract(url: string): Promise<BrowserExtractResult>;
  openInteractiveSession?(botId: string, url: string): Promise<{ streamUrl: string }>;
  close?(): Promise<void>;
}

export interface VaultDriver {
  readonly name: "none" | "1password";
  hasItem(accountRef: string, vault: string, itemRef: string): Promise<boolean>;
  /** Must be called only after explicit user approval when requireApprovalOnUse is true. */
  fetchSecretRef(accountRef: string, vault: string, itemRef: string, field: string): Promise<string>;
}
