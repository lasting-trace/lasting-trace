import { describe, expect, it } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildDeterministicZip,
  packagePluginBundle,
  parseYamlFrontmatter,
  readZipEntries,
  validatePluginBundle,
} from "./plugin-bundle.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const PLUGIN_DIR = path.join(REPO_ROOT, "plugin");
const KNOWN_TOOL_NAMES = new Set([
  "boot",
  "read",
  "commit",
  "search",
  "list",
  "doctor",
  "init",
  "tag_backup",
]);
const EXPECTED_MCP_ENDPOINT = "https://mcp.lastingtrace.dev/mcp";

function readJson<T>(absPath: string): T {
  return JSON.parse(readFileSync(absPath, "utf8")) as T;
}

function withTempCopy(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "lasting-trace-plugin-test-"));
  try {
    cpSync(PLUGIN_DIR, dir, { recursive: true });
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Lasting Trace Antigravity plugin bundle", () => {
  it("passes strict Antigravity Marketplace validation with zero errors and zero warnings", () => {
    const rootPkg = readJson<{ version: string }>(
      path.join(REPO_ROOT, "package.json"),
    );

    const result = validatePluginBundle(PLUGIN_DIR, {
      expectedMcpEndpoint: EXPECTED_MCP_ENDPOINT,
      knownToolNames: KNOWN_TOOL_NAMES,
      expectedVersion: rootPkg.version,
      forbidHooks: true,
      forbidMcpVariables: true,
      requireMarketplaceFields: true,
    });

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.manifest).toEqual({
      name: "lasting-trace",
      displayName: "Lasting Trace",
      version: rootPkg.version,
      logo: "assets/logo.svg",
    });

    expect(result.files).toEqual([
      "README.md",
      "agents/lasting-trace-defrag.md",
      "agents/lasting-trace-reflector.md",
      "assets/logo.svg",
      "mcp_config.json",
      "plugin.json",
      "rules/AGENTS.md",
      "skills/lasting-trace/SKILL.md",
    ]);
  });

  it("matches Worker MCP endpoint, eager tool subset, and release-please config", () => {
    const mcpConfig = readJson<{
      mcpServers: {
        memory: {
          serverUrl: string;
          tools: Record<string, { eager?: boolean }>;
        };
      };
    }>(path.join(PLUGIN_DIR, "mcp_config.json"));

    expect(Object.keys(mcpConfig.mcpServers)).toEqual(["memory"]);
    expect(mcpConfig.mcpServers.memory.serverUrl).toBe(EXPECTED_MCP_ENDPOINT);

    const eagerTools = Object.entries(mcpConfig.mcpServers.memory.tools)
      .filter(([, cfg]) => cfg.eager === true)
      .map(([name]) => name)
      .sort();
    expect(eagerTools).toEqual(["boot", "commit", "read"]);
    for (const toolName of eagerTools) {
      expect(KNOWN_TOOL_NAMES.has(toolName)).toBe(true);
    }

    // Ensure release-please tracks plugin/plugin.json $.version
    const rpConfig = readJson<{
      packages: {
        ".": {
          "extra-files": Array<{
            type: string;
            path: string;
            jsonpath: string;
          }>;
        };
      };
    }>(path.join(REPO_ROOT, "release-please-config.json"));

    expect(rpConfig.packages["."]["extra-files"]).toContainEqual({
      type: "json",
      path: "plugin/plugin.json",
      jsonpath: "$.version",
    });
  });

  it("keeps release-please managed JSON manifests byte-compatible with JSON.stringify", () => {
    for (const relPath of [
      "plugin/plugin.json",
      ".release-please-manifest.json",
    ]) {
      const raw = readFileSync(path.join(REPO_ROOT, relPath), "utf8");
      const reserialized = `${JSON.stringify(JSON.parse(raw), null, 2)}\n`;
      expect(raw).toBe(reserialized);
    }
  });

  it("ships read-only specialist subagents with shell execution disabled", () => {
    for (const agentFile of [
      "agents/lasting-trace-reflector.md",
      "agents/lasting-trace-defrag.md",
    ]) {
      const content = readFileSync(path.join(PLUGIN_DIR, agentFile), "utf8");
      const parsed = parseYamlFrontmatter(content);
      expect(parsed.error).toBeNull();
      expect(parsed.data.mainAgent).toBe(false);
      expect(parsed.data.subagent).toBe(true);
      expect(parsed.data.model).toBe("inherit");
      expect(parsed.data.commandExecutionPolicy).toBe("off");
      expect(parsed.data.inheritMcp).toBe(true);
      expect(parsed.data.tools).toEqual(["read_file", "send_message"]);
    }
  });

  it("packages a byte-for-byte deterministic ZIP that round-trips cleanly", () => {
    const outDir = mkdtempSync(path.join(tmpdir(), "lasting-trace-zip-test-"));
    try {
      const zipA = path.join(outDir, "a.zip");
      const zipB = path.join(outDir, "b.zip");

      const first = packagePluginBundle({
        pluginDir: PLUGIN_DIR,
        outputZipPath: zipA,
        writeSha256: true,
        expectedMcpEndpoint: EXPECTED_MCP_ENDPOINT,
        knownToolNames: KNOWN_TOOL_NAMES,
        forbidHooks: true,
        forbidMcpVariables: true,
      });

      const second = packagePluginBundle({
        pluginDir: PLUGIN_DIR,
        outputZipPath: zipB,
        writeSha256: false,
        expectedMcpEndpoint: EXPECTED_MCP_ENDPOINT,
        knownToolNames: KNOWN_TOOL_NAMES,
        forbidHooks: true,
        forbidMcpVariables: true,
      });

      const bytesA = new Uint8Array(readFileSync(zipA));
      const bytesB = new Uint8Array(readFileSync(zipB));

      expect(first.sha256).toBe(second.sha256);
      expect(bytesA).toEqual(bytesB);

      expect(first.sha256Path).toBe(`${zipA}.sha256`);
      const checksumFile = readFileSync(`${zipA}.sha256`, "utf8");
      expect(checksumFile).toBe(`${first.sha256}  a.zip\n`);

      const entries = readZipEntries(bytesA);
      expect(entries.map((entry) => entry.path)).toEqual([
        "lasting-trace/README.md",
        "lasting-trace/agents/lasting-trace-defrag.md",
        "lasting-trace/agents/lasting-trace-reflector.md",
        "lasting-trace/assets/logo.svg",
        "lasting-trace/mcp_config.json",
        "lasting-trace/plugin.json",
        "lasting-trace/rules/AGENTS.md",
        "lasting-trace/skills/lasting-trace/SKILL.md",
      ]);

      // Verify unpacked bytes exactly match source files on disk
      for (const entry of entries) {
        const rel = entry.path.replace(/^lasting-trace\//, "");
        const expectedBytes = new Uint8Array(
          readFileSync(path.join(PLUGIN_DIR, ...rel.split("/"))),
        );
        expect(entry.data).toEqual(expectedBytes);
        expect(entry.unixMode).toBe(0o100644);
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

describe("Plugin validator negative / regression checks", () => {
  it("rejects unknown fields in plugin.json (additionalProperties: false)", () => {
    withTempCopy((dir) => {
      const manifest = readJson<Record<string, unknown>>(
        path.join(dir, "plugin.json"),
      );
      manifest.unsupportedExtra = true;
      writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(manifest));

      const res = validatePluginBundle(dir);
      expect(res.ok).toBe(false);
      expect(
        res.errors.some((f) => f.message.includes("unsupportedExtra")),
      ).toBe(true);
    });
  });

  it("rejects mismatched skill folder name vs SKILL.md frontmatter name", () => {
    withTempCopy((dir) => {
      const skillPath = path.join(dir, "skills", "lasting-trace", "SKILL.md");
      const content = readFileSync(skillPath, "utf8").replace(
        "name: lasting-trace",
        "name: wrong-name",
      );
      writeFileSync(skillPath, content);

      const res = validatePluginBundle(dir);
      expect(res.ok).toBe(false);
      expect(
        res.errors.some((f) =>
          f.message.includes("must match parent directory"),
        ),
      ).toBe(true);
    });
  });

  it("rejects root AGENTS.md, .mcp.json, backend files, and hooks.json", () => {
    withTempCopy((dir) => {
      writeFileSync(path.join(dir, "AGENTS.md"), "# misplaced\n");
      writeFileSync(path.join(dir, ".mcp.json"), "{}\n");
      writeFileSync(path.join(dir, "package.json"), "{}\n");
      writeFileSync(path.join(dir, "hooks.json"), "{}\n");

      const res = validatePluginBundle(dir, { forbidHooks: true });
      expect(res.ok).toBe(false);
      expect(res.findings.some((f) => f.file === "AGENTS.md")).toBe(true);
      expect(res.findings.some((f) => f.file === ".mcp.json")).toBe(true);
      expect(res.findings.some((f) => f.file === "package.json")).toBe(true);
      expect(res.errors.some((f) => f.file === "hooks.json")).toBe(true);
    });
  });

  it("rejects unknown eager tool names, plaintext clientSecret, and symlinks", () => {
    withTempCopy((dir) => {
      const mcp = readJson<{
        mcpServers: {
          memory: Record<string, unknown>;
        };
      }>(path.join(dir, "mcp_config.json"));
      mcp.mcpServers.memory.tools = {
        boot: { eager: true },
        nonexistent_tool: { eager: true },
      };
      mcp.mcpServers.memory.oauth = {
        clientId: "x",
        clientSecret: "should-never-commit",
      };
      writeFileSync(path.join(dir, "mcp_config.json"), JSON.stringify(mcp));
      symlinkSync(
        path.join(dir, "README.md"),
        path.join(dir, "assets", "linked.md"),
      );

      const res = validatePluginBundle(dir, {
        knownToolNames: KNOWN_TOOL_NAMES,
      });
      expect(res.ok).toBe(false);
      expect(
        res.errors.some((f) => f.message.includes("nonexistent_tool")),
      ).toBe(true);
      expect(res.errors.some((f) => f.message.includes("clientSecret"))).toBe(
        true,
      );
      expect(res.errors.some((f) => f.message.includes("Symlinks"))).toBe(true);
    });
  });

  it("rejects glob rules that specify globs as a YAML array instead of comma-separated string", () => {
    withTempCopy((dir) => {
      writeFileSync(
        path.join(dir, "rules", "custom.md"),
        [
          "---",
          "trigger: glob",
          "globs:",
          '  - "**/*.ts"',
          "---",
          "",
          "Rule body.",
        ].join("\n"),
      );

      const res = validatePluginBundle(dir);
      expect(res.ok).toBe(false);
      expect(
        res.errors.some((f) => f.message.includes("comma-separated string")),
      ).toBe(true);
    });
  });

  it("rejects path traversal and duplicate entries in buildDeterministicZip", () => {
    expect(() =>
      buildDeterministicZip([
        { archivePath: "../escape.txt", data: new Uint8Array([1]) },
      ]),
    ).toThrow(/Invalid ZIP archive path/);

    expect(() =>
      buildDeterministicZip([
        { archivePath: "a/file.txt", data: new Uint8Array([1]) },
        { archivePath: "a/file.txt", data: new Uint8Array([2]) },
      ]),
    ).toThrow(/Duplicate ZIP archive path/);
  });
});
