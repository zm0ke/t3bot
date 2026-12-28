/**
 * Bot profile validation, a tiny dependency-free YAML subset parser for bot
 * definitions, and the action/browser policy gates the kernel enforces before
 * any bot may act.
 */
import { isIPv4, isIPv6 } from "node:net";
import type {
  ActionTier,
  BotProfile,
  BrowserGear,
  BrowserPolicy,
  ModelPreference,
  VaultPolicy,
} from "../../contracts/src/index.ts";

const ACTION_TIERS = ["read", "draft", "commit"] as const;
const BROWSER_GEARS: readonly BrowserGear[] = ["none", "read", "interactive"];
const BROWSER_DRIVERS = ["blood-browser", "chromium-novnc"] as const;
const VAULT_DRIVERS = ["none", "1password"] as const;

export class BotProfileValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid bot profile: ${issues.join("; ")}`);
    this.name = "BotProfileValidationError";
    this.issues = issues;
  }
}

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyError";
  }
}

export interface ActionPolicyResult {
  allowed: boolean;
  requiresApproval: boolean;
  reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, path: string, issues: string[]): string | undefined {
  if (typeof value !== "string") {
    issues.push(`${path}: expected a string`);
    return undefined;
  }
  if (value.trim().length === 0) {
    issues.push(`${path}: expected a non-empty string`);
    return undefined;
  }
  return value;
}

function optionalNonEmptyString(value: unknown, path: string, issues: string[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    issues.push(`${path}: expected a non-empty string when present`);
    return undefined;
  }
  return value;
}

function requireBoolean(value: unknown, path: string, issues: string[]): boolean | undefined {
  if (typeof value !== "boolean") {
    issues.push(`${path}: expected a boolean`);
    return undefined;
  }
  return value;
}

function requireEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  issues: string[],
): T | undefined {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    issues.push(`${path}: expected one of: ${allowed.join(", ")}`);
    return undefined;
  }
  return value as T;
}

function requireStringArray(
  value: unknown,
  path: string,
  issues: string[],
  options?: { minItems?: number },
): string[] | undefined {
  if (!Array.isArray(value)) {
    issues.push(`${path}: expected an array`);
    return undefined;
  }
  const minItems = options?.minItems ?? 0;
  if (value.length < minItems) {
    issues.push(`${path}: expected at least ${minItems} item(s)`);
    return undefined;
  }
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string" || item.trim().length === 0) {
      issues.push(`${path}[${index}]: expected a non-empty string`);
      return undefined;
    }
  }
  return value as string[];
}

function requireEnumArray<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  issues: string[],
  options?: { minItems?: number },
): T[] | undefined {
  if (!Array.isArray(value)) {
    issues.push(`${path}: expected an array of: ${allowed.join(", ")}`);
    return undefined;
  }
  const minItems = options?.minItems ?? 0;
  if (value.length < minItems) {
    issues.push(`${path}: expected at least ${minItems} item(s)`);
    return undefined;
  }
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string" || !allowed.includes(item as T)) {
      issues.push(`${path}[${index}]: expected one of: ${allowed.join(", ")}`);
      return undefined;
    }
  }
  return value as T[];
}

function validateModelPreference(
  input: unknown,
  issues: string[],
  fieldName = "model",
): ModelPreference | undefined {
  if (input === undefined) return undefined;
  if (!isRecord(input)) {
    issues.push(`${fieldName}: expected a model preference object`);
    return undefined;
  }
  const provider = optionalNonEmptyString(input.provider, `${fieldName}.provider`, issues);
  const model = optionalNonEmptyString(input.model, `${fieldName}.model`, issues);
  let options: Record<string, string | number | boolean> | undefined;
  if (input.options !== undefined) {
    if (!isRecord(input.options)) {
      issues.push(`${fieldName}.options: expected an object`);
    } else {
      options = {};
      for (const [key, value] of Object.entries(input.options)) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          options[key] = value;
        } else {
          issues.push(`${fieldName}.options.${key}: expected a string, number, or boolean`);
        }
      }
    }
  }
  if (provider === undefined && model === undefined && options === undefined) return undefined;
  const preference: ModelPreference = {};
  if (provider !== undefined) preference.provider = provider;
  if (model !== undefined) preference.model = model;
  if (options !== undefined) preference.options = options;
  return preference;
}

function validateBrowserPolicy(input: unknown, issues: string[]): BrowserPolicy | undefined {
  if (!isRecord(input)) {
    issues.push("browser: expected a browser policy object");
    return undefined;
  }
  const gear = requireEnum(input.gear, BROWSER_GEARS, "browser.gear", issues);
  const allowCredentials = requireBoolean(input.allowCredentials, "browser.allowCredentials", issues);
  const allowedDomains =
    input.allowedDomains === undefined
      ? undefined
      : requireStringArray(input.allowedDomains, "browser.allowedDomains", issues);
  const driver =
    input.driver === undefined ? undefined : requireEnum(input.driver, BROWSER_DRIVERS, "browser.driver", issues);

  if (gear === "read" && allowCredentials === true) {
    issues.push("browser: read-only gear must never receive credentials (allowCredentials must be false)");
  }
  if (gear === "none" && allowCredentials === true) {
    issues.push("browser: gear 'none' has no browser session, so allowCredentials must be false");
  }
  if (gear === undefined || allowCredentials === undefined) return undefined;
  const browser: BrowserPolicy = { gear, allowCredentials };
  if (allowedDomains !== undefined) browser.allowedDomains = allowedDomains;
  if (driver !== undefined) browser.driver = driver;
  return browser;
}

function validateVaultPolicy(input: unknown, issues: string[]): VaultPolicy | undefined {
  if (!isRecord(input)) {
    issues.push("vault: expected a vault policy object");
    return undefined;
  }
  const driver = requireEnum(input.driver, VAULT_DRIVERS, "vault.driver", issues);
  const accountRef = optionalNonEmptyString(input.accountRef, "vault.accountRef", issues);
  const allowedVaults =
    input.allowedVaults === undefined
      ? undefined
      : requireStringArray(input.allowedVaults, "vault.allowedVaults", issues);
  const requireApprovalOnUse = requireBoolean(input.requireApprovalOnUse, "vault.requireApprovalOnUse", issues);

  if (driver === "1password" && (allowedVaults === undefined || allowedVaults.length === 0)) {
    issues.push(
      "vault: driver '1password' requires a non-empty allowedVaults list (scoped service-account vaults only)",
    );
  }
  if (driver === "1password" && accountRef === undefined) {
    issues.push(
      "vault: driver '1password' requires accountRef (bot-scoped service account; the token env var name is derived from it)",
    );
  }
  if (driver === undefined || requireApprovalOnUse === undefined) return undefined;
  const vault: VaultPolicy = { driver, requireApprovalOnUse };
  if (accountRef !== undefined) vault.accountRef = accountRef;
  if (allowedVaults !== undefined) vault.allowedVaults = allowedVaults;
  return vault;
}

/**
 * Strict validation of an untrusted bot profile. Collects every issue it can
 * find and throws a single `BotProfileValidationError` listing them all.
 * Unknown extra fields are dropped from the returned, clean profile.
 */
export function validateBotProfile(input: unknown): BotProfile {
  const issues: string[] = [];
  if (!isRecord(input)) {
    throw new BotProfileValidationError(["expected a bot profile object"]);
  }
  const id = requireNonEmptyString(input.id, "id", issues);
  const name = requireNonEmptyString(input.name, "name", issues);
  const role = requireNonEmptyString(input.role, "role", issues);
  const description = requireNonEmptyString(input.description, "description", issues);
  const avatar = optionalNonEmptyString(input.avatar, "avatar", issues);
  const t3Project = optionalNonEmptyString(input.t3Project, "t3Project", issues);
  const model = validateModelPreference(input.model, issues);
  const fallbackModel = validateModelPreference(input.fallbackModel, issues, "fallbackModel");
  const allowedTiers = requireEnumArray(input.allowedTiers, ACTION_TIERS, "allowedTiers", issues, { minItems: 1 });
  const approvalRequiredTiers = requireEnumArray(
    input.approvalRequiredTiers,
    ACTION_TIERS,
    "approvalRequiredTiers",
    issues,
  );
  const workflows = requireStringArray(input.workflows, "workflows", issues);
  const browser = validateBrowserPolicy(input.browser, issues);
  const vault = validateVaultPolicy(input.vault, issues);

  if (issues.length > 0) throw new BotProfileValidationError(issues);

  const profile: BotProfile = {
    id: id as string,
    name: name as string,
    role: role as string,
    description: description as string,
    allowedTiers: allowedTiers as ActionTier[],
    approvalRequiredTiers: approvalRequiredTiers as ActionTier[],
    workflows: workflows as string[],
    browser: browser as BrowserPolicy,
    vault: vault as VaultPolicy,
  };
  if (avatar !== undefined) profile.avatar = avatar;
  if (t3Project !== undefined) profile.t3Project = t3Project;
  if (model !== undefined) profile.model = model;
  if (fallbackModel !== undefined) profile.fallbackModel = fallbackModel;
  return profile;
}

/**
 * Decide whether a bot may act at a given tier. `allowedTiers` is the hard
 * gate (a tier outside it is refused even when it is listed in
 * `approvalRequiredTiers`); tiers listed in `approvalRequiredTiers` are only
 * executable after a single-use approval.
 */
export function checkActionPolicy(bot: BotProfile, tier: ActionTier): ActionPolicyResult {
  if (typeof tier !== "string" || !ACTION_TIERS.includes(tier)) {
    return { allowed: false, requiresApproval: false, reason: `Unknown action tier '${String(tier)}'` };
  }
  if (!bot.allowedTiers.includes(tier)) {
    return {
      allowed: false,
      requiresApproval: false,
      reason: `Tier '${tier}' is not in allowedTiers of bot '${bot.id}'`,
    };
  }
  if (bot.approvalRequiredTiers.includes(tier)) {
    return {
      allowed: true,
      requiresApproval: true,
      reason: `Tier '${tier}' requires a single-use approval before execution`,
    };
  }
  return { allowed: true, requiresApproval: false };
}

/**
 * Gate a single browser access attempt. Throws `PolicyError` on any
 * violation: no browser gear, non-http(s) schemes, credential use on
 * read-only gear (or when the bot forbids credentials), and domains outside
 * the allowlist (exact hostname or subdomain match).
 */
export function assertBrowserPolicy(bot: BotProfile, url: string, needsCredentials: boolean): void {
  const browser = bot.browser;
  if (browser.gear === "none") {
    throw new PolicyError(`Bot '${bot.id}' has no browser access (browser.gear is 'none')`);
  }
  let parsed: URL;
  try {
    parsed = new URL(String(url));
  } catch {
    throw new PolicyError(`Invalid URL for browser access: ${JSON.stringify(String(url).slice(0, 100))}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PolicyError(`Browser access is limited to http(s) URLs, got '${parsed.protocol}'`);
  }
  if (browser.gear === "read") {
    const bare = parsed.hostname.replace(/^\[|\]$/g, "").replace(/%.*$/, "").replace(/\.$/, "").toLowerCase();
    const isLoopbackOrPrivate =
      bare === "localhost" ||
      bare.endsWith(".localhost") ||
      (isIPv4(bare) &&
        /^(0\.|10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|2[45]\d\.)/.test(
          bare,
        )) ||
      (isIPv6(bare) && /^(::|::1|fc|fd|fe8|fe9|fea|feb|::ffff:(0\.|10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.))/i.test(bare));
    if (isLoopbackOrPrivate) {
      throw new PolicyError(`Read-only browser gear must not access loopback/private host '${parsed.hostname}'`);
    }
  }
  if (needsCredentials) {
    if (browser.gear === "read") {
      throw new PolicyError(`Bot '${bot.id}' uses read-only browser gear, which must never receive credentials`);
    }
    if (!browser.allowCredentials) {
      throw new PolicyError(`Bot '${bot.id}' is not allowed to use credentials in the browser`);
    }
  }
  const allowedDomains = browser.allowedDomains;
  if (allowedDomains !== undefined && allowedDomains.length > 0) {
    const hostname = parsed.hostname.toLowerCase();
    const matches = allowedDomains.some((entry) => {
      const domain = entry.trim().toLowerCase();
      return hostname === domain || hostname.endsWith(`.${domain}`);
    });
    if (!matches) {
      throw new PolicyError(`Domain '${hostname}' is not in allowedDomains of bot '${bot.id}'`);
    }
  }
}

interface ContentLine {
  indent: number;
  text: string;
  number: number;
}

function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

function splitContentLines(source: string): ContentLine[] {
  const lines: ContentLine[] = [];
  const rawLines = source.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (/^\s*\t/.test(line)) {
      throw new Error(`Tab indentation is not supported by the bot YAML parser (line ${i + 1})`);
    }
    const content = stripComment(line);
    if (content.length === 0) continue;
    const indent = /^[ ]*/.exec(line)![0].length;
    lines.push({ indent, text: content.trim(), number: i + 1 });
  }
  return lines;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    const inner = trimmed.slice(1, -1);
    if (trimmed.startsWith('"')) return inner.replace(/\\(["\\])/g, "$1");
    return inner.replace(/''/g, "'");
  }
  return trimmed;
}

function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (value.length === 0) return null;
  if (value.startsWith('"') || value.startsWith("'")) return unquote(value);
  if (value === "true" || value === "True") return true;
  if (value === "false" || value === "False") return false;
  if (value === "null" || value === "Null" || value === "~") return null;
  if (/^[+-]?\d+$/.test(value)) return Number(value);
  if (/^[+-]?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) return Number(value);
  return value;
}

function findMappingColon(text: string): number {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ":" && (i === text.length - 1 || text[i + 1] === " " || text[i + 1] === "\t")) {
      return i;
    }
  }
  return -1;
}

function matchMappingLine(text: string): { key: string; inlineValue: string | null } | null {
  const colon = findMappingColon(text);
  if (colon === -1) return null;
  const rawKey = text.slice(0, colon).trim();
  if (rawKey.length === 0) return null;
  const rest = text.slice(colon + 1).trim();
  return { key: unquote(rawKey), inlineValue: rest.length === 0 ? null : rest };
}

function parseNode(lines: ContentLine[], pos: number, indent: number): { value: unknown; pos: number } {
  if (pos >= lines.length || lines[pos].indent < indent) return { value: null, pos };
  if (lines[pos].text === "-" || lines[pos].text.startsWith("- ")) {
    return parseSequence(lines, pos, lines[pos].indent);
  }
  return parseMapping(lines, pos, lines[pos].indent);
}

function parseSequence(lines: ContentLine[], pos: number, indent: number): { value: unknown[]; pos: number } {
  const items: unknown[] = [];
  while (pos < lines.length && lines[pos].indent === indent) {
    const line = lines[pos];
    if (line.text !== "-" && !line.text.startsWith("- ")) break;
    const rest = line.text === "-" ? "" : line.text.slice(2).trim();
    pos += 1;
    if (rest.length === 0) {
      if (pos < lines.length && lines[pos].indent > indent) {
        const nested = parseNode(lines, pos, lines[pos].indent);
        items.push(nested.value);
        pos = nested.pos;
      } else {
        items.push(null);
      }
      continue;
    }
    if (matchMappingLine(rest) !== null) {
      throw new Error(
        `Mapping items in lists are not supported by the bot YAML parser (line ${line.number}: "${line.text}")`,
      );
    }
    items.push(parseScalar(rest));
  }
  return { value: items, pos };
}

function parseMapping(
  lines: ContentLine[],
  pos: number,
  indent: number,
): { value: Record<string, unknown>; pos: number } {
  const map: Record<string, unknown> = {};
  while (pos < lines.length && lines[pos].indent === indent) {
    const line = lines[pos];
    const pair = matchMappingLine(line.text);
    if (pair === null) {
      throw new Error(`Invalid mapping syntax at line ${line.number}: "${line.text}"`);
    }
    pos += 1;
    if (pair.inlineValue !== null) {
      map[pair.key] = parseScalar(pair.inlineValue);
      continue;
    }
    if (pos < lines.length && lines[pos].indent > indent) {
      const nested = parseNode(lines, pos, lines[pos].indent);
      map[pair.key] = nested.value;
      pos = nested.pos;
    } else {
      map[pair.key] = null;
    }
  }
  return { value: map, pos };
}

/**
 * Parse the small YAML subset used by bot definition files: flat scalars,
 * nested maps by indentation, and `- item` string lists. Quotes, comments,
 * booleans, null and plain numbers are handled; anything fancier (anchors,
 * flow style, block scalars) fails loudly instead of silently misparsing.
 */
export function parseBotYaml(source: string): Record<string, unknown> {
  if (typeof source !== "string") throw new Error("parseBotYaml: expected YAML source as a string");
  const lines = splitContentLines(source);
  if (lines.length === 0) throw new Error("parseBotYaml: source is empty");
  const parsed = parseNode(lines, 0, 0);
  if (parsed.pos < lines.length) {
    throw new Error(`Unexpected indentation at line ${lines[parsed.pos].number}: "${lines[parsed.pos].text}"`);
  }
  if (!isRecord(parsed.value)) {
    throw new Error("parseBotYaml: expected a top-level mapping of bot profile fields");
  }
  return parsed.value;
}
