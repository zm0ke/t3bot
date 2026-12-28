/**
 * Local single-user security helpers for the t3bot server:
 * DNS-rebinding-safe Host/Origin checks, a CSPRNG pairing/session/CSRF token
 * store with timing-safe verification, and short-lived approval challenges.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const DEFAULT_HTTP_PORT = 80;

export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_PAIRING_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;

export const SESSION_COOKIE_NAME = "t3bot_session";
export const CSRF_COOKIE_NAME = "t3bot_csrf";

export interface SplitHost {
  host: string;
  port: number | undefined;
}

export interface SessionTokens {
  sessionToken: string;
  csrfToken: string;
  createdAt: number;
  expiresAt: number;
}

interface SessionRecord {
  sessionTokenHash: string;
  csrfTokenHash: string;
  createdAt: number;
  expiresAt: number;
}

interface PairingRecord {
  token: string;
  createdAt: number;
  expiresAt: number;
}

interface PersistedState {
  pairing: PairingRecord | null;
  sessions: SessionRecord[];
}

export interface SessionAuthOptions {
  /** Persist pairing/session state to this JSON file (0600) so restarts keep sessions. */
  statePath?: string;
  tokenBytes?: number;
  sessionTtlMs?: number;
  pairingTtlMs?: number;
  now?: () => number;
}

export interface ApprovalChallenge {
  token: string;
  issuedAt: number;
  expiresAt: number;
}

export interface CreateApprovalChallengeOptions {
  ttlMs?: number;
  tokenBytes?: number;
  now?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function generateToken(bytes: number): string {
  return randomBytes(bytes).toString("base64url");
}

/**
 * Split an HTTP Host header (or a `host` / `host:port` token) into a
 * lowercased host and an optional numeric port. IPv6 forms use brackets.
 */
export function splitHostHeader(hostHeader: string): SplitHost | null {
  const raw = hostHeader.trim().toLowerCase();
  if (raw.length === 0) return null;
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    if (close === -1) return null;
    const host = raw.slice(1, close);
    if (host.length === 0) return null;
    const rest = raw.slice(close + 1);
    if (rest.length > 0 && !rest.startsWith(":")) return null;
    const portPart = rest.length > 0 ? rest.slice(1) : "";
    if (portPart.length > 0 && !/^\d+$/.test(portPart)) return null;
    return { host, port: portPart.length > 0 ? Number(portPart) : undefined };
  }
  const colon = raw.lastIndexOf(":");
  if (colon === -1) return { host: raw, port: undefined };
  const host = raw.slice(0, colon);
  const portPart = raw.slice(colon + 1);
  if (host.length === 0 || host.includes(":") || !/^\d+$/.test(portPart)) return null;
  return { host, port: Number(portPart) };
}

/**
 * DNS-rebinding protection for a loopback-bound server: only loopback hosts
 * plus explicitly configured `extraHosts` are accepted, and when
 * `expectedPort` is given the Host header port must match it. `extraHosts`
 * entries are either a bare host (any port) or `host:port` (that port only).
 */
export function isAllowedHost(
  hostHeader: string | undefined,
  expectedPort?: number,
  extraHosts: string[] = [],
  options?: { forwardedProto?: string },
): boolean {
  if (typeof hostHeader !== "string") return false;
  const parsed = splitHostHeader(hostHeader);
  if (parsed === null) return false;
  const isHttpsProxy = options?.forwardedProto === "https" && (parsed.port === undefined || parsed.port === 443);
  const effectivePort = parsed.port ?? (isHttpsProxy ? 443 : DEFAULT_HTTP_PORT);
  if (!isHttpsProxy && expectedPort !== undefined && effectivePort !== expectedPort) return false;
  if (!isHttpsProxy && (parsed.host === "localhost" || parsed.host === "127.0.0.1" || parsed.host === "::1")) {
    return true;
  }
  for (const entry of extraHosts) {
    const allowed = splitHostHeader(entry);
    if (allowed === null) continue;
    if (allowed.port === undefined) {
      if (allowed.host === parsed.host) return true;
    } else if (allowed.host === parsed.host && allowed.port === effectivePort) {
      return true;
    }
  }
  return false;
}

/**
 * Browser-origin check: a missing Origin header is allowed (non-browser
 * CLI/curl clients authenticate with a Bearer token instead), but any Origin
 * that is present must be `null`-free and host-match the Host header,
 * blocking cross-site requests even from other local ports.
 */
export function isAllowedOrigin(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  options?: { forwardedProto?: string },
): boolean {
  if (originHeader === undefined || originHeader === "") return true;
  if (originHeader === "null") return false;
  let origin: URL;
  try {
    origin = new URL(originHeader);
  } catch {
    return false;
  }
  if (typeof hostHeader !== "string") return false;
  const hostParsed = splitHostHeader(hostHeader);
  if (hostParsed === null) return false;
  const originHost = origin.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const originPort =
    origin.port.length > 0
      ? Number(origin.port)
      : origin.protocol === "https:"
        ? 443
        : origin.protocol === "http:"
          ? DEFAULT_HTTP_PORT
          : Number.NaN;
  if (!Number.isFinite(originPort)) return false;
  if (originHost !== hostParsed.host) return false;
  const defaultHostPort = options?.forwardedProto === "https" ? 443 : DEFAULT_HTTP_PORT;
  return originPort === (hostParsed.port ?? defaultHostPort);
}

/**
 * Single-use approval challenge for high-risk actions. The default TTL is
 * 10 minutes; verification is by expiry only — the approval flow binds the
 * challenge to a concrete action elsewhere.
 */
export function createApprovalChallenge(options?: CreateApprovalChallengeOptions): ApprovalChallenge {
  const issuedAt = options?.now ?? Date.now();
  const ttlMs = options?.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError("createApprovalChallenge: ttlMs must be a positive number");
  }
  return {
    token: generateToken(options?.tokenBytes ?? 32),
    issuedAt,
    expiresAt: issuedAt + ttlMs,
  };
}

export function verifyApprovalNotExpired(challenge: ApprovalChallenge, now: number = Date.now()): boolean {
  if (!isRecord(challenge)) return false;
  const expiresAt = challenge.expiresAt;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return false;
  return expiresAt > now;
}

/**
 * Pairing + session + CSRF token management for the local single-user server.
 *
 * The pairing token is a short-lived bootstrap secret that must stay
 * re-displayable across restarts (the server prints it until the first user
 * redeems it), so it is persisted verbatim in a 0600 state file. Session and
 * CSRF tokens are long-lived credentials, so only their SHA-256 hashes are
 * persisted and every comparison goes through `timingSafeEqual`.
 */
export class SessionAuth {
  private readonly statePath: string | undefined;
  private readonly tokenBytes: number;
  private readonly sessionTtlMs: number;
  private readonly pairingTtlMs: number;
  private readonly now: () => number;
  private pairing: PairingRecord | null = null;
  private sessions: SessionRecord[] = [];

  constructor(options: SessionAuthOptions = {}) {
    this.statePath = options.statePath;
    this.tokenBytes = options.tokenBytes ?? 32;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.pairingTtlMs = options.pairingTtlMs ?? DEFAULT_PAIRING_TTL_MS;
    this.now = options.now ?? Date.now;
    if (this.statePath !== undefined) this.loadState();
  }

  /** Return the active pairing token, creating (and persisting) a fresh one if needed. */
  ensurePairingToken(): string {
    if (this.pairing !== null && this.pairing.expiresAt > this.now()) {
      return this.pairing.token;
    }
    const createdAt = this.now();
    this.pairing = {
      token: generateToken(this.tokenBytes),
      createdAt,
      expiresAt: createdAt + this.pairingTtlMs,
    };
    this.persist();
    return this.pairing.token;
  }

  /** Redeem the pairing token exactly once; a second attempt always fails. */
  redeemPairingToken(token: string): SessionTokens | null {
    if (typeof token !== "string" || this.pairing === null) return null;
    if (!safeEqualText(token, this.pairing.token)) return null;
    if (this.pairing.expiresAt <= this.now()) return null;
    this.pairing = null;
    const session = this.createSession();
    this.persist();
    return session;
  }

  createSession(): SessionTokens {
    const sessionToken = generateToken(this.tokenBytes);
    const csrfToken = generateToken(this.tokenBytes);
    const createdAt = this.now();
    const expiresAt = createdAt + this.sessionTtlMs;
    this.pruneExpired();
    this.sessions.push({
      sessionTokenHash: sha256Hex(sessionToken),
      csrfTokenHash: sha256Hex(csrfToken),
      createdAt,
      expiresAt,
    });
    this.persist();
    return { sessionToken, csrfToken, createdAt, expiresAt };
  }

  verifySession(sessionToken: string | undefined | null): boolean {
    return this.findSession(sessionToken) !== null;
  }

  /** Verify the session AND that the CSRF token belongs to that session. */
  verifyCsrf(sessionToken: string | undefined | null, csrfToken: string | undefined | null): boolean {
    const session = this.findSession(sessionToken);
    if (session === null) return false;
    if (typeof csrfToken !== "string" || csrfToken.length === 0) return false;
    return safeEqualText(sha256Hex(csrfToken), session.csrfTokenHash);
  }

  sessionCookie(token: string): string {
    return (
      `${SESSION_COOKIE_NAME}=${token}; Path=/; Max-Age=${Math.floor(this.sessionTtlMs / 1000)}; ` +
      "HttpOnly; SameSite=Strict"
    );
  }

  /** The CSRF cookie must stay readable by the app's own JS, so it must not be HttpOnly. */
  csrfCookie(token: string): string {
    return `${CSRF_COOKIE_NAME}=${token}; Path=/; Max-Age=${Math.floor(this.sessionTtlMs / 1000)}; SameSite=Strict`;
  }

  private findSession(sessionToken: string | undefined | null): SessionRecord | null {
    if (typeof sessionToken !== "string" || sessionToken.length === 0) return null;
    this.pruneExpired();
    const hash = sha256Hex(sessionToken);
    let found: SessionRecord | null = null;
    for (const session of this.sessions) {
      if (safeEqualText(hash, session.sessionTokenHash)) found = session;
    }
    return found;
  }

  private pruneExpired(): void {
    const now = this.now();
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((session) => session.expiresAt > now);
    if (this.sessions.length !== before) this.persist();
  }

  private persist(): void {
    if (this.statePath === undefined) return;
    const state: PersistedState = { pairing: this.pairing, sessions: this.sessions };
    mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.statePath}.${process.pid}.tmp`;
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // A stale tmp file with wrong permissions would survive writeFileSync,
      // so it is removed and recreated below.
    }
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmpPath, this.statePath);
  }

  private loadState(): void {
    const statePath = this.statePath as string;
    let raw: string;
    try {
      raw = readFileSync(statePath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      throw new Error(`Failed to read session state file ${statePath}: ${code}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Corrupt session state file: ${statePath}`);
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.sessions)) {
      throw new Error(`Corrupt session state file: ${statePath}`);
    }
    const pairing = parsed.pairing;
    if (pairing === null || pairing === undefined) {
      this.pairing = null;
    } else if (
      isRecord(pairing) &&
      typeof pairing.token === "string" &&
      Number.isFinite(pairing.createdAt) &&
      Number.isFinite(pairing.expiresAt)
    ) {
      this.pairing = {
        token: pairing.token,
        createdAt: pairing.createdAt,
        expiresAt: pairing.expiresAt,
      };
    } else {
      throw new Error(`Corrupt session state file: ${statePath}`);
    }
    for (const entry of parsed.sessions) {
      if (
        !isRecord(entry) ||
        typeof entry.sessionTokenHash !== "string" ||
        typeof entry.csrfTokenHash !== "string" ||
        !Number.isFinite(entry.createdAt) ||
        !Number.isFinite(entry.expiresAt)
      ) {
        throw new Error(`Corrupt session state file: ${statePath}`);
      }
      this.sessions.push({
        sessionTokenHash: entry.sessionTokenHash,
        csrfTokenHash: entry.csrfTokenHash,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      });
    }
  }
}
