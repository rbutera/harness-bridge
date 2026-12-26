import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { JsonRpcDecoder, encode, isResponse, type JsonRpcMessage } from "./jsonrpc.js";
import { unrestrictedSandboxPolicy } from "./sandbox-policy.js";
import { PRODUCT_NAME, PRODUCT_TITLE, PRODUCT_VERSION } from "./harness.js";
import { logger, type ProgressReporter } from "./logger.js";
import { resolveTimeoutMs } from "./exec-runner.js";
import type { ThreadConfig } from "./mcp-set.js";
import type { CodexResult } from "./types.js";
import {
  HandshakeError,
  OverloadedError,
  ProtocolError,
  RequestError,
  RequestTimeoutError,
  ServerCrashedError,
  SpawnError,
  mapRequestError,
} from "./app-server-errors.js";
import {
  Method,
  Notification,
  type ErrorNotification,
  type InitializeParams,
  type ItemNotification,
  type McpServerStatusUpdatedNotification,
  type ThreadItemView,
  type ThreadLoadedListParams,
  type ThreadLoadedListResponse,
  type ThreadReadParams,
  type ThreadReadResult,
  type ThreadResumeParams,
  type ThreadStartParams,
  type ThreadStartedResult,
  type ThreadUnsubscribeParams,
  type TokenUsageNotification,
  type TurnInterruptParams,
  type TurnStartParams,
  type TurnStartedResult,
} from "./protocol.js";

/**
 * Phase 2 backend: drive Codex through `codex app-server` instead of spawning a
 * `codex exec` subprocess per call.
 *
 * Why this exists, beyond tidiness. The exec transport has two structural
 * limits that no amount of care around it removes:
 *
 * - **Process cost.** Exec starts a new CLI process for every call.
 * - **No cancellation.** A wedged exec holds its slot until the timeout expires.
 *   `turn/interrupt` cancels a turn in flight.
 *
 * Threads are first-class in the protocol, so concurrency is a protocol feature
 * rather than something the caller works around.
 *
 * This is the default backend as of 1.0. Set `HARNESS_BRIDGE_CODEX_BACKEND=exec`
 * to fall back to the `codex exec` path (see `isAppServerEnabled`).
 *
 * The protocol edge is typed against the generated bindings (src/generated, via
 * src/lib/protocol.ts) rather than hand-shaped `unknown` access, so a wrong field
 * name is a build error rather than a silently-dropped value.
 *
 * **Known behavioural difference, measured 2026-07-22.** `codex exec` refuses to
 * run outside a trusted git directory ("Not inside a trusted directory and
 * --skip-git-repo-check was not specified"); the app-server has no equivalent
 * guard and will happily work in a bare directory. Inside a git repo the two
 * backends returned identical output for the same tool call (17.8s vs 19.5s on
 * a file query). Treat the missing guard as a real difference, not an
 * improvement: it removes a check that today prevents a stray call from acting
 * somewhere unintended.
 */

export const BACKEND_ENV_VAR = "HARNESS_BRIDGE_CODEX_BACKEND";
export const LEGACY_BACKEND_ENV_VAR = "CODEX_BRIDGE_BACKEND";

/**
 * True when the app-server backend is active. It is the default as of 1.0, so
 * this returns true unless the caller has explicitly opted back into exec with
 * `HARNESS_BRIDGE_CODEX_BACKEND=exec` (or the legacy `CODEX_BRIDGE_BACKEND=exec`).
 * The value `app-server` is still accepted as an explicit no-op for anyone who
 * pinned it under the old default.
 */
export function isAppServerEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env[BACKEND_ENV_VAR] ?? env[LEGACY_BACKEND_ENV_VAR]) !== "exec";
}

/**
 * How long to wait for a single app-server JSON-RPC response before treating the
 * server as wedged.
 *
 * The failure this bounds is real and was expensive: under memory pressure the
 * `codex app-server` gets swapped out and stops answering. A protocol request
 * (`initialize`, `thread/start`, `turn/start`) then never comes back, and with no
 * timeout the whole call hangs until the MCP client's own ~30-minute limit fires.
 * A bounded request turns "hangs for half an hour" into "fails in two minutes and
 * the next call spawns a fresh server".
 */
export const REQUEST_TIMEOUT_ENV_VAR = "HARNESS_BRIDGE_APP_SERVER_REQUEST_TIMEOUT_MS";

function resolveRequestTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env[REQUEST_TIMEOUT_ENV_VAR];
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 120_000;
}

/**
 * How long the app-server may sit with no turn in flight before the bridge ends it.
 *
 * Unsubscribing a thread lets Codex unload its MCP servers, but that depends on
 * every thread being found and released, and the app-server itself stays resident
 * for the life of the session. Ending the process bounds both. The next call spawns
 * a new one, and threads resume by id because they live in Codex's own storage.
 */
export const IDLE_TIMEOUT_ENV_VAR = "HARNESS_BRIDGE_CODEX_IDLE_TIMEOUT_MS";
export const DEFAULT_IDLE_TIMEOUT_MS = 600_000;

/** Node runs a timer longer than this immediately, so a larger value is capped. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** `0` turns idle shutdown off. Anything that is not a number >= 0 gets the default. */
export function resolveIdleTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[IDLE_TIMEOUT_ENV_VAR]?.trim();
  if (!raw) return DEFAULT_IDLE_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_IDLE_TIMEOUT_MS;
  return Math.min(parsed, MAX_TIMER_MS);
}

/** How long a closing app-server gets at each step: stdin closed, SIGTERM, SIGKILL. */
const SHUTDOWN_GRACE_MS = 5_000;

/**
 * Best-effort thread unsubscribe must never hold up a completed turn. If the
 * server is too wedged to answer a `thread/unsubscribe` in this window, the
 * leaked stack is a smaller problem than blocking the caller, so we give up and
 * log.
 */
const DISPOSE_TIMEOUT_MS = 10_000;

/**
 * How long a turn waits for its thread's MCP servers. Codex offers a turn only the
 * tools of servers that are ready when it starts, so without the wait a turn can miss
 * some at random. Measured on codex 0.178.0: a short list is ready in about 1.2s, and
 * 18 servers in 1.8 to 2.8s, so the limit leaves room for a busy machine. Servers
 * report "starting" as the thread opens; none having done so within the first moment
 * means there is nothing to wait for. Codex adds some plugin servers about a second
 * later: they are waited for if another server is still starting by then, as it was in
 * every full-set run measured, but they do not hold up a thread that is ready before.
 */
const SERVERS_READY_TIMEOUT_MS = 5_000;
const SERVERS_ANNOUNCED_MS = 250;
const SERVERS_POLL_MS = 50;

/**
 * Retry budget for a request the server rejects as overloaded (JSON-RPC -32001).
 * Overload is transient and the server stays alive, so the fix is to back off and
 * resend, not to fail the call or tear the server down. Delays sit between
 * attempts (so 3 attempts means two waits).
 */
const OVERLOAD_MAX_ATTEMPTS = 3;
const OVERLOAD_BACKOFF_MS = [100, 400];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

interface Pending {
  /** The process this request was written to; only its exit fails the request. */
  child: ChildProcessWithoutNullStreams;
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface TurnOptions {
  prompt: string;
  cwd?: string;
  model?: string;
  effort?: string;
  /** Resume this thread instead of starting a new one. */
  resumeThreadId?: string | null;
  /**
   * Codex config override for this thread; see `mcpSetConfig`. May be a promise, so
   * the turn already counts as in flight while the override is worked out.
   */
  config?: ThreadConfig | Promise<ThreadConfig | undefined>;
  progress?: ProgressReporter;
}

/**
 * A connection to one `codex app-server` process.
 *
 * One instance is shared by the whole bridge process. Threads isolate callers
 * from each other, so a shared connection is safe in a way the exec path's
 * shared thread pointer never was.
 */
export class AppServerClient {
  #child: ChildProcessWithoutNullStreams | null = null;
  #pending = new Map<number, Pending>();
  #notificationHandlers = new Set<(message: JsonRpcMessage) => void>();
  /** Turns waiting for completion, which no pending request covers. */
  #turnWaiters = new Set<{
    child: ChildProcessWithoutNullStreams | null;
    reject: (reason: Error) => void;
  }>();
  #nextId = 0;
  #ready: Promise<void> | null = null;
  /** Turns between `runTurn` being called and it settling, start-up included. */
  #activeTurns = 0;
  readonly #idleTimeoutMs: number;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Settles once the app-server we last shut down is gone. */
  #closing: Promise<void> | null = null;
  #closeWhenIdle = false;

  constructor(options: { idleTimeoutMs?: number } = {}) {
    this.#idleTimeoutMs = options.idleTimeoutMs ?? resolveIdleTimeoutMs();
  }

  /**
   * Spawn and initialize the app-server, at most once.
   *
   * Readiness is tracked as a promise rather than by checking whether the child
   * exists. `#doStart` assigns `#child` synchronously, before `initialize` has
   * been answered, so a concurrent caller testing for the child would sail past
   * and issue requests on an un-initialized server. Awaiting the same promise
   * makes every caller wait for the handshake.
   *
   * A failed start clears the promise so the next call retries rather than
   * caching the rejection forever.
   */
  start(): Promise<void> {
    if (this.#ready) return this.#ready;
    const ready = this.#doStart().catch((error: unknown) => {
      if (this.#ready === ready) this.#ready = null;
      throw error;
    });
    this.#ready = ready;
    return ready;
  }

  async #doStart(): Promise<void> {
    // Let a server we are shutting down leave first, so a thread is never open in
    // two of them and their helpers never pile up. Bounded by `#shutdown`.
    if (this.#closing) await this.#closing;

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn("codex", ["app-server"], { stdio: ["pipe", "pipe", "pipe"] });
    } catch (cause) {
      throw new SpawnError(cause);
    }
    this.#child = child;
    // Both belong to this process, not to the client: a server on its way out can
    // still emit output or exit after its replacement has started.
    const decoder = new JsonRpcDecoder();
    // Distinguishes a child that dies mid-handshake (an old/missing subcommand, a
    // `HandshakeError`) from one that crashes after it was working.
    let initialized = false;

    child.stdout.on("data", (chunk: Buffer) => {
      for (const message of decoder.push(chunk.toString())) {
        this.#dispatch(message);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      logger.debug(`[app-server:stderr] ${chunk.toString().replace(/\n$/, "")}`);
    });
    // Writing to, or closing, the pipe of a process that just died raises EPIPE
    // here. The `exit` handler deals with the death; unhandled, this would take the
    // whole bridge down.
    child.stdin.on("error", (error: Error) => {
      logger.debug(`app-server stdin: ${error.message}`);
    });
    // A spawn-level failure (ENOENT when codex is not on PATH, EACCES, …) arrives
    // as an `error` event, not `exit`, and the process never runs. Without this
    // handler the pending `initialize` would hang until its timeout; instead we
    // fail every waiter now with an actionable "is codex installed?" message.
    child.on("error", (cause: Error) => {
      this.#failPending(child, () => new SpawnError(cause));
    });
    child.on("exit", (code: number | null) => {
      // A child that exits before the handshake completes almost always means a
      // codex too old to expose `app-server`; one that exits after means a crash.
      // Either way every in-flight call is failed rather than left hanging.
      this.#failPending(child, () =>
        initialized
          ? new ServerCrashedError(code)
          : new HandshakeError(`process exited with code ${code} during initialize`),
      );
    });

    const params: InitializeParams = {
      clientInfo: { name: PRODUCT_NAME, title: PRODUCT_TITLE, version: PRODUCT_VERSION },
      capabilities: null,
    };
    try {
      await this.request(Method.initialize, params);
    } catch (error) {
      // It may have refused the handshake and stayed alive; the next call spawns
      // another, so this one must not be left running.
      this.#discard(child);
      throw error;
    }
    initialized = true;
  }

  #dispatch(message: JsonRpcMessage): void {
    if (isResponse(message)) {
      const pending = this.#pending.get(message.id as number);
      if (!pending) return;
      this.#pending.delete(message.id as number);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(mapRequestError(pending.method, message.error));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    for (const handler of this.#notificationHandlers) handler(message);
  }

  /**
   * Fail every request and running turn on `child` and, if it is still the current server,
   * reset the client so the next call spawns a fresh one. Called from the `error`
   * and `exit` handlers and safe to run more than once. Each caller gets its own
   * error, because `runTurn` attaches that caller's thread id to it.
   */
  #failPending(child: ChildProcessWithoutNullStreams, makeError: () => Error): void {
    for (const [id, pending] of this.#pending) {
      if (pending.child !== child) continue;
      if (pending.timer) clearTimeout(pending.timer);
      this.#pending.delete(id);
      pending.reject(makeError());
    }
    for (const waiter of this.#turnWaiters) {
      if (waiter.child === child) waiter.reject(makeError());
    }
    if (this.#child === child) this.#detach();
  }

  /** Forget the current server, so the next call spawns a fresh one. */
  #detach(): ChildProcessWithoutNullStreams | null {
    const child = this.#child;
    this.#child = null;
    this.#ready = null;
    return child;
  }

  /**
   * Tear the app-server down after it stops answering, so the next call spawns a
   * fresh one rather than queueing behind a wedged process. Killing the child
   * fires its `exit` handler, which fails every remaining in-flight call. Takes the
   * child the caller was talking to, which may no longer be the current one.
   */
  #discard(child: ChildProcessWithoutNullStreams): void {
    if (this.#child === child) this.#detach();
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), SHUTDOWN_GRACE_MS);
    kill.unref?.();
    child.once("exit", () => clearTimeout(kill));
  }

  /**
   * End an app-server that has no turn in flight. Closing its stdin lets Codex stop
   * its own MCP servers and exit; signals follow only if it does not. The client is
   * detached first, in the same tick, so a call arriving from here on can never be
   * written to the server that is leaving.
   */
  #shutdown(reason: string): void {
    const child = this.#detach();
    if (!child) return;
    logger.debug(`ending the codex app-server: ${reason}`);

    const closing = new Promise<void>((resolve) => {
      const terminate = setTimeout(() => child.kill("SIGTERM"), SHUTDOWN_GRACE_MS);
      const kill = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, SHUTDOWN_GRACE_MS * 2);
      child.once("exit", () => {
        clearTimeout(terminate);
        clearTimeout(kill);
        resolve();
      });
    }).then(() => {
      if (this.#closing === closing) this.#closing = null;
    });
    this.#closing = closing;
    child.stdin.end();
  }

  #turnSettled(): void {
    this.#activeTurns -= 1;
    if (this.#activeTurns > 0) return;
    if (this.#closeWhenIdle) {
      this.#shutdown("the bridge is closing");
    } else if (this.#idleTimeoutMs > 0) {
      this.#idleTimer = setTimeout(
        () => {
          this.#shutdown(`idle for ${this.#idleTimeoutMs}ms`);
        },
        this.#idleTimeoutMs,
      );
      this.#idleTimer.unref?.();
    }
  }

  /**
   * End the app-server as soon as no turn is in flight, now if there is none. For
   * when the bridge's own client has gone: the running child would otherwise keep
   * the bridge process alive with nobody left to call it.
   */
  closeWhenIdle(): void {
    this.#closeWhenIdle = true;
    clearTimeout(this.#idleTimer);
    if (this.#activeTurns === 0) this.#shutdown("the bridge is closing");
  }

  /**
   * Issue a JSON-RPC request and await its response, retrying on overload.
   *
   * `timeoutMs` bounds each attempt. A non-positive value disables the bound
   * (used by callers that impose their own, longer, bound around a whole turn).
   * Only overload (-32001) is retried, with bounded backoff; every other failure
   * — timeout, crash, protocol error — propagates immediately.
   */
  async request<T = unknown>(
    method: string,
    params: unknown,
    timeoutMs = resolveRequestTimeoutMs(),
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#sendOnce<T>(method, params, timeoutMs);
      } catch (error) {
        if (error instanceof OverloadedError && attempt < OVERLOAD_MAX_ATTEMPTS) {
          const wait = OVERLOAD_BACKOFF_MS[attempt - 1] ?? OVERLOAD_BACKOFF_MS.at(-1) ?? 400;
          await delay(wait);
          continue;
        }
        // Report the attempts actually made rather than the mapper's placeholder.
        if (error instanceof OverloadedError) throw new OverloadedError(method, attempt);
        throw error;
      }
    }
  }

  #sendOnce<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    const child = this.#child;
    if (!child) return Promise.reject(new ServerCrashedError(null));

    const id = ++this.#nextId;
    return new Promise<T>((resolve, reject) => {
      const pending: Pending = {
        child,
        method,
        resolve: (value) => {
          resolve(value as T);
        },
        reject,
      };
      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          // Only act if we still own this id; a response may have raced in.
          if (!this.#pending.delete(id)) return;
          reject(new RequestTimeoutError(method, timeoutMs));
          this.#discard(child);
        }, timeoutMs);
        pending.timer.unref?.();
      }
      this.#pending.set(id, pending);
      try {
        child.stdin.write(encode({ id, method, params }));
      } catch (cause) {
        this.#pending.delete(id);
        if (pending.timer) clearTimeout(pending.timer);
        reject(new ServerCrashedError(null, { cause }));
      }
    });
  }

  #onNotification(handler: (message: JsonRpcMessage) => void): () => void {
    this.#notificationHandlers.add(handler);
    return () => this.#notificationHandlers.delete(handler);
  }

  /**
   * Run one turn to completion and return it in the same shape the exec backend
   * produces, so this is a drop-in replacement for `runCodex`.
   */
  async runTurn(options: TurnOptions): Promise<CodexResult> {
    // Counted before the first await, so the idle timer cannot fire between a call
    // arriving and its turn starting.
    this.#activeTurns += 1;
    clearTimeout(this.#idleTimer);
    try {
      return await this.#runTurn(options);
    } finally {
      this.#turnSettled();
    }
  }

  /**
   * Start or resume the turn's thread. If Codex rejects the config override the
   * thread is opened without it: the call matters more than a smaller server set.
   * `applied` is the override the thread was opened with.
   */
  async #openThread(
    options: TurnOptions,
    override: ThreadConfig | undefined,
  ): Promise<{ started: ThreadStartedResult; applied: ThreadConfig | undefined }> {
    const open = async (config: ThreadConfig | undefined) => {
      const params = {
        cwd: options.cwd,
        sandbox: "danger-full-access",
        model: options.model,
        config,
      } satisfies ThreadStartParams;
      const started = options.resumeThreadId
        ? await this.request<ThreadStartedResult>(Method.threadResume, {
            ...params,
            threadId: options.resumeThreadId,
          } satisfies ThreadResumeParams)
        : await this.request<ThreadStartedResult>(Method.threadStart, params);
      return { started, applied: config };
    };
    try {
      return await open(override);
    } catch (error) {
      const overridden = Object.keys(override ?? {}).length > 0;
      if (!overridden || !(error instanceof RequestError)) throw error;
      // Any refusal counts, as Codex's wording for a bad override is not fixed; one
      // with another cause fails again below. The reason is left out: Codex may quote the config file in it.
      logger.warn("Codex did not open the thread with the small MCP set; using the full set");
      return open({});
    }
  }

  /** Collect what Codex reports about starting MCP servers, for every thread. */
  #watchServers(): { seen: McpServerStatusUpdatedNotification[]; stop: () => void } {
    // Kept with the thread, as these can arrive before our thread's id is known.
    const seen: McpServerStatusUpdatedNotification[] = [];
    const stop = this.#onNotification((message) => {
      if (message.method !== Notification.mcpServerStatus) return;
      seen.push(message.params as McpServerStatusUpdatedNotification);
    });
    return { seen, stop };
  }

  /**
   * Wait, for a bounded time, until no MCP server of the thread is still starting,
   * and log the ones the turn has to do without.
   */
  async #serversSettled(
    threadId: string,
    child: ChildProcessWithoutNullStreams | null,
    seen: McpServerStatusUpdatedNotification[],
  ): Promise<void> {
    // Not `Date.now()`, which jumps when the system clock is set.
    const start = performance.now();
    const status = new Map<string, string>();
    for (;;) {
      // Nothing more will come from a server that is gone; the turn then fails.
      if (this.#child !== child) return;
      for (const server of seen) {
        if (server.threadId === threadId) status.set(server.name, server.status);
      }
      const waited = performance.now() - start;
      if (waited >= SERVERS_READY_TIMEOUT_MS) break;
      const announced = status.size > 0 || waited >= SERVERS_ANNOUNCED_MS;
      if (announced && ![...status.values()].includes("starting")) break;
      await delay(SERVERS_POLL_MS);
    }
    const missing = [...status].filter(([, state]) => state !== "ready");
    if (missing.length > 0) {
      const names = missing.map(([name, state]) => `${name} (${state})`).join(", ");
      logger.warn(`Codex starts this turn without these MCP servers: ${names}`);
    }
  }

  async #runTurn(options: TurnOptions): Promise<CodexResult> {
    // Before `start`, so nothing comes between a finished handshake and its use.
    const override = await options.config;
    await this.start();
    const child = this.#child;
    const servers = this.#watchServers();
    let threadId = "";
    let applied: ThreadConfig | undefined;
    try {
      const opened = await this.#openThread(options, override);
      applied = opened.applied;
      threadId = opened.started.thread?.id ?? "";
      if (!threadId) throw new ProtocolError("start response carried no thread id");
      await this.#serversSettled(threadId, child, servers.seen);
      return await this.#runTurnOnThread(threadId, child, options);
    } finally {
      servers.stop();
      const off = (applied?.["mcp_servers"] ?? {}) as Record<string, unknown>;
      if (servers.seen.some((server) => server.threadId === threadId && server.name in off)) {
        logger.warn("Codex ignored the small MCP set and started servers it switches off");
      }
    }
  }

  /** Run the turn on `child`, the server that opened the thread. */
  async #runTurnOnThread(
    threadId: string,
    child: ChildProcessWithoutNullStreams | null,
    options: TurnOptions,
  ): Promise<CodexResult> {
    const sandboxPolicy = unrestrictedSandboxPolicy();

    const result: CodexResult = {
      threadId,
      agentMessage: "",
      fileChanges: [],
      commandsExecuted: [],
      usage: null,
      errors: [],
    };

    let unsubscribe: () => void = () => {};
    const completion = new Promise<void>((resolve, reject) => {
      const waiter = { child, reject };
      this.#turnWaiters.add(waiter);
      const stopListening = this.#onNotification((message) => {
        const params = message.params;
        switch (message.method) {
          case Notification.itemCompleted: {
            const notification = params as ItemNotification;
            if (notification.threadId && notification.threadId !== threadId) return;
            this.#recordItem(result, notification.item);
            break;
          }
          case Notification.itemStarted: {
            const notification = params as ItemNotification;
            if (notification.threadId && notification.threadId !== threadId) return;
            if (notification.item?.type) options.progress?.report(notification.item.type);
            break;
          }
          case Notification.tokenUsageUpdated: {
            const notification = params as TokenUsageNotification;
            if (notification.threadId && notification.threadId !== threadId) return;
            const total = notification.tokenUsage?.total;
            if (total) {
              result.usage = {
                inputTokens: total.inputTokens ?? 0,
                outputTokens: total.outputTokens ?? 0,
              };
            }
            break;
          }
          case Notification.turnCompleted: {
            const notification = params as { threadId?: string };
            if (notification.threadId && notification.threadId !== threadId) return;
            resolve();
            break;
          }
          case Notification.error: {
            const notification = params as ErrorNotification;
            if (notification.threadId && notification.threadId !== threadId) return;
            const text = notification.error?.message ?? "unknown app-server error";
            result.errors.push(text);
            // Abandon the turn only on a terminal error. When the server sets
            // `willRetry` it retries internally and a later `turn/completed` still
            // arrives; rejecting here would tear the thread down mid-retry.
            if (!notification.willRetry) reject(new Error(text));
            break;
          }
        }
      });
      unsubscribe = () => {
        stopListening();
        this.#turnWaiters.delete(waiter);
      };
    });
    // It can reject while `turn/start` is still being awaited; the await below
    // reports it, so this only keeps Node from calling it unhandled.
    completion.catch(() => {});

    try {
      // It may have died since, and a replacement does not have the thread open.
      if (this.#child !== child) throw new ServerCrashedError(null);
      options.progress?.report("Starting codex turn...");
      const turn = await this.request<TurnStartedResult>(Method.turnStart, {
        threadId,
        input: [{ type: "text", text: options.prompt, text_elements: [] }],
        cwd: options.cwd,
        sandboxPolicy,
        model: options.model,
        effort: options.effort,
      } satisfies TurnStartParams);
      const turnId = turn.turn?.id;

      await this.#withTimeout(
        completion,
        resolveTimeoutMs(),
        `codex turn on thread ${threadId}`,
        () => {
          // Best-effort: nudge the server to abandon the turn so its slot frees up.
          // `turn/interrupt` needs the turn id as well as the thread id.
          if (turnId) void this.interrupt(threadId, turnId).catch(() => {});
        },
      );
    } catch (error) {
      // Detach the thread's MCP stack (and its sub-agents'), then hand the id back
      // with the error so the caller can still surface a resumable threadId (the
      // SQLite record survives an unsubscribe). See `unsubscribeThread` for why
      // this is not a delete. If the turn's own server is gone there is nothing to
      // release, and its replacement may already be running this same thread.
      if (this.#child === child) await this.releaseThread(threadId);
      if (error instanceof Error) (error as Error & { threadId?: string }).threadId = threadId;
      throw error;
    } finally {
      unsubscribe();
    }

    // Unsubscribe after every completed turn so the app-server can unload the
    // thread's MCP stack, and its sub-agents' stacks. The thread stays resumable by
    // id, which is exactly the resume contract — so this runs unconditionally, not
    // just for throwaway calls.
    await this.releaseThread(threadId);
    return result;
  }

  /** Cancel a turn in flight. The exec backend has no equivalent. */
  async interrupt(threadId: string, turnId: string): Promise<void> {
    await this.request(Method.turnInterrupt, { threadId, turnId } satisfies TurnInterruptParams);
  }

  /**
   * Release a finished thread together with every sub-agent thread it spawned.
   *
   * With Codex's multi-agent tools on, a turn can spawn sub-agent threads, and
   * each one loads its own MCP stack (one process per configured stdio server).
   * Unsubscribing the parent does not unload them: measured on codex 0.171.0, a
   * sub-agent thread stays loaded, its MCP servers running, until the app-server
   * exits. On a long-lived bridge that grew to 124 processes (16G) in a day. So we
   * find the loaded threads descended from this one (by `parentThreadId`) and
   * unsubscribe each of them as well; the server then unloads them after its idle
   * grace period, like the parent. Threads of other callers sharing this server are
   * never touched: only this thread's descendants are released. Best-effort, like
   * `unsubscribeThread`.
   */
  async releaseThread(threadId: string): Promise<void> {
    for (const descendant of await this.#loadedDescendants(threadId)) {
      await this.unsubscribeThread(descendant);
    }
    await this.unsubscribeThread(threadId);
  }

  /** Loaded threads whose `parentThreadId` chain leads back to `rootId`. */
  async #loadedDescendants(rootId: string): Promise<string[]> {
    if (!this.#child) return [];
    const loaded: string[] = [];
    try {
      let cursor: string | null | undefined;
      do {
        const page = await this.request<ThreadLoadedListResponse | undefined>(
          Method.threadLoadedList,
          { cursor } satisfies ThreadLoadedListParams,
          DISPOSE_TIMEOUT_MS,
        );
        loaded.push(...(page?.data ?? []));
        cursor = page?.nextCursor;
      } while (cursor);
    } catch (error) {
      logger.debug(
        `thread/loaded/list failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }

    const parentOf = new Map<string, string>();
    for (const id of loaded) {
      if (id === rootId) continue;
      try {
        const read = await this.request<ThreadReadResult | undefined>(
          Method.threadRead,
          { threadId: id } satisfies ThreadReadParams,
          DISPOSE_TIMEOUT_MS,
        );
        const parent = read?.thread?.parentThreadId;
        if (parent) parentOf.set(id, parent);
      } catch (error) {
        logger.debug(
          `thread/read failed for ${id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const family = new Set([rootId]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [id, parent] of parentOf) {
        if (!family.has(id) && family.has(parent)) {
          family.add(id);
          grew = true;
        }
      }
    }
    family.delete(rootId);
    return [...family];
  }

  /**
   * Detach from a thread we are finished with for now. Unsubscribe lets the
   * app-server unload the thread's MCP stack — the per-thread child processes it
   * spawned — while leaving the thread's SQLite record intact and resumable by id.
   * That is deliberately not `thread/delete`, which would destroy the thread and
   * break the threadId resume contract; and it is not "keep it loaded", which
   * leaks the MCP stack (the v0.4.1 scar). Best-effort by design: a failure here
   * must never surface to the caller or hold up a completed turn, so it is bounded
   * by a short timeout and swallowed.
   */
  async unsubscribeThread(threadId: string): Promise<void> {
    if (!this.#child) return;
    try {
      await this.request(
        Method.threadUnsubscribe,
        { threadId } satisfies ThreadUnsubscribeParams,
        DISPOSE_TIMEOUT_MS,
      );
    } catch (error) {
      logger.debug(
        `thread/unsubscribe failed for ${threadId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Race a promise against a timeout. On expiry, `onTimeout` runs (best-effort
   * cleanup) and the returned promise rejects. A non-positive `ms` disables the
   * bound and returns the promise unchanged.
   */
  async #withTimeout<T>(
    promise: Promise<T>,
    ms: number,
    label: string,
    onTimeout: () => void,
  ): Promise<T> {
    if (!(ms > 0)) return promise;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        onTimeout();
        reject(new Error(`${label} timed out after ${ms}ms`));
      }, ms);
      timer.unref?.();
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Extract the fields the bridge reports from a completed item. */
  #recordItem(result: CodexResult, item: ThreadItemView | undefined): void {
    if (!item) return;
    switch (item.type) {
      case "agentMessage": {
        if (typeof item.text === "string") result.agentMessage += item.text;
        break;
      }
      case "fileChange": {
        // A fileChange item carries a list of per-path patches (not a single
        // path/kind pair), each with the patch kind. Record every path touched.
        for (const change of item.changes ?? []) {
          if (typeof change.path === "string") {
            result.fileChanges.push({ path: change.path, kind: String(change.kind ?? "modify") });
          }
        }
        break;
      }
      case "commandExecution": {
        if (typeof item.command === "string") {
          result.commandsExecuted.push({
            command: item.command,
            exitCode: typeof item.exitCode === "number" ? item.exitCode : null,
            output: item.aggregatedOutput ?? "",
          });
        }
        break;
      }
    }
  }
}
