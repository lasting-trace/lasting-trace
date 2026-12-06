import { describe, expect, it } from "bun:test";
import {
  compileGlob,
  effectiveFileCharLimit,
  isForbiddenWritePath,
  isIgnoredMemoryPath,
  isMemoryFilePath,
  isReadOnlyPath,
  isSkillPath,
  isValidRelPath,
  LETTA_DEFAULT_MAX_CORE_CHARS,
  LETTA_DEFAULT_MAX_DEPTH,
  LETTA_DEFAULT_MAX_FILE_CHARS,
  loadConfig,
  MEMFS_LAYOUT_VERSION,
  MEMFS_SCHEMA_VERSION,
  matchGlob,
  normalizeRelPath,
  pathDepth,
  validateConfigSchema,
} from "./index.ts";

describe("paths", () => {
  it("normalizes valid POSIX paths and rejects traversal, absolute, backslash, or control paths", () => {
    expect(normalizeRelPath("MEMORY.md")).toBe("MEMORY.md");
    expect(normalizeRelPath("projects/lasting-trace/notes.md")).toBe(
      "projects/lasting-trace/notes.md",
    );
    expect(normalizeRelPath("skills/git/SKILL.md")).toBe("skills/git/SKILL.md");

    for (const bad of [
      "",
      "/etc/passwd",
      "projects/",
      "projects//notes.md",
      "../secret.md",
      "projects/../secret.md",
      "./human.md",
      "projects\\notes.md",
      "human\u0000.md",
      "human\n.md",
    ]) {
      expect(normalizeRelPath(bad)).toBeNull();
      expect(isValidRelPath(bad)).toBe(false);
    }
  });

  it("classifies depths, skills exemption, and forbidden write paths accurately", () => {
    expect(pathDepth("persona.md")).toBe(0);
    expect(pathDepth("projects/MEMORY.md")).toBe(1);
    expect(pathDepth("projects/acme/notes.md")).toBe(2);

    expect(isSkillPath("skills/memfs/SKILL.md")).toBe(true);
    expect(isSkillPath("skills/memfs/references/guide.md")).toBe(true);
    expect(isSkillPath("projects/skills.md")).toBe(false);

    expect(isIgnoredMemoryPath("skills/memfs/SKILL.md")).toBe(true);
    expect(isIgnoredMemoryPath(".github/workflows/ci.yml")).toBe(true);
    expect(isMemoryFilePath("skills/memfs/SKILL.md")).toBe(false);
    expect(isMemoryFilePath("projects/lasting-trace.md")).toBe(true);
    expect(isMemoryFilePath("README.markdown")).toBe(false);

    expect(isForbiddenWritePath(".git/config")).toBe(true);
    expect(isForbiddenWritePath(".github/workflows/ci.yml")).toBe(true);
    expect(isForbiddenWritePath("skills/memfs/SKILL.md")).toBe(false);
    expect(isForbiddenWritePath(".memfs.config.json")).toBe(false);
  });
});

describe("Letta MemFS v2 glob matching", () => {
  it("enforces single-segment * and ? and multi-segment **/ semantics", () => {
    expect(matchGlob("persona.md", "*.md")).toBe(true);
    expect(matchGlob("projects/acme.md", "*.md")).toBe(false);
    expect(matchGlob("a.md", "?.md")).toBe(true);
    expect(matchGlob("ab.md", "?.md")).toBe(false);
    expect(matchGlob("a/b", "?")).toBe(false);

    // **/ matches zero or more directories
    expect(matchGlob("MEMORY.md", "**/MEMORY.md")).toBe(true);
    expect(matchGlob("projects/MEMORY.md", "**/MEMORY.md")).toBe(true);
    expect(matchGlob("projects/acme/MEMORY.md", "**/MEMORY.md")).toBe(true);
    expect(matchGlob("projects/acme/notes.md", "**/MEMORY.md")).toBe(false);

    // Bare ** matches across /
    expect(matchGlob("projects/acme/notes.md", "projects/**")).toBe(true);
    expect(
      matchGlob("reference/v1.0+test(a).md", "reference/v1.0+test(a).md"),
    ).toBe(true);
  });

  it("handles redundant wildcards safely and guards oversized patterns", () => {
    expect(matchGlob("a/b/c/file.md", "**/**/**/**/file.md")).toBe(true);
    expect(matchGlob("projects/foo.md", "projects/***.md")).toBe(true);
    expect(matchGlob("projects/notes.md", "projects/**/notes.md")).toBe(true);
    expect(matchGlob("projects/a/b/notes.md", "projects/**/notes.md")).toBe(
      true,
    );
    expect(matchGlob("projectsx/notes.md", "projects/**/notes.md")).toBe(false);
    expect(() => compileGlob("*".repeat(600))).toThrow(RangeError);
  });
});

describe(".memfs.config.json schema and limits", () => {
  it("exports version constants and uses Letta defaults when config is absent", () => {
    expect(MEMFS_SCHEMA_VERSION).toBe(1);
    expect(MEMFS_LAYOUT_VERSION).toBe(2);

    const { config, errors } = loadConfig({});
    expect(errors).toEqual([]);
    expect(config.version).toBe(1);
    expect(config.maxCoreMemoryCharacters).toBe(LETTA_DEFAULT_MAX_CORE_CHARS);
    expect(config.maxFileCharacters).toBe(LETTA_DEFAULT_MAX_FILE_CHARS);
    expect(config.maxDepth).toBe(LETTA_DEFAULT_MAX_DEPTH);
    expect(config.fileCharacterLimits).toEqual([]);
    expect(config.readOnlyFiles).toEqual([]);
  });

  it("rejects unknown fields, wrong version, legacy object limits, and invalid entries", () => {
    expect(validateConfigSchema("{bad json")).toEqual([
      expect.stringContaining("invalid JSON"),
    ]);
    expect(validateConfigSchema("[]")).toEqual([
      expect.stringContaining("expected a JSON object"),
    ]);

    const errs = validateConfigSchema(
      JSON.stringify({
        version: 2,
        extraKey: true,
        maxDepth: -1,
        maxCoreMemoryCharacters: 0,
        fileCharacterLimits: { "reference/*.md": 12000 },
        readOnlyFiles: [""],
      }),
    );
    expect(errs.some((e) => e.includes("unknown field 'extraKey'"))).toBe(true);
    expect(errs.some((e) => e.includes('"version" must be 1'))).toBe(true);
    expect(errs.some((e) => e.includes('"maxDepth"'))).toBe(true);
    expect(errs.some((e) => e.includes('"maxCoreMemoryCharacters"'))).toBe(
      true,
    );
    expect(
      errs.some((e) => e.includes('"fileCharacterLimits" must be an array')),
    ).toBe(true);
    expect(errs.some((e) => e.includes("readOnlyFiles[0]"))).toBe(true);
  });

  it("evaluates ordered fileCharacterLimits first-match-wins with null cap removal and readOnlyFiles", () => {
    const raw = JSON.stringify({
      version: 1,
      maxCoreMemoryCharacters: 12000,
      maxFileCharacters: 8000,
      maxDepth: 2,
      fileCharacterLimits: [
        { pattern: "reference/unbounded.md", maxCharacters: null },
        { pattern: "reference/*.md", maxCharacters: 15000 },
      ],
      readOnlyFiles: ["persona.md", "decisions/locked-*.md"],
    });
    const { config, errors } = loadConfig({ ".memfs.config.json": raw });
    expect(errors).toEqual([]);

    expect(effectiveFileCharLimit("reference/unbounded.md", config)).toBeNull();
    expect(effectiveFileCharLimit("reference/guide.md", config)).toBe(15000);
    expect(effectiveFileCharLimit("projects/app.md", config)).toBe(8000);

    expect(isReadOnlyPath("persona.md", config)).toBe(true);
    expect(isReadOnlyPath("decisions/locked-adr.md", config)).toBe(true);
    expect(isReadOnlyPath("decisions/other.md", config)).toBe(false);
  });
});
