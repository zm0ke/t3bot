import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { T3ShellEvent } from "../../contracts/src/index.ts";
import {
  LocalT3Adapter,
  T3AdapterError,
  assertLoopbackWsUrl,
  parseStartWorkflowOutput,
  parseThreadSnapshot,
  parseWorkflowHooks,
  parseWorkflowRuns,
  readSecureTokenFile,
  reconnectDelayMs,
} from "./index.ts";

const posixOnly = process.platform === "win32" ? "Windows has no POSIX file modes" : false;

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "t3bot-adapter-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function errorCode(code: string): Record<string, unknown> {
  return { name: "T3AdapterError", code };
}

// --- Fake T3 Code server (orchestration protocol 2) --------------------------

interface FakeConnection {
  authorization: string | undefined;
  send(message: unknown): void;
  close(): void;
}

type FakeMessageHandler = (message: Record<string, unknown>, connection: FakeConnection) => void;

interface FakeServer {
  url: string;
  received: Record<string, unknown>[];
  connections: FakeConnection[];
  close(): Promise<void>;
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function textFrame(text: string): Buffer {
  const payload = Buffer.from(text);
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(payload.length);
  return Buffer.concat([Buffer.from([0x81, 126]), length, payload]);
}

/** Reads one masked client frame; returns null while the frame is incomplete. */
function readFrame(buffer: Buffer): { opcode: number; payload: Buffer; rest: Buffer } | null {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    length = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  const mask = (buffer[1] & 0x80) !== 0 ? buffer.subarray(offset, offset + 4) : null;
  if (mask) offset += 4;
  if (buffer.length < offset + length) return null;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (mask) {
    for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
  }
  return { opcode, payload, rest: buffer.subarray(offset + length) };
}

function startFakeT3(handler: FakeMessageHandler): Promise<FakeServer> {
  const server = createServer();
  const sockets = new Set<Duplex>();
  const received: Record<string, unknown>[] = [];
  const connections: FakeConnection[] = [];

  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const accept = createHash("sha1")
      .update(`${String(req.headers["sec-websocket-key"])}${WS_GUID}`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const connection: FakeConnection = {
      authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      send: (message) => socket.write(textFrame(JSON.stringify(message))),
      close: () => socket.destroy(),
    };
    connections.push(connection);

    let buffer: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let frame = readFrame(buffer); frame; frame = readFrame(buffer)) {
        buffer = frame.rest;
        if (frame.opcode === 0x8) {
          socket.end(Buffer.from([0x88, 0x00]));
          return;
        }
        if (frame.opcode !== 0x1) continue;
        const message = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
        received.push(message);
        handler(message, connection);
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `ws://127.0.0.1:${port}/ws?orchestrationProtocol=2`,
        received,
        connections,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

function replyChunk(connection: FakeConnection, requestId: string, values: unknown[]): void {
  connection.send({ _tag: "Chunk", requestId, values });
}

function replyExit(connection: FakeConnection, requestId: string, value: unknown): void {
  connection.send({ _tag: "Exit", requestId, exit: { _tag: "Success", value } });
}

interface Request {
  id: string;
  tag: string;
  payload: Record<string, unknown>;
}

function requestOf(message: Record<string, unknown>): Request | null {
  if (message._tag !== "Request" || typeof message.id !== "string" || typeof message.tag !== "string") return null;
  const payload = message.payload;
  return {
    id: message.id,
    tag: message.tag,
    payload: payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {},
  };
}

/** T3 Code v0.1.18 sends its shell snapshot and an empty project snapshot in one chunk. */
function snapshotValues(threads: unknown[], threadsInSecond = false): unknown[] {
  const empty = { kind: "snapshot", snapshot: { schemaVersion: 2, snapshotSequence: 1, threads: [], archivedThreads: [], projects: [] } };
  const full = {
    kind: "snapshot",
    snapshot: { schemaVersion: 2, snapshotSequence: 1, threads, archivedThreads: [], eventLogId: "log", projects: [] },
  };
  return threadsInSecond ? [empty, { ...full, resolvedRepositoryIdentityRoots: {} }] : [full, { ...empty, resolvedRepositoryIdentityRoots: {} }];
}

function interruptExit(connection: FakeConnection, requestId: string): void {
  connection.send({ _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: 1 }] } });
}

interface ScriptedOptions {
  threads?: unknown[];
  /** Puts the threads into the second snapshot item instead of the first. */
  threadsInSecondSnapshot?: boolean;
  projections?: Record<string, unknown>;
  projectionFailure?: boolean;
  onCommand?: (command: Record<string, unknown>) => void;
}

/** Behaves like T3 Code for the calls t3bot makes: snapshot, thread projections, dispatch. */
function scriptedHandler(options: ScriptedOptions): FakeMessageHandler {
  return (message, connection) => {
    if (message._tag === "Interrupt") {
      interruptExit(connection, String(message.requestId));
      return;
    }
    const request = requestOf(message);
    if (!request) return;
    if (request.tag === "orchestration.subscribeShell") {
      replyChunk(connection, request.id, snapshotValues(options.threads ?? [], options.threadsInSecondSnapshot));
      return;
    }
    if (request.tag === "orchestration.getThreadProjection") {
      if (options.projectionFailure) {
        connection.send({
          _tag: "Exit",
          requestId: request.id,
          exit: {
            _tag: "Failure",
            cause: [{ error: { _tag: "EnvironmentAuthorizationError", message: "missing orchestration:read" } }],
          },
        });
        return;
      }
      replyExit(connection, request.id, options.projections?.[String(request.payload.threadId)] ?? {});
      return;
    }
    if (request.tag === "orchestration.dispatchCommand") {
      options.onCommand?.(request.payload);
      replyExit(connection, request.id, { sequence: 1 });
      return;
    }
    connection.send({ _tag: "Defect", requestId: request.id, defect: `no handler for ${request.tag}` });
  };
}

const CREATED_AT = "2026-12-27T10:00:00.000Z";

const SHELL_THREADS = [
  { id: "t1", title: "Cleanup", pendingRuntimeRequest: { id: "req-1", kind: "command" } },
  { id: "t2", title: "Research", pendingRuntimeRequest: { id: "req-2", kind: "user_input" } },
  { id: "t3", title: "Idle" },
];

const PROJECTIONS: Record<string, unknown> = {
  t1: {
    runtimeRequests: [
      { id: "req-1", kind: "command", status: "pending", createdAt: CREATED_AT },
      { id: "req-9", kind: "command", status: "resolved" },
    ],
    turnItems: [
      {
        type: "approval_request",
        requestId: "req-1",
        prompt: "rm -rf build",
        options: [{ decision: "accept" }, { decision: "decline" }],
      },
    ],
  },
  t2: {
    runtimeRequests: [{ id: "req-2", kind: "user_input", status: "pending", createdAt: CREATED_AT }],
    turnItems: [
      {
        type: "user_input_request",
        requestId: "req-2",
        questions: [
          {
            id: "q1",
            question: "Which color?",
            options: [
              { label: "Blue", description: "Cool", value: "blue" },
              { label: "Red" },
            ],
          },
        ],
      },
    ],
  },
};

// --- Workflow CLI output ------------------------------------------------------

test("parseWorkflowRuns reads the runs t3 v0.1.18 lists", () => {
  assert.deepEqual(parseWorkflowRuns("[]"), []);
  assert.deepEqual(
    parseWorkflowRuns(
      JSON.stringify([
        { runId: "run_2", workflow: "daily-briefing", title: "Daily briefing", status: "completed", detail: null },
        { runId: "run_1", workflow: "cleanup", status: "running" },
      ]),
    ),
    [
      { runId: "run_2", workflow: "daily-briefing", title: "Daily briefing", status: "completed" },
      { runId: "run_1", workflow: "cleanup", status: "running" },
    ],
  );
});

test("parseWorkflowRuns never guesses and never emits [object Object]", () => {
  const noise = [{}, "text", 42, null, { name: "definition-only" }, { runId: "no-workflow" }, { runId: 7, workflow: "w" }, { runId: "x", workflow: { nested: true } }, { title: "only a title" }];
  assert.deepEqual(parseWorkflowRuns(JSON.stringify(noise)), []);
  assert.deepEqual(
    parseWorkflowRuns(JSON.stringify([{ junk: true }, ...noise, { runId: "ok", workflow: "w" }])),
    [{ runId: "ok", workflow: "w" }],
  );
  for (const run of parseWorkflowRuns(JSON.stringify(noise))) {
    assert.notEqual(run.workflow, "[object Object]");
  }
});

test("parseWorkflowRuns accepts a runs wrapper and nested run objects", () => {
  assert.deepEqual(
    parseWorkflowRuns(JSON.stringify({ runs: [{ run: { id: "run_1", name: "cleanup" } }], more: true })),
    [{ runId: "run_1", workflow: "cleanup" }],
  );
});

test("parseWorkflowRuns refuses output that is not a run list", () => {
  assert.throws(() => parseWorkflowRuns(""), errorCode("INVALID_JSON"));
  assert.throws(() => parseWorkflowRuns("not json"), errorCode("INVALID_JSON"));
  assert.throws(() => parseWorkflowRuns('{"runs": "nope"}'), errorCode("INVALID_JSON"));
  assert.throws(() => parseWorkflowRuns('{"name": "daily-briefing"}'), errorCode("INVALID_JSON"));
});

test("parseStartWorkflowOutput reads run.runId and falls back to a flat runId", () => {
  assert.deepEqual(parseStartWorkflowOutput(JSON.stringify({ run: { runId: "run_9", workflow: "x" }, steps: [] })), {
    runId: "run_9",
  });
  assert.deepEqual(parseStartWorkflowOutput(JSON.stringify({ runId: "run_9" })), { runId: "run_9" });
  assert.deepEqual(parseStartWorkflowOutput(JSON.stringify({ run: "run_9" })), { runId: "run_9" });
  assert.throws(() => parseStartWorkflowOutput(JSON.stringify({ steps: [] })), errorCode("INVALID_JSON"));
  assert.throws(() => parseStartWorkflowOutput("nope"), errorCode("INVALID_JSON"));
});

// --- Workflow hooks CLI output (STRICTLY secret-safe) --------------------------

test("parseWorkflowHooks reads hooks and never lets a secret path, host, or query survive", () => {
  assert.deepEqual(parseWorkflowHooks("[]"), []);
  const hooks = parseWorkflowHooks(
    JSON.stringify([
      {
        workflow: "daily-briefing",
        name: "evening-digest",
        path: "/api/hooks/daily-briefing%2Fevening-digest/2fd0e07a-8d75-4f45-9a76-03a1f9b0a111",
      },
      {
        workflow: "cleanup",
        hook: "midnight",
        url: "https://t3.example.com/api/hooks/cleanup/6ba7b810-9dad-11d1-80b4-00c04fd43008?token=hunter2",
      },
      { workflow: "solo-name", path: "/hooks/abc/s3cr3tToken123" },
    ]),
  );
  assert.deepEqual(hooks, [
    { workflow: "daily-briefing", name: "evening-digest", pathPreview: "/api/hooks/…/<redacted>", configured: true },
    { workflow: "cleanup", name: "midnight", pathPreview: "/api/hooks/…/<redacted>", configured: true },
    { workflow: "solo-name", pathPreview: "/hooks/…/<redacted>", configured: true },
  ]);
  const json = JSON.stringify(hooks);
  for (const secret of [
    "2fd0e07a",
    "03a1f9b0a111",
    "6ba7b810",
    "00c04fd43008",
    "s3cr3tToken123",
    "hunter2",
    "?token",
    "t3.example.com",
    "evening-digest/2fd0e07a",
  ]) {
    assert.ok(!json.includes(secret), `secret leaked into hook summaries: ${secret}`);
  }
});

test("parseWorkflowHooks accepts a hooks wrapper and tolerant field names, and skips junk", () => {
  assert.deepEqual(
    parseWorkflowHooks(
      JSON.stringify({
        hooks: [{ workflow: "daily-briefing", label: "digest", url: "/hooks/abc/SECRETOKEN123456789" }],
      }),
    ),
    [{ workflow: "daily-briefing", name: "digest", pathPreview: "/hooks/…/<redacted>", configured: true }],
  );
  // Entries without a workflow or without a path are skipped, never guessed.
  assert.deepEqual(
    parseWorkflowHooks(
      JSON.stringify([
        {},
        "text",
        42,
        null,
        { name: "no-path" },
        { path: "/api/hooks/a/b" },
        { workflow: "ok", id: "evening", path: "/api/hooks/ok/0123456789abcdef" },
      ]),
    ),
    [{ workflow: "ok", name: "evening", pathPreview: "/api/hooks/…/<redacted>", configured: true }],
  );
});

test("parseWorkflowHooks refuses output that is not a hook list", () => {
  assert.throws(() => parseWorkflowHooks(""), errorCode("INVALID_JSON"));
  assert.throws(() => parseWorkflowHooks("not json"), errorCode("INVALID_JSON"));
  assert.throws(() => parseWorkflowHooks('{"hooks": "nope"}'), errorCode("INVALID_JSON"));
  assert.throws(() => parseWorkflowHooks('{"workflow": "daily-briefing"}'), errorCode("INVALID_JSON"));
});

test("parseWorkflowHooks redacts a path without a hooks segment entirely", () => {
  const hooks = parseWorkflowHooks(
    JSON.stringify([
      { workflow: "odd-route", path: "/SECRETTOKEN/other" },
      { workflow: "abs-url", url: "https://t3.example.com/SECRETTOKEN/other" },
    ]),
  );
  assert.deepEqual(hooks, [
    { workflow: "odd-route", pathPreview: "/…/<redacted>", configured: true },
    { workflow: "abs-url", pathPreview: "/…/<redacted>", configured: true },
  ]);
  const json = JSON.stringify(hooks);
  assert.ok(!json.includes("SECRETTOKEN"), "first segment of a hooks-less path leaked");
  assert.ok(!json.includes("t3.example.com"), "host of a hooks-less URL leaked");
});

test("parseWorkflowHooks drops token- or URL-shaped display values", () => {
  const hooks = parseWorkflowHooks(
    JSON.stringify([
      { workflow: "cleanup", id: "2fd0e07a-8d75-4f45-9a76-03a1f9b0a111", path: "/api/hooks/cleanup/abc" },
      { workflow: "https://t3.example.com/wf", path: "/api/hooks/wf/abc" },
      { workflow: "daily-briefing", name: "evening-digest", path: "/api/hooks/daily-briefing/abc" },
    ]),
  );
  assert.deepEqual(hooks, [
    { workflow: "cleanup", pathPreview: "/api/hooks/…/<redacted>", configured: true },
    { workflow: "daily-briefing", name: "evening-digest", pathPreview: "/api/hooks/…/<redacted>", configured: true },
  ]);
  const json = JSON.stringify(hooks);
  assert.ok(!json.includes("2fd0e07a"), "token-shaped id leaked as a display name");
  assert.ok(!json.includes("t3.example.com"), "URL-shaped workflow leaked into the summary");
});

test("listWorkflowHooks calls t3 workflow hooks --json and masks the secret", { skip: posixOnly }, async (t) => {
  const dir = await tempDir(t);
  const cli = join(dir, "t3");
  const log = join(dir, "args.log");
  await writeFile(
    cli,
    "#!/bin/sh\n" +
      `printf '%s\\n' "$@" > "${log}"\n` +
      `printf '%s' '[{"workflow":"daily-briefing","name":"evening-digest","path":"/api/hooks/daily-briefing/2fd0e07a-8d75-4f45-9a76-03a1f9b0a111"}]'\n`,
    { mode: 0o755 },
  );
  const adapter = new LocalT3Adapter({ cli });
  assert.deepEqual(await adapter.listWorkflowHooks(), [
    { workflow: "daily-briefing", name: "evening-digest", pathPreview: "/api/hooks/…/<redacted>", configured: true },
  ]);
  assert.equal(await readFile(log, "utf8"), "workflow\nhooks\n--json\n");
});

// --- WebSocket URL pinning ------------------------------------------------------

test("parseThreadSnapshot reads thread status and messages from t3 thread show --json", () => {
  const snap = parseThreadSnapshot(
    JSON.stringify({
      thread: { threadId: "t-123", title: "Live test", status: "completed", pendingRequestCount: 0, updatedAt: "2026-12-27T20:00:00Z" },
      messages: [
        { role: "user", runId: "r-1", text: "Hello" },
        { role: "assistant", runId: "r-1", text: "Hi there!" },
        { role: "assistant", runId: "r-2", text: "   " },
      ],
      error: null,
    }),
  );
  assert.equal(snap.threadId, "t-123");
  assert.equal(snap.status, "completed");
  assert.equal(snap.messages.length, 2);
  assert.equal(snap.messages[1].text, "Hi there!");
});

test("assertLoopbackWsUrl allows loopback hosts over ws:// and wss://", () => {
  const urls = [
    "ws://127.0.0.1:3773/ws?orchestrationProtocol=2",
    "ws://localhost:3773/ws",
    "ws://LOCALHOST:3773/ws",
    "wss://localhost/ws",
    "ws://[::1]:3773/ws",
    "ws://127.0.0.2:3773/ws",
  ];
  for (const url of urls) assert.equal(assertLoopbackWsUrl(url), url);
});

test("assertLoopbackWsUrl rejects external hosts and non-WebSocket schemes", () => {
  for (const url of [
    "ws://t3.example.com/ws",
    "wss://t3.example.com/ws",
    "ws://192.168.1.5:3773/ws",
    "ws://10.0.0.1/ws",
    "ws://[2001:db8::1]:3773/ws",
    "ws://0.0.0.0:3773/ws",
  ]) {
    assert.throws(() => assertLoopbackWsUrl(url), errorCode("INSECURE_WS_URL"), url);
  }
  for (const url of ["http://127.0.0.1:3773/ws", "https://localhost/ws", "file:///tmp/ws", "not a url"]) {
    assert.throws(() => assertLoopbackWsUrl(url), errorCode("INSECURE_WS_URL"), url);
  }
  assert.throws(() => assertLoopbackWsUrl("ws://user:secret@127.0.0.1/ws"), errorCode("INSECURE_WS_URL"));
});

test("assertLoopbackWsUrl reaches a remote server only when allowed and only over TLS", () => {
  assert.equal(assertLoopbackWsUrl("wss://t3.example.com/ws", true), "wss://t3.example.com/ws");
  assert.throws(() => assertLoopbackWsUrl("ws://t3.example.com/ws", true), errorCode("INSECURE_WS_URL"));
  assert.equal(assertLoopbackWsUrl("ws://127.0.0.1:3773/ws", true), "ws://127.0.0.1:3773/ws");
});

test("a non-loopback wsUrl is refused before any token is read", async () => {
  const remote = new LocalT3Adapter({ wsUrl: "wss://t3.example.com/ws", token: "test-token" });
  await assert.rejects(remote.listPendingApprovals(), errorCode("INSECURE_WS_URL"));
  await assert.rejects(remote.listPendingQuestions(), errorCode("INSECURE_WS_URL"));
  await assert.rejects(remote.subscribeEvents(() => {}, new AbortController().signal), errorCode("INSECURE_WS_URL"));
  const plaintext = new LocalT3Adapter({ wsUrl: "ws://t3.example.com/ws", allowRemoteWs: true, token: "test-token" });
  await assert.rejects(plaintext.listPendingApprovals(), errorCode("INSECURE_WS_URL"));
});

// --- Token file -------------------------------------------------------------------

test("readSecureTokenFile accepts a 0600 file owned by this user", { skip: posixOnly }, async (t) => {
  const dir = await tempDir(t);
  const path = join(dir, "session.token");
  await writeFile(path, "  abc123\n");
  await chmod(path, 0o600);
  assert.equal(await readSecureTokenFile(path), "abc123");
});

test("readSecureTokenFile rejects a 0644 file and any other group or other access", { skip: posixOnly }, async (t) => {
  const dir = await tempDir(t);
  const path = join(dir, "session.token");
  await writeFile(path, "abc123");
  for (const mode of [0o644, 0o640, 0o604, 0o607, 0o666]) {
    await chmod(path, mode);
    await assert.rejects(readSecureTokenFile(path), { ...errorCode("TOKEN_INSECURE"), message: /chmod 600/ }, `mode ${mode.toString(8)}`);
  }
});

test("readSecureTokenFile rejects a symlink, a directory, an empty and a missing file", { skip: posixOnly }, async (t) => {
  const dir = await tempDir(t);
  const real = join(dir, "real.token");
  await writeFile(real, "abc123", { mode: 0o600 });
  const link = join(dir, "link.token");
  await symlink(real, link);
  await assert.rejects(readSecureTokenFile(link), { ...errorCode("TOKEN_INSECURE"), message: /symbolic link/ });

  await assert.rejects(readSecureTokenFile(dir), errorCode("TOKEN_INSECURE"));

  const empty = join(dir, "empty.token");
  await writeFile(empty, " \n", { mode: 0o600 });
  await assert.rejects(readSecureTokenFile(empty), errorCode("NO_TOKEN"));

  await assert.rejects(readSecureTokenFile(join(dir, "missing.token")), errorCode("NO_TOKEN"));
});

test("an insecure token file is refused before connecting", { skip: posixOnly }, async (t) => {
  const dir = await tempDir(t);
  const path = join(dir, "session.token");
  await writeFile(path, "abc123");
  await chmod(path, 0o644);
  const adapter = new LocalT3Adapter({ tokenPath: path, wsUrl: "ws://127.0.0.1:1/ws" });
  await assert.rejects(adapter.listPendingApprovals(), errorCode("TOKEN_INSECURE"));
  await assert.rejects(adapter.respondToApproval("req-1", "approve_once", true), errorCode("TOKEN_INSECURE"));
});

// --- Approval and question guards ----------------------------------------------------

test("respondToApproval refuses anything a human did not approve, before touching T3 Code", async () => {
  const adapter = new LocalT3Adapter();
  for (const decision of ["approve_once", "deny"] as const) {
    await assert.rejects(adapter.respondToApproval("req-1", decision, false), errorCode("USER_APPROVAL_REQUIRED"));
  }
  await assert.rejects(adapter.respondToApproval("req-1", "always" as never, true), errorCode("INVALID_DECISION"));
});

test("answerQuestion validates the answer before touching T3 Code", async () => {
  const adapter = new LocalT3Adapter();
  await assert.rejects(adapter.answerQuestion("req-2", "  ", true), errorCode("INVALID_ANSWER"));
  await assert.rejects(adapter.answerQuestion("req-2", ["ok", ""], true), errorCode("INVALID_ANSWER"));
  await assert.rejects(adapter.answerQuestion("req-2", "x".repeat(4001), true), errorCode("INVALID_ANSWER"));
  await assert.rejects(adapter.answerQuestion("req-2", "approve", false), errorCode("USER_APPROVAL_REQUIRED"));
  await assert.rejects(adapter.answerQuestion("req-2", "deny", false), errorCode("USER_APPROVAL_REQUIRED"));
  // Without a token the adapter fails with NO_TOKEN, which proves the checks above came first.
  await assert.rejects(adapter.answerQuestion("req-2", "approve", true), errorCode("NO_TOKEN"));
});

test("reconnectDelayMs backs off exponentially and never exceeds 30 s", () => {
  assert.equal(reconnectDelayMs(0, () => 0), 500);
  assert.equal(reconnectDelayMs(0, () => 1), 1000);
  assert.equal(reconnectDelayMs(3, () => 1), 8000);
  assert.equal(reconnectDelayMs(6, () => 1), 30_000);
  assert.equal(reconnectDelayMs(40, () => 1), 30_000);
  let previous = 0;
  for (let failures = 0; failures < 12; failures += 1) {
    const next = reconnectDelayMs(failures, () => 0.25);
    assert.ok(next >= previous, `delay shrank at ${failures} failures`);
    assert.ok(next <= 30_000);
    previous = next;
  }
});

// --- CLI integration through a fake t3 executable ------------------------------------

test("listWorkflows returns each workflow name once, taken from the runs t3 lists", { skip: posixOnly }, async (t) => {
  const dir = await tempDir(t);
  const cli = join(dir, "t3");
  await writeFile(
    cli,
    "#!/bin/sh\n" +
      "printf '%s' '[{\"runId\":\"r1\",\"workflow\":\"daily-briefing\",\"status\":\"completed\"},{\"runId\":\"r2\",\"workflow\":\"daily-briefing\",\"status\":\"running\"},{\"runId\":\"r3\",\"workflow\":\"cleanup\"}]'\n",
    { mode: 0o755 },
  );
  const adapter = new LocalT3Adapter({ cli });
  assert.deepEqual(await adapter.listWorkflows(), [{ name: "daily-briefing" }, { name: "cleanup" }]);
  assert.deepEqual(await adapter.listWorkflowRuns(), [
    { runId: "r1", workflow: "daily-briefing", status: "completed" },
    { runId: "r2", workflow: "daily-briefing", status: "running" },
    { runId: "r3", workflow: "cleanup" },
  ]);
});

test("startWorkflow passes name, key and input to t3 and reads run.runId", { skip: posixOnly }, async (t) => {
  const dir = await tempDir(t);
  const log = join(dir, "args.log");
  const cli = join(dir, "t3");
  await writeFile(
    cli,
    "#!/bin/sh\n" +
      `printf '%s\\n' "$@" > "${log}"\n` +
      "printf '%s' '{\"run\":{\"runId\":\"run_new\",\"workflow\":\"daily-briefing\"},\"steps\":[]}'\n",
    { mode: 0o755 },
  );
  const adapter = new LocalT3Adapter({ cli });
  assert.deepEqual(await adapter.startWorkflow("daily-briefing", "brief-1", { topic: "t3" }), { runId: "run_new" });
  assert.equal(await readFile(log, "utf8"), "workflow\nstart\ndaily-briefing\n--key\nbrief-1\n--input\n{\"topic\":\"t3\"}\n--json\n");
});

test("settleThread calls t3 thread settle --json and rejects empty ids", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3bot-settle-"));
  const cli = join(dir, "t3");
  const log = join(dir, "args.log");
  await writeFile(cli, `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\nprintf '%s' '{"ok":true}'\n`, { mode: 0o755 });
  const adapter = new LocalT3Adapter({ cli });
  await assert.rejects(adapter.settleThread("  "), errorCode("INVALID_THREAD_ID"));
  await adapter.settleThread("thread-old-1");
  assert.equal(await readFile(log, "utf8"), "thread\nsettle\nthread-old-1\n--json\n");
});

test("a CLI failure surfaces as T3AdapterError", async () => {
  const adapter = new LocalT3Adapter({ cli: "/nonexistent/t3", commandTimeoutMs: 2_000 });
  await assert.rejects(adapter.listWorkflowRuns(), errorCode("CLI_FAILED"));
  assert.deepEqual(await adapter.health(), { ok: false, detail: "t3 --version failed: spawn /nonexistent/t3 ENOENT" });
});

test("a CLI failure reports the provider cause, never the user's message text", { skip: posixOnly }, async (t) => {
  const dir = await tempDir(t);
  const cli = join(dir, "t3");
  await writeFile(
    cli,
    "#!/bin/sh\n" +
      'if [ "$1" = "thread" ] && [ "$2" = "send" ]; then echo "model not found" >&2; exit 1; fi\n' +
      "printf 'ok'\n",
    { mode: 0o755 },
  );
  const adapter = new LocalT3Adapter({ cli });
  const caught = await adapter
    .sendToThread("t-1", "429 please hurry, we are close to the limit reached")
    .then(() => null, (err: unknown) => err as T3AdapterError);
  assert.ok(caught instanceof T3AdapterError);
  assert.equal(caught.code, "CLI_FAILED");
  assert.equal(caught.detail, "model not found");
  assert.equal(caught.message, "t3 thread send failed: model not found");
  for (const leak of ["429", "hurry", "limit reached"]) {
    assert.ok(!caught.message.includes(leak), `user text leaked into the failure message: ${leak}`);
  }
});

test("a long CLI stderr keeps its tail, where the provider's verdict lives", { skip: posixOnly }, async (t) => {
  const dir = await tempDir(t);
  const cli = join(dir, "t3");
  await writeFile(
    cli,
    "#!/bin/sh\n" +
      `printf '%s\\n' "$(head -c 600 /dev/zero | tr '\\0' 'x')" >&2\n` +
      'echo "Error 429: Too Many Requests" >&2\n' +
      "exit 1\n",
    { mode: 0o755 },
  );
  const adapter = new LocalT3Adapter({ cli });
  const caught = await adapter.sendToThread("t-1", "innocent user text").then(
    () => null,
    (err: unknown) => err as T3AdapterError,
  );
  assert.ok(caught instanceof T3AdapterError);
  assert.ok((caught.detail ?? "").length <= 500, "detail must stay capped");
  assert.match(caught.detail ?? "", /Error 429: Too Many Requests$/, "the verdict at the end of stderr must survive");
  assert.ok(!caught.message.includes("innocent user text"));
});

// --- Pending approvals and questions over the orchestration protocol ----------------

test("lists pending approvals and questions and sends the bearer token to the loopback server", async (t) => {
  const server = await startFakeT3(scriptedHandler({ threads: SHELL_THREADS, threadsInSecondSnapshot: true, projections: PROJECTIONS }));
  t.after(() => server.close());
  const adapter = new LocalT3Adapter({ wsUrl: server.url, token: "test-token" });

  assert.deepEqual(await adapter.listPendingApprovals(), [
    { requestId: "req-1", threadId: "t1", kind: "command", summary: "rm -rf build", createdAt: CREATED_AT },
  ]);
  assert.deepEqual(await adapter.listPendingQuestions(), [
    {
      requestId: "req-2",
      threadId: "t2",
      kind: "user_input",
      prompt: "Which color?",
      options: [
        { answer: "blue", label: "Blue", description: "Cool" },
        { answer: "Red", label: "Red" },
      ],
      allowCustomAnswer: true,
      multiSelect: false,
      createdAt: CREATED_AT,
    },
  ]);
  assert.equal(server.connections.length, 2);
  for (const connection of server.connections) {
    assert.equal(connection.authorization, "Bearer test-token");
  }
  const subscribe = server.received.find((message) => message.tag === "orchestration.subscribeShell");
  assert.deepEqual(subscribe, { _tag: "Request", id: "1", tag: "orchestration.subscribeShell", payload: {}, headers: [] });
  assert.ok(server.received.some((message) => message._tag === "Interrupt" && message.requestId === "1"));
});

test("respondToApproval dispatches one single-use decision and returns a receipt", async (t) => {
  const commands: Record<string, unknown>[] = [];
  const server = await startFakeT3(
    scriptedHandler({ threads: SHELL_THREADS, projections: PROJECTIONS, onCommand: (command) => commands.push(command) }),
  );
  t.after(() => server.close());
  const adapter = new LocalT3Adapter({ wsUrl: server.url, token: "test-token", approvalReceiptTtlMs: 60_000 });

  const receipt = await adapter.respondToApproval("req-1", "approve_once", true);
  assert.equal(receipt.requestId, "req-1");
  assert.equal(receipt.threadId, "t1");
  assert.equal(receipt.decision, "approve_once");
  assert.match(receipt.commandId, /^t3bot:[0-9a-f-]{36}$/);
  assert.equal(Date.parse(receipt.expiresAt) - Date.parse(receipt.issuedAt), 60_000);
  assert.deepEqual(commands, [
    {
      type: "runtime-request.respond",
      commandId: receipt.commandId,
      threadId: "t1",
      requestId: "req-1",
      decision: "accept",
    },
  ]);

  await adapter.respondToApproval("req-1", "deny", true);
  assert.equal((commands[1] as { decision: string }).decision, "decline");
  assert.equal(commands.length, 2);

  await assert.rejects(adapter.respondToApproval("req-unknown", "approve_once", true), errorCode("REQUEST_NOT_FOUND"));
  await assert.rejects(adapter.respondToApproval("req-2", "approve_once", true), errorCode("REQUEST_NOT_FOUND"));
  assert.equal(commands.length, 2);
});

test("respondToApproval refuses a decision T3 Code does not offer", async (t) => {
  const projections = {
    t1: {
      runtimeRequests: [{ id: "req-1", kind: "command", status: "pending" }],
      turnItems: [{ type: "approval_request", requestId: "req-1", prompt: "Deploy", options: [{ decision: "decline" }] }],
    },
  };
  const server = await startFakeT3(scriptedHandler({ threads: [SHELL_THREADS[0]], projections }));
  t.after(() => server.close());
  const adapter = new LocalT3Adapter({ wsUrl: server.url, token: "test-token" });

  await assert.rejects(adapter.respondToApproval("req-1", "approve_once", true), errorCode("DECISION_NOT_OFFERED"));
});

test("respondToApproval refuses requests without details or no longer answerable", async (t) => {
  const projections = {
    t1: { runtimeRequests: [{ id: "req-1", kind: "command", status: "pending" }] },
    t2: {
      runtimeRequests: [
        { id: "req-2", kind: "file-change", status: "pending", responseCapability: { type: "not_resumable", reason: "Provider session is gone" } },
      ],
      turnItems: [{ type: "approval_request", requestId: "req-2", prompt: "Write .env", options: [{ decision: "accept" }] }],
    },
  };
  const server = await startFakeT3(scriptedHandler({ threads: SHELL_THREADS, projections }));
  t.after(() => server.close());
  const adapter = new LocalT3Adapter({ wsUrl: server.url, token: "test-token" });

  await assert.rejects(adapter.respondToApproval("req-1", "approve_once", true), errorCode("DETAILS_UNAVAILABLE"));
  await assert.rejects(adapter.respondToApproval("req-2", "approve_once", true), {
    ...errorCode("NOT_ANSWERABLE"),
    message: "Provider session is gone",
  });
  const unanswerable = (await adapter.listPendingApprovals()).find((entry) => entry.requestId === "req-2");
  assert.equal(unanswerable?.kind, "file-change");
  assert.equal(unanswerable?.summary, "Write .env");
});

test("answerQuestion sends answers keyed by T3's question id, like t3a.py", async (t) => {
  const commands: Record<string, unknown>[] = [];
  const questions = {
    t2: {
      runtimeRequests: [{ id: "req-2", kind: "user_input", status: "pending" }],
      turnItems: [
        {
          type: "user_input_request",
          requestId: "req-2",
          questions: [
            {
              id: "q1",
              question: "Which color?",
              options: [
                { label: "Blue", value: "blue" },
                { label: "Red" },
                { label: "Green", value: "green" },
              ],
              allowCustomAnswer: false,
              multiSelect: true,
              minSelections: 1,
            },
          ],
        },
      ],
    },
  };
  const server = await startFakeT3(
    scriptedHandler({ threads: [SHELL_THREADS[1]], projections: questions, onCommand: (command) => commands.push(command) }),
  );
  t.after(() => server.close());
  const adapter = new LocalT3Adapter({ wsUrl: server.url, token: "test-token" });

  const sent = await adapter.answerQuestion("req-2", "Blue", false);
  assert.deepEqual(sent, { requestId: "req-2", threadId: "t2", answers: { q1: ["blue"] } });
  assert.deepEqual(
    (commands[0] as { answers: unknown }).answers,
    { q1: ["blue"] },
  );
  assert.equal((commands[0] as { type: string }).type, "runtime-request.respond");

  await adapter.answerQuestion("req-2", ["Blue", "Green"], false);
  assert.deepEqual((commands[1] as { answers: unknown }).answers, { q1: ["blue", "green"] });
  await assert.rejects(adapter.answerQuestion("req-2", "Purple", false), errorCode("ANSWER_NOT_A_CHOICE"));
  const deduped = await adapter.answerQuestion("req-2", ["Blue", "blue"], false);
  assert.deepEqual(deduped.answers, { q1: ["blue"] });
  await assert.rejects(adapter.answerQuestion("unknown-request", "Blue", false), errorCode("REQUEST_NOT_FOUND"));
  assert.equal(commands.length, 3);
});

test("answerQuestion sends custom text as-is and refuses multi-question requests", async (t) => {
  const projections = {
    t2: {
      runtimeRequests: [{ id: "req-2", kind: "user_input", status: "pending" }, { id: "req-5", kind: "user_input", status: "pending" }],
      turnItems: [
        {
          type: "user_input_request",
          requestId: "req-2",
          questions: [{ id: "q1", question: "Name?", options: [{ label: "A" }, { label: "B" }] }],
        },
        {
          type: "user_input_request",
          requestId: "req-5",
          questions: [
            { id: "q1", question: "First?" },
            { id: "q2", question: "Second?" },
          ],
        },
      ],
    },
  };
  const commands: Record<string, unknown>[] = [];
  const server = await startFakeT3(
    scriptedHandler({ threads: [SHELL_THREADS[1]], projections, onCommand: (command) => commands.push(command) }),
  );
  t.after(() => server.close());
  const adapter = new LocalT3Adapter({ wsUrl: server.url, token: "test-token" });

  assert.deepEqual(await adapter.answerQuestion("req-2", "my own plan", false), {
    requestId: "req-2",
    threadId: "t2",
    answers: { q1: "my own plan" },
  });
  await assert.rejects(adapter.answerQuestion("req-5", "yes", false), errorCode("MULTI_QUESTION"));

  const pending = await adapter.listPendingQuestions();
  assert.equal(pending.length, 2);
  assert.deepEqual(pending[1], {
    requestId: "req-5",
    threadId: "t2",
    kind: "user_input",
    prompt: "First? / Second?",
    options: [],
    allowCustomAnswer: false,
    multiSelect: false,
    createdAt: pending[1].createdAt,
  });
  assert.equal(commands.length, 1);
});

test("a rejected scope surfaces as TOKEN_SCOPE", async (t) => {
  const server = await startFakeT3(scriptedHandler({ threads: SHELL_THREADS, projectionFailure: true }));
  t.after(() => server.close());
  const adapter = new LocalT3Adapter({ wsUrl: server.url, token: "test-token" });
  await assert.rejects(adapter.listPendingApprovals(), errorCode("TOKEN_SCOPE"));
});

// --- Persistent shell subscription ----------------------------------------------------

async function collectUntil(
  adapter: LocalT3Adapter,
  isLast: (events: T3ShellEvent[]) => boolean,
): Promise<{ events: T3ShellEvent[]; done: Promise<void> }> {
  const controller = new AbortController();
  const events: T3ShellEvent[] = [];
  const done = adapter.subscribeEvents((event) => {
    events.push(event);
    if (isLast(events)) controller.abort();
  }, controller.signal);
  return { events, done };
}

function lastEvent(events: T3ShellEvent[]): T3ShellEvent | undefined {
  return events.at(-1);
}

test("subscribeEvents follows the shell stream and interrupts it on abort", async (t) => {
  const interrupts: string[] = [];
  let pushed = false;
  const server = await startFakeT3((message, connection) => {
    const request = requestOf(message);
    if (request?.tag === "orchestration.subscribeShell") {
      replyChunk(
        connection,
        request.id,
        snapshotValues([{ id: "t1", title: "Cleanup" }, { id: "t2", pendingRuntimeRequest: { id: "req-2", kind: "user_input" } }]),
      );
    } else if (message._tag === "Ack" && !pushed) {
      pushed = true;
      replyChunk(connection, String(message.requestId), [
        { kind: "cursor", sequence: 2 },
        { kind: "thread.updated", sequence: 3, location: "active", thread: { id: "t3", pendingRuntimeRequest: { id: "req-3", kind: "command" } } },
        { kind: "thread.patched", sequence: 4, location: "active", threadId: "t2", patch: { title: "New" } },
        { kind: "thread.removed", sequence: 5, location: "active", threadId: "t1" },
      ]);
    } else if (message._tag === "Interrupt") {
      interrupts.push(String(message.requestId));
      interruptExit(connection, String(message.requestId));
    }
  });
  t.after(() => server.close());
  const adapter = new LocalT3Adapter({ wsUrl: server.url, token: "test-token" });

  const { events, done } = await collectUntil(adapter, (seen) => {
    const last = lastEvent(seen);
    return last?.type === "change" && last.kind === "thread.removed";
  });
  await done;

  assert.deepEqual(events, [
    { type: "connected" },
    {
      type: "snapshot",
      threads: [
        { id: "t1", title: "Cleanup", pendingRuntimeRequest: null },
        { id: "t2", pendingRuntimeRequest: { id: "req-2", kind: "user_input" } },
      ],
    },
    { type: "change", kind: "cursor" },
    { type: "change", kind: "thread.updated", threadId: "t3", pending: { id: "req-3", kind: "command" } },
    { type: "change", kind: "thread.patched", threadId: "t2" },
    { type: "change", kind: "thread.removed", threadId: "t1", pending: null },
  ]);
  assert.deepEqual(interrupts, ["1"]);
  assert.ok(server.received.filter((message) => message._tag === "Ack").length >= 1);
});

test("subscribeEvents reconnects with backoff after the server drops the connection", async (t) => {
  let connections = 0;
  const server = await startFakeT3((message, connection) => {
    const request = requestOf(message);
    if (request?.tag === "orchestration.subscribeShell") {
      connections += 1;
      replyChunk(connection, request.id, snapshotValues([]));
      if (connections === 1) setImmediate(() => connection.close());
    } else if (message._tag === "Interrupt") {
      interruptExit(connection, String(message.requestId));
    }
  });
  t.after(() => server.close());
  const adapter = new LocalT3Adapter({ wsUrl: server.url, token: "test-token" });

  const { events, done } = await collectUntil(adapter, (seen) => seen.filter((event) => event.type === "snapshot").length === 2);
  await done;

  assert.deepEqual(
    events.map((event) => event.type),
    ["connected", "snapshot", "reconnecting", "connected", "snapshot"],
  );
  const retry = events.find((event) => event.type === "reconnecting");
  assert.equal(retry?.type === "reconnecting" ? retry.attempt : null, 1);
  assert.ok(retry && retry.type === "reconnecting" && retry.retryInMs >= 500 && retry.retryInMs <= 1_000);
  assert.match(retry && retry.type === "reconnecting" ? retry.detail : "", /closed/i);
  assert.equal(connections, 2);
});

test("subscribeEvents fails loudly on a snapshot format t3bot cannot read", async (t) => {
  const server = await startFakeT3((message, connection) => {
    const request = requestOf(message);
    if (request?.tag === "orchestration.subscribeShell") {
      replyChunk(connection, request.id, [{ kind: "snapshot", ids: ["t1"], snapshot: { threads: [0] } }]);
    }
  });
  t.after(() => server.close());
  const adapter = new LocalT3Adapter({ wsUrl: server.url, token: "test-token" });

  const events: T3ShellEvent[] = [];
  await assert.rejects(adapter.subscribeEvents((event) => events.push(event)), errorCode("T3_PROTOCOL"));
  assert.deepEqual(events.map((event) => event.type), ["connected"]);
});

test("subscribeEvents with an already aborted signal does nothing", async () => {
  const adapter = new LocalT3Adapter({ wsUrl: "wss://t3.example.com/ws", token: "test-token" });
  const controller = new AbortController();
  controller.abort();
  await adapter.subscribeEvents(() => {}, controller.signal);
});

test("startThread passes --title when provided", async (t) => {
  const dir = await tempDir(t);
  const argsFile = join(dir, "args.json");
  const script = join(dir, "fake-t3.sh");
  await writeFile(
    script,
    `#!/usr/bin/env node\nconst fs = require('fs');\nfs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\nconsole.log(JSON.stringify({ threadId: 't-titled-1' }));\n`,
    { mode: 0o755 },
  );
  const adapter = new LocalT3Adapter({ cli: script });
  const res = await adapter.startThread("/proj", "hello", undefined, "t3bot Chat");
  assert.equal(res.threadId, "t-titled-1");
  const argv = JSON.parse(await readFile(argsFile, "utf8")) as string[];
  const idx = argv.indexOf("--title");
  assert.ok(idx >= 0, "expected --title flag in CLI args");
  assert.equal(argv[idx + 1], "t3bot Chat");
});

test("sendAttachmentsToThread uses T3 MCP prepare -> POST bytes -> send and discards on failure", async (t) => {
  const { createServer } = await import("node:http");
  const events: string[] = [];
  let failUpload = false;
  let uploadedBytes = Buffer.alloc(0);
  let sentPayload: Record<string, unknown> | null = null;

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const addr = server.address() as { port: number };
    const origin = `http://127.0.0.1:${addr.port}`;

    if (req.url === "/api/attachments/upload/tok-1" && req.method === "POST") {
      events.push("upload");
      if (failUpload) {
        res.writeHead(500);
        res.end("boom");
        return;
      }
      uploadedBytes = body;
      res.writeHead(200);
      res.end("ok");
      return;
    }

    if (req.url === "/mcp" && req.method === "POST") {
      assert.equal(req.headers.authorization, "Bearer mcp-secret");
      const msg = JSON.parse(body.toString("utf8")) as { id: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      if (msg.method === "initialize") {
        events.push("init");
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26" } }));
        return;
      }
      const tool = msg.params?.name;
      if (tool === "t3_attachment_prepare_upload") {
        events.push("prepare");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    attachmentId: "pending-1-txt",
                    relativeUrl: "/api/attachments/upload/tok-1",
                    uploadUrl: `${origin}/api/attachments/upload/tok-1`,
                  }),
                },
              ],
            },
          }),
        );
        return;
      }
      if (tool === "t3_thread_send_attachments") {
        events.push("send");
        sentPayload = msg.params?.arguments ?? null;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "{}" }] } }));
        return;
      }
      if (tool === "t3_attachment_discard") {
        events.push("discard");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "{}" }] } }));
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;

  const adapter = new LocalT3Adapter({
    mcpUrl: `http://127.0.0.1:${port}/mcp`,
    mcpToken: "mcp-secret",
  });

  // Happy path
  await adapter.sendAttachmentsToThread("t-1", "Look at this", [
    { type: "file", name: "hello.txt", mimeType: "text/plain", bytes: new Uint8Array(Buffer.from("hello world")) },
  ]);
  assert.deepEqual(events, ["init", "prepare", "upload", "send"]);
  assert.equal(uploadedBytes.toString("utf8"), "hello world");
  assert.equal(sentPayload?.threadId, "t-1");
  assert.equal(sentPayload?.message, "Look at this");

  // Upload failure must discard the prepared attachment
  events.length = 0;
  failUpload = true;
  await assert.rejects(
    adapter.sendAttachmentsToThread("t-1", "Oops", [
      { type: "file", name: "hello.txt", mimeType: "text/plain", bytes: new Uint8Array(Buffer.from("x")) },
    ]),
    errorCode("UPLOAD_FAILED"),
  );
  assert.deepEqual(events, ["init", "prepare", "upload", "discard"]);
});
