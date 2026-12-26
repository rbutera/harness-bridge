import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonRpcDecoder, encode, type JsonRpcMessage } from "../src/lib/jsonrpc.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

import {
  AppServerClient,
  DEFAULT_IDLE_TIMEOUT_MS,
  IDLE_TIMEOUT_ENV_VAR,
  resolveIdleTimeoutMs,
} from "../src/lib/app-server.js";

const IDLE_MS = 1_000;

interface FakeServer {
  child: EventEmitter;
  sent: JsonRpcMessage[];
  stdinEnded: boolean;
  signals: string[];
  /** Hold the reply to this method until `release` is called. */
  hold?: string;
  /** Answer this method with an error. */
  rejects?: string;
  /** Say nothing about MCP servers when a thread opens. */
  silentServers?: boolean;
  /** Accept turns without ever completing them. */
  silentTurns?: boolean;
  release: () => void;
  exit: () => void;
  write: (raw: string) => void;
}

/** A `codex app-server` stand-in that exits when its stdin closes, unless `stubborn`. */
function createFakeServer(options: { stubborn?: boolean; slowExit?: boolean } = {}): FakeServer {
  const stdout = new EventEmitter();
  const decoder = new JsonRpcDecoder();
  const held: Array<() => void> = [];
  let exited = false;

  const fake: FakeServer = {
    child: new EventEmitter(),
    sent: [],
    stdinEnded: false,
    signals: [],
    release: () => {
      fake.hold = undefined;
      for (const reply of held.splice(0)) reply();
    },
    exit: () => {
      if (exited) return;
      exited = true;
      fake.child.emit("exit", 0);
    },
    write: (raw) => stdout.emit("data", Buffer.from(raw)),
  };

  const reply = (message: JsonRpcMessage) => {
    if (message.method === fake.rejects) {
      fake.write(encode({ id: message.id, error: { code: -32600, message: "rejected" } }));
      return;
    }
    const params = (message.params ?? {}) as { threadId?: string };
    const threadId = params.threadId ?? "T1";
    const result = message.method?.startsWith("thread/") ? { thread: { id: threadId } } : {};
    fake.write(encode({ id: message.id, result }));
    if (/^thread\/(start|resume)$/.test(message.method ?? "") && !fake.silentServers) {
      // Ready at once, so a turn starts without the clock having to move.
      const params = { threadId, name: "serena", status: "ready", error: null };
      fake.write(encode({ method: "mcpServer/startupStatus/updated", params }));
    }
    if (message.method === "turn/start" && !fake.silentTurns) {
      fake.write(encode({ method: "turn/completed", params: { threadId } }));
    }
  };

  const stdin = Object.assign(new EventEmitter(), {
    write: (data: string) => {
      for (const message of decoder.push(data)) {
        fake.sent.push(message);
        if (message.method === fake.hold) held.push(() => reply(message));
        else queueMicrotask(() => reply(message));
      }
      return true;
    },
    end: () => {
      fake.stdinEnded = true;
      if (!options.stubborn && !options.slowExit) queueMicrotask(fake.exit);
    },
  });

  Object.assign(fake.child, {
    stdout,
    stderr: new EventEmitter(),
    stdin,
    kill: (signal = "SIGTERM") => {
      fake.signals.push(signal);
      if (!options.stubborn || signal === "SIGKILL") queueMicrotask(fake.exit);
      return true;
    },
  });
  return fake;
}

function spawnReturns(...servers: FakeServer[]): void {
  for (const server of servers) spawnMock.mockReturnValueOnce(server.child);
}

const methods = (server: FakeServer) => server.sent.map((message) => message.method);
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  spawnMock.mockReset();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("AppServerClient idle shutdown", () => {
  it("ends the app-server once no turn has run for the idle time, and not before", async () => {
    const server = createFakeServer();
    spawnReturns(server);
    const client = new AppServerClient({ idleTimeoutMs: IDLE_MS });
    await client.runTurn({ prompt: "hi" });

    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(server.stdinEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.stdinEnded).toBe(true);
    // It left by itself when its stdin closed, so no signal was needed.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.signals).toEqual([]);
  });

  it("counts the idle time from the end of the latest turn", async () => {
    const server = createFakeServer();
    spawnReturns(server);
    const client = new AppServerClient({ idleTimeoutMs: IDLE_MS });
    await client.runTurn({ prompt: "one" });
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    await client.runTurn({ prompt: "two" });
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(server.stdinEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.stdinEnded).toBe(true);
  });

  // Each of these holds a call at a different point between arriving and finishing.
  it.each(["initialize", "thread/start", "turn/start", "thread/unsubscribe"])(
    "never ends the app-server while a call is waiting on %s",
    async (method) => {
      const warm = createFakeServer();
      const next = createFakeServer();
      spawnReturns(warm, next);
      const client = new AppServerClient({ idleTimeoutMs: IDLE_MS });
      // Leave an idle timer about to fire, so the call has to stop it.
      await client.runTurn({ prompt: "warm up" });
      await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
      let server = warm;
      if (method === "initialize") {
        warm.exit();
        server = next;
      }
      server.sent.length = 0;
      server.hold = method;
      const turn = client.runTurn({ prompt: "slow" });
      // Below the 10s unsubscribe bound, far above the idle time.
      await vi.advanceTimersByTimeAsync(IDLE_MS * 9);
      expect(methods(server)).toContain(method);
      expect(server.stdinEnded).toBe(false);

      server.release();
      await flush();
      expect((await turn).threadId).toBe("T1");
      await vi.advanceTimersByTimeAsync(IDLE_MS);
      expect(server.stdinEnded).toBe(true);
    },
  );

  it("never ends the app-server while a call is still working out its config", async () => {
    const server = createFakeServer();
    spawnReturns(server);
    const client = new AppServerClient({ idleTimeoutMs: IDLE_MS });
    await client.runTurn({ prompt: "warm up" });
    let ready = (_config: undefined) => {};
    const config = new Promise<undefined>((done) => (ready = done));
    const turn = client.runTurn({ prompt: "slow", config });
    await vi.advanceTimersByTimeAsync(IDLE_MS * 5);
    expect(server.stdinEnded).toBe(false);
    ready(undefined);
    await flush();
    expect((await turn).threadId).toBe("T1");
  });

  it("waits for the last of several overlapping turns", async () => {
    const server = createFakeServer();
    spawnReturns(server);
    const client = new AppServerClient({ idleTimeoutMs: IDLE_MS });
    await client.runTurn({ prompt: "warm up" });
    server.hold = "turn/start";
    const slow = client.runTurn({ prompt: "slow", resumeThreadId: "SLOW" });
    await flush();
    server.hold = undefined;
    await client.runTurn({ prompt: "quick", resumeThreadId: "QUICK" });
    await vi.advanceTimersByTimeAsync(IDLE_MS * 5);
    expect(server.stdinEnded).toBe(false);
    server.release();
    await flush();
    await slow;
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(server.stdinEnded).toBe(true);
  });

  it("starts a new app-server after a shutdown and resumes the old thread on it", async () => {
    const first = createFakeServer();
    const second = createFakeServer();
    spawnReturns(first, second);
    const client = new AppServerClient({ idleTimeoutMs: IDLE_MS });
    const { threadId } = await client.runTurn({ prompt: "one" });
    await vi.advanceTimersByTimeAsync(IDLE_MS);

    const resumed = await client.runTurn({ prompt: "two", resumeThreadId: threadId });
    expect(resumed.threadId).toBe("T1");
    expect(methods(second).slice(0, 2)).toEqual(["initialize", "thread/resume"]);
    // The new server gets the same idle treatment.
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(second.stdinEnded).toBe(true);
  });

  it("holds a call that arrives mid-shutdown until the old server is gone", async () => {
    const first = createFakeServer({ slowExit: true });
    const second = createFakeServer();
    spawnReturns(first, second);
    const client = new AppServerClient({ idleTimeoutMs: IDLE_MS });
    await client.runTurn({ prompt: "one" });
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(first.stdinEnded).toBe(true);
    // Half a line left in the old pipe must not corrupt the new server's stream.
    first.write('{"half":');

    const sentBefore = first.sent.length;
    const turn = client.runTurn({ prompt: "two", resumeThreadId: "T1" });
    await flush();
    expect(spawnMock).toHaveBeenCalledTimes(1);

    first.exit();
    await flush();
    expect((await turn).errors).toEqual([]);
    expect(first.sent.length).toBe(sentBefore);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("forces out a server that ignores its stdin closing, without failing the next call", async () => {
    const first = createFakeServer({ stubborn: true });
    const second = createFakeServer();
    spawnReturns(first, second);
    const client = new AppServerClient({ idleTimeoutMs: IDLE_MS });
    await client.runTurn({ prompt: "one" });
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    const turn = client.runTurn({ prompt: "two" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(first.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect((await turn).threadId).toBe("T1");
  });

  it("never shuts down when the idle time is 0", async () => {
    const server = createFakeServer();
    spawnReturns(server);
    const client = new AppServerClient({ idleTimeoutMs: 0 });
    await client.runTurn({ prompt: "hi" });
    await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS * 10);
    expect(server.stdinEnded).toBe(false);
    expect(server.signals).toEqual([]);
  });
});

describe("AppServerClient.closeWhenIdle", () => {
  it("ends an idle app-server at once, even with the idle timer off", async () => {
    const server = createFakeServer();
    spawnReturns(server);
    const client = new AppServerClient({ idleTimeoutMs: 0 });
    await client.runTurn({ prompt: "hi" });
    client.closeWhenIdle();
    expect(server.stdinEnded).toBe(true);
  });

  it("lets a running turn finish first", async () => {
    const server = createFakeServer();
    server.hold = "turn/start";
    spawnReturns(server);
    const client = new AppServerClient({ idleTimeoutMs: 0 });
    const turn = client.runTurn({ prompt: "slow" });
    await flush();
    client.closeWhenIdle();
    expect(server.stdinEnded).toBe(false);
    server.release();
    await flush();
    await turn;
    expect(server.stdinEnded).toBe(true);
  });
});

describe("app-servers that fail are not left behind", () => {
  it("fails a running turn when its server crashes, so the replacement can go idle", async () => {
    const first = createFakeServer();
    const second = createFakeServer();
    first.silentTurns = true;
    spawnReturns(first, second);
    const client = new AppServerClient({ idleTimeoutMs: IDLE_MS });
    const turn = client.runTurn({ prompt: "one" }).catch((error: Error) => error.message);
    await flush();
    expect(methods(first)).toContain("turn/start");
    first.exit();
    await flush();
    expect(await turn).toMatch(/exited with code 0/);

    await client.runTurn({ prompt: "two" });
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(second.stdinEnded).toBe(true);
  });

  it("gives each turn lost in one crash its own thread id", async () => {
    const server = createFakeServer();
    server.silentTurns = true;
    spawnReturns(server);
    const client = new AppServerClient({ idleTimeoutMs: 0 });
    const lost = ["A", "B"].map((id) =>
      client.runTurn({ prompt: "hi", resumeThreadId: id }).catch((error: unknown) => error),
    );
    await flush();
    server.exit();
    await flush();
    const ids = (await Promise.all(lost)).map((error) => (error as { threadId?: string }).threadId);
    expect(ids).toEqual(["A", "B"]);
  });

  it("kills a wedged server that ignores SIGTERM", async () => {
    const server = createFakeServer({ stubborn: true });
    server.hold = "mock/hang";
    spawnReturns(server);
    const client = new AppServerClient({ idleTimeoutMs: 0 });
    await client.start();
    const hung = client.request("mock/hang", {}, 30).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await hung).toMatch(/timed out/);
    expect(server.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("ends a server that rejects the handshake but stays alive", async () => {
    const server = createFakeServer();
    server.rejects = "initialize";
    spawnReturns(server);
    const client = new AppServerClient({ idleTimeoutMs: 0 });
    await expect(client.runTurn({ prompt: "hi" })).rejects.toThrow(/rejected/);
    expect(server.signals).toEqual(["SIGTERM"]);
  });
});

describe("a dying app-server never disturbs its replacement", () => {
  it("does not release a thread on the replacement when the old server's turn dies", async () => {
    const wedged = createFakeServer({ stubborn: true });
    const next = createFakeServer();
    wedged.silentTurns = true;
    wedged.hold = "mock/hang";
    spawnReturns(wedged, next);
    const client = new AppServerClient({ idleTimeoutMs: 0 });
    const lost = client.runTurn({ prompt: "one", resumeThreadId: "T" }).catch(() => "lost");
    await flush();
    const hung = client.request("mock/hang", {}, 30).catch(() => "hung");
    await vi.advanceTimersByTimeAsync(30);
    await hung;

    next.silentTurns = true;
    void client.runTurn({ prompt: "two", resumeThreadId: "T" }).catch(() => {});
    await flush();
    wedged.exit();
    await flush();
    expect(await lost).toBe("lost");
    expect(methods(next)).toEqual(["initialize", "thread/resume", "turn/start"]);
  });

  it("does not use a replacement before its handshake when config was still pending", async () => {
    const first = createFakeServer();
    const next = createFakeServer();
    next.hold = "initialize";
    spawnReturns(first, next);
    const client = new AppServerClient({ idleTimeoutMs: 0 });
    await client.start();
    let ready = (_config: undefined) => {};
    const config = new Promise<undefined>((done) => (ready = done));
    const early = client.runTurn({ prompt: "one", config });
    await flush();
    first.exit();
    const other = client.runTurn({ prompt: "two" });
    ready(undefined);
    await flush();
    expect(methods(next)).toEqual(["initialize"]);
    next.release();
    await flush();
    expect((await early).threadId).toBe("T1");
    expect((await other).threadId).toBe("T1");
  });

  it("fails a turn whose server dies while its MCP servers start", async () => {
    const first = createFakeServer();
    const next = createFakeServer();
    next.hold = "initialize";
    spawnReturns(first, next);
    const client = new AppServerClient({ idleTimeoutMs: 0 });
    first.silentServers = true;
    const lost = client.runTurn({ prompt: "one" }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(methods(first)).toEqual(["initialize", "thread/start"]);
    first.exit();
    const other = client.runTurn({ prompt: "two" });
    // Noticed at the next look, not at the end of the wait.
    await vi.advanceTimersByTimeAsync(50);
    // The thread exists, so the caller still gets its id to resume it.
    expect(await lost).toMatchObject({ threadId: "T1" });
    expect(String(await lost)).toMatch(/app-server is not running/);
    expect(methods(next)).toEqual(["initialize"]);
    next.release();
    await flush();
    expect((await other).threadId).toBe("T1");
  });

  it("leaves the replacement alone when a later request on the old one times out", async () => {
    const wedged = createFakeServer({ stubborn: true });
    const next = createFakeServer();
    wedged.hold = "mock/hang";
    spawnReturns(wedged, next);
    const client = new AppServerClient({ idleTimeoutMs: 0 });
    await client.start();
    const swallow = (error: Error) => error.message;
    const early = client.request("mock/hang", {}, 30).catch(swallow);
    const late = client.request("mock/hang", {}, 60).catch(swallow);
    await vi.advanceTimersByTimeAsync(30);
    await client.runTurn({ prompt: "hi" });
    await vi.advanceTimersByTimeAsync(30);
    expect(await early).toMatch(/timed out/);
    expect(await late).toMatch(/timed out/);
    expect(next.signals).toEqual([]);
  });

  it("fails only its own requests when it exits after the next one started", async () => {
    const wedged = createFakeServer({ stubborn: true });
    const next = createFakeServer();
    spawnReturns(wedged, next);
    const client = new AppServerClient({ idleTimeoutMs: IDLE_MS });
    await client.start();
    wedged.hold = "mock/hang";
    const hung = client.request("mock/hang", {}, 30).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(30);
    expect(await hung).toMatch(/timed out/);

    next.hold = "turn/start";
    const turn = client.runTurn({ prompt: "hi" });
    await flush();
    wedged.exit();
    next.release();
    await flush();
    expect((await turn).threadId).toBe("T1");
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});

describe("resolveIdleTimeoutMs", () => {
  it.each([
    [undefined, DEFAULT_IDLE_TIMEOUT_MS],
    ["", DEFAULT_IDLE_TIMEOUT_MS],
    ["nonsense", DEFAULT_IDLE_TIMEOUT_MS],
    ["-5", DEFAULT_IDLE_TIMEOUT_MS],
    ["0", 0],
    ["30000", 30_000],
    // Node fires a longer timer at once, which would mean "shut down immediately".
    ["99999999999", 2 ** 31 - 1],
  ])("reads %j as %d", (raw, expected) => {
    expect(resolveIdleTimeoutMs({ [IDLE_TIMEOUT_ENV_VAR]: raw })).toBe(expected);
  });

  it("defaults to ten minutes", () => {
    expect(DEFAULT_IDLE_TIMEOUT_MS).toBe(600_000);
  });
});
