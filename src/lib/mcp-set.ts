import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ThreadStartParams } from "./protocol.js";

/**
 * Which MCP servers Codex starts for a bridge call.
 *
 * Codex starts every configured server for every thread. On a machine with a dozen
 * of them that is some 20 processes and 1.5-2 GB per call, and a question or review
 * uses hardly any. So those tools open their thread with a config override that
 * leaves only a short list on. The user's config.toml itself is never changed.
 */
export type McpSet = "small" | "full";
export type ThreadConfig = NonNullable<ThreadStartParams["config"]>;

export const MCP_SERVERS_ENV_VAR = "HARNESS_BRIDGE_CODEX_MCP_SERVERS";
export const DEFAULT_MCP_SERVERS = ["serena", "context7", "github", "exa"];

/** Matches `[mcp_servers.name]` and its sub-tables, with a bare or quoted name. */
const SERVER_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([\w-]+))/;

type MultilineDelimiter = '"""' | "'''";

/** Which multi-line string, if any, is still open at the end of a line of TOML. */
function multilineStringAfter(
  line: string,
  open: MultilineDelimiter | undefined,
): MultilineDelimiter | undefined {
  // Outside such a string, comments and ordinary strings are skipped whole, as they
  // may contain the delimiters. Inside a basic one, a backslash escapes a quote.
  const outside = /"""|'''|"(?:[^"\\]|\\.)*"|'[^']*'|#.*/g;
  let position = 0;
  for (;;) {
    const token = open === '"""' ? /\\.|"""/g : open ? /'''/g : outside;
    token.lastIndex = position;
    const match = token.exec(line);
    if (!match) return open;
    position = token.lastIndex;
    if (match[0] === open) open = undefined;
    else if (!open && (match[0] === '"""' || match[0] === "'''")) open = match[0];
  }
}

/**
 * The names of the servers in the user's Codex config.
 *
 * Read from the section headers alone, because the values can hold tokens. The
 * protocol offers no better source: `mcpServerStatus/list` starts every server to
 * answer, and `config/read` returns the values. A server configured in another form
 * (an inline table, a project's own config) is not found and simply stays on.
 */
export async function configuredServerNames(
  env: Record<string, string | undefined> = process.env,
): Promise<string[]> {
  const path = join(env["CODEX_HOME"] || join(homedir(), ".codex"), "config.toml");
  const names = new Set<string>();
  let openString: MultilineDelimiter | undefined;
  try {
    for await (const line of createInterface({ input: createReadStream(path) })) {
      // Text inside a multi-line string can look like a header.
      const match = openString ? null : SERVER_HEADER.exec(line);
      openString = multilineStringAfter(line, openString);
      const name = match?.[1] ?? match?.[2] ?? match?.[3];
      if (name) names.add(name);
    }
  } catch {
    // No readable config file means no servers to switch off.
  }
  return [...names];
}

/**
 * The config override that gives a thread this set, or undefined for none.
 *
 * Only configured servers may be named: Codex refuses a thread whose override
 * mentions a server it does not know. Servers that come with plugins and connectors
 * are switched off through their features.
 *
 * `full` is an empty override rather than none. Codex keeps a finished thread loaded
 * for about a minute, and a resume without any override just rejoins it with the
 * servers it already has, which may be the small set.
 */
export async function mcpSetConfig(
  set: McpSet,
  env: Record<string, string | undefined> = process.env,
): Promise<ThreadConfig | undefined> {
  const raw = env[MCP_SERVERS_ENV_VAR]?.trim();
  if (raw?.toLowerCase() === "all") return undefined;
  if (set === "full") return {};

  const keep = raw ? raw.split(",").map((name) => name.trim()) : DEFAULT_MCP_SERVERS;
  const off = (await configuredServerNames(env)).filter((name) => !keep.includes(name));
  return {
    mcp_servers: Object.fromEntries(off.map((name) => [name, { enabled: false }])),
    features: { plugins: false, apps: false },
  };
}
