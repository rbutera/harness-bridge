import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** A `codex` that answers one turn and, like the real one, exits when stdin closes. */
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(process.env.FAKE_CODEX_PID_FILE, String(process.pid));
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  send({ id, result: { thread: { id: "T1" } } });
  if (method !== "turn/start") return;
  setTimeout(() => {
    send({ method: "item/completed", params: { threadId: "T1", item: { type: "agentMessage", text: "pong" } } });
    send({ method: "turn/completed", params: { threadId: "T1" } });
    fs.writeFileSync(process.env.FAKE_CODEX_PID_FILE + ".done", "");
  }, 300);
}).on("close", () => process.exit(0));
setInterval(() => {}, 1000);
`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hb-exit-"));
  writeFileSync(join(dir, "codex"), FAKE_CODEX);
  chmodSync(join(dir, "codex"), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

it.each(["after the answer", "during a turn", "during a turn, both pipes gone"])(
  "ends itself and the app-server when its parent goes away %s",
  async (when) => {
    const pidFile = join(dir, "codex.pid");
    const bridge = spawn(process.execPath, ["--import", "tsx", resolve("src/codex-server.ts")], {
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env["PATH"]}`,
        FAKE_CODEX_PID_FILE: pidFile,
        HARNESS_BRIDGE_CODEX_BACKEND: "app-server",
        HARNESS_BRIDGE_CODEX_IDLE_TIMEOUT_MS: "0",
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    try {
      const exited = new Promise<number | null>((done) => bridge.on("exit", done));
      let output = "";
      const answered = new Promise<void>((done) => {
        bridge.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes("pong")) done();
        });
      });
      const send = (message: object) =>
        bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
      const clientInfo = { name: "test", version: "1" };
      send({
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
      });
      send({ method: "notifications/initialized" });
      send({
        id: 2,
        method: "tools/call",
        params: {
          name: "codex_query",
          arguments: { prompt: "ping" },
          _meta: { progressToken: "p" },
        },
      });

      if (when === "after the answer") await answered;
      const bothPipes = when.endsWith("both pipes gone");
      if (bothPipes) {
        // Let the turn start, so its later output meets a closed pipe.
        await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), 5_000);
        bridge.stdout.destroy();
      }
      bridge.stdin.end();

      expect(await exited).toBe(0);
      // A turn that was already asked for still finishes.
      expect(existsSync(`${pidFile}.done`)).toBe(true);
      if (!bothPipes) expect(output).toContain("pong");
      expect(existsSync(pidFile)).toBe(true);
      expect(isAlive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
    } finally {
      bridge.kill("SIGKILL");
    }
  },
  15_000,
);
