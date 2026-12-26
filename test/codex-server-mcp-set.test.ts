import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

/** A `codex` that records the config each thread was opened with. */
const FAKE_CODEX = `#!/usr/bin/env node
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "thread/start" || method === "thread/resume")
    require("node:fs").appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify([method, params.config ?? null]) + "\\n");
  send({ id, result: { thread: { id: "T1" } } });
  if (method === "turn/start") send({ method: "turn/completed", params: { threadId: "T1" } });
}).on("close", () => process.exit(0));
`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hb-set-"));
  writeFileSync(join(dir, "codex"), FAKE_CODEX);
  chmodSync(join(dir, "codex"), 0o755);
  writeFileSync(join(dir, "config.toml"), "[mcp_servers.serena]\n[mcp_servers.mobile]\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Run tool calls through the real server; returns `[method, config]` per opened thread. */
async function openedThreads(calls: Array<[string, object]>, servers?: string) {
  const log = join(dir, "log");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${dir}${delimiter}${process.env["PATH"]}`,
    CODEX_HOME: dir,
    FAKE_CODEX_LOG: log,
    HARNESS_BRIDGE_CODEX_BACKEND: "app-server",
  };
  delete env["HARNESS_BRIDGE_CODEX_MCP_SERVERS"];
  if (servers) env["HARNESS_BRIDGE_CODEX_MCP_SERVERS"] = servers;
  const bridge = spawn(process.execPath, ["--import", "tsx", resolve("src/codex-server.ts")], {
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const waiting = new Map<number, () => void>();
  let buffer = "";
  bridge.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) waiting.get((JSON.parse(line) as { id: number }).id)?.();
  });
  const write = (message: object) =>
    bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  let nextId = 0;
  const request = (method: string, params: object) =>
    new Promise<void>((done) => {
      waiting.set(++nextId, done);
      write({ id: nextId, method, params });
    });
  const exited = new Promise((done) => bridge.on("exit", done));
  try {
    await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    write({ method: "notifications/initialized" });
    for (const [name, args] of calls) await request("tools/call", { name, arguments: args });
  } finally {
    bridge.stdin.end();
    await exited;
  }
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as [string, unknown]);
}

const small = {
  mcp_servers: { mobile: { enabled: false } },
  features: { plugins: false, apps: false },
};
const LIGHT_CALLS: Array<[string, object]> = [
  ["codex_query", { prompt: "x" }],
  ["codex_review_code", { target: "x" }],
  ["codex_review_plan", { plan: "x" }],
  ["codex_explain_code", { target: "x" }],
  ["codex_plan_perf", { target: "x" }],
];
const with_ = (calls: typeof LIGHT_CALLS, extra: object) =>
  calls.map(([name, args]): [string, object] => [name, { ...args, ...extra }]);

it("gives question and review tools the small set, and implement the full one", async () => {
  const opened = await openedThreads([...LIGHT_CALLS, ["codex_implement", { task: "x" }]]);
  expect(opened).toEqual([...LIGHT_CALLS.map(() => ["thread/start", small]), ["thread/start", {}]]);
}, 15_000);

it("lets the caller choose on every tool", async () => {
  const opened = await openedThreads([
    ...with_(LIGHT_CALLS, { allMcpServers: true }),
    ["codex_implement", { task: "x", allMcpServers: false }],
  ]);
  expect(opened).toEqual([...LIGHT_CALLS.map(() => ["thread/start", {}]), ["thread/start", small]]);
}, 15_000);

it("gives a resumed thread the set of the tool that resumes it", async () => {
  const opened = await openedThreads([
    ["codex_implement", { task: "x", threadId: "T1" }],
    ["codex_review_code", { target: "x", threadId: "T1" }],
  ]);
  expect(opened).toEqual([
    ["thread/resume", {}],
    ["thread/resume", small],
  ]);
}, 15_000);

it("sends no override at all when the list is `all`", async () => {
  const opened = await openedThreads(
    [LIGHT_CALLS[0]!, ["codex_implement", { task: "x", threadId: "T1" }]],
    "all",
  );
  expect(opened).toEqual([
    ["thread/start", null],
    ["thread/resume", null],
  ]);
}, 15_000);
