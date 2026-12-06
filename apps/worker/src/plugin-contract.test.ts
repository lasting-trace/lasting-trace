import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_MCP_ORIGIN } from "./env.ts";
import { MCP_TOOL_DEFINITIONS } from "./mcp.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const PLUGIN_DIR = path.join(REPO_ROOT, "plugin");

function readJson<T>(absPath: string): T {
  return JSON.parse(readFileSync(absPath, "utf8")) as T;
}

describe("Worker <-> Antigravity plugin contract parity", () => {
  it("keeps plugin/mcp_config.json serverUrl and eager tools aligned with Worker exports", () => {
    const mcpConfig = readJson<{
      mcpServers: Record<
        string,
        {
          serverUrl?: string;
          tools?: Record<string, { eager?: boolean }>;
        }
      >;
    }>(path.join(PLUGIN_DIR, "mcp_config.json"));

    expect(Object.keys(mcpConfig.mcpServers)).toEqual(["memory"]);
    const memoryServer = mcpConfig.mcpServers.memory;
    expect(memoryServer).toBeDefined();
    expect(memoryServer?.serverUrl).toBe(`${DEFAULT_MCP_ORIGIN}/mcp`);

    const workerToolNames = new Set(
      MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
    );
    const configuredTools = memoryServer?.tools ?? {};
    expect(Object.keys(configuredTools).sort()).toEqual([
      "boot",
      "commit",
      "read",
    ]);

    for (const [toolName, toolCfg] of Object.entries(configuredTools)) {
      expect(workerToolNames.has(toolName)).toBe(true);
      expect(toolCfg.eager).toBe(true);
    }
  });

  it("keeps plugin/plugin.json version aligned with @lasting-trace/worker package.json", () => {
    const pluginManifest = readJson<{ name: string; version: string }>(
      path.join(PLUGIN_DIR, "plugin.json"),
    );
    const workerPkg = readJson<{ version: string }>(
      path.join(REPO_ROOT, "apps", "worker", "package.json"),
    );

    expect(pluginManifest.name).toBe("lasting-trace");
    expect(pluginManifest.version).toBe(workerPkg.version);
  });
});
