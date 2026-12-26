import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MCP_SERVERS,
  MCP_SERVERS_ENV_VAR,
  configuredServerNames,
  mcpSetConfig,
} from "../src/lib/mcp-set.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "hb-mcp-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const writeConfig = (text: string) => writeFileSync(join(home, "config.toml"), text);
const env = (servers?: string) => ({ CODEX_HOME: home, [MCP_SERVERS_ENV_VAR]: servers });
const off = { enabled: false };
const pluginsOff = { plugins: false, apps: false };

describe("configuredServerNames", () => {
  it("takes the names from the section headers and nothing else", async () => {
    writeConfig(`
model = "x"
[mcp_servers.serena]
command = "[mcp_servers.not_a_header]"
[mcp_servers.serena.env]
TOKEN = "secret"
  [ mcp_servers . "dotted.name" ]
[mcp_servers.'single']
[mcp_servers.cua-driver] # comment
[profiles.p.mcp_servers.nested]
# [mcp_servers.commented]
basic = """
[mcp_servers.in_basic_string]
"""
literal = '''one line'''
other = '''
""" [not a delimiter here]
[mcp_servers.in_literal_string]
'''
# a comment with """ in it
quoted = "''' # not a comment" # but this is: """
escaped = """ \\""" [still inside]
[mcp_servers.after_escaped_quotes]
""" # closed
[mcp_servers.last]
[plugins."a@b"]
`);
    expect(await configuredServerNames({ CODEX_HOME: home })).toEqual([
      "serena",
      "dotted.name",
      "single",
      "cua-driver",
      "last",
    ]);
  });

  it("finds none when there is no config file", async () => {
    expect(await configuredServerNames({ CODEX_HOME: join(home, "missing") })).toEqual([]);
  });
});

describe("mcpSetConfig", () => {
  beforeEach(() => writeConfig("[mcp_servers.serena]\n[mcp_servers.mobile]\n[mcp_servers.exa]\n"));

  it("switches off every configured server that is not on the default list", async () => {
    expect(DEFAULT_MCP_SERVERS).toEqual(["serena", "context7", "github", "exa"]);
    // context7 and github are not configured, so they must not be named: Codex
    // rejects an override for a server it does not know.
    expect(await mcpSetConfig("small", env())).toEqual({
      mcp_servers: { mobile: off },
      features: pluginsOff,
    });
  });

  it("uses the list from the environment", async () => {
    expect(await mcpSetConfig("small", env(" mobile , unknown,"))).toEqual({
      mcp_servers: { serena: off, exa: off },
      features: pluginsOff,
    });
    expect(await mcpSetConfig("small", env("  "))).toEqual(await mcpSetConfig("small", env()));
  });

  it("asks explicitly for the full set, so a resumed thread drops a smaller one", async () => {
    expect(await mcpSetConfig("full", env())).toEqual({});
  });

  it.each(["all", " ALL "])("overrides nothing when the list is %j", async (value) => {
    expect(await mcpSetConfig("small", env(value))).toBeUndefined();
    expect(await mcpSetConfig("full", env(value))).toBeUndefined();
  });
});
