import { describe, expect, it } from "bun:test";
import {
  buildInitScaffold,
  generateUnifiedDiff,
  listTree,
  planCommit,
  renderBootPrompt,
  searchTree,
} from "./index.ts";

describe("renderBootPrompt", () => {
  it("renders alphabetical core blocks and <memory>/<deferred-memory> excluding skills/", () => {
    const tree = {
      ...buildInitScaffold(),
      "skills/lasting-trace/SKILL.md":
        "---\nname: lasting-trace\ndescription: Skill.\n---\n\nSkill.\n",
      "unindexed/note.md":
        "---\nname: note\ndescription: No MEMORY.md in dir.\n---\n\nBody.\n",
    };

    const xml = renderBootPrompt(tree);
    const humanPos = xml.indexOf("<human>");
    const personaPos = xml.indexOf("<persona>");
    const workflowPos = xml.indexOf("<workflow>");
    const memoryPos = xml.indexOf("<memory>");

    expect(humanPos).toBeGreaterThanOrEqual(0);
    expect(personaPos).toBeGreaterThan(humanPos);
    expect(workflowPos).toBeGreaterThan(personaPos);
    expect(memoryPos).toBeGreaterThan(workflowPos);

    expect(xml).toContain(
      "<description>Who the user is, how they think, and how they want to work together.</description>",
    );
    expect(xml).toContain(
      '<directory path="decisions/" index="decisions/MEMORY.md" />',
    );
    expect(xml).toContain(
      '<directory path="projects/" index="projects/MEMORY.md" />',
    );
    expect(xml).toContain(
      '<directory path="reference/" index="reference/MEMORY.md" />',
    );
    expect(xml).not.toContain("skills/");
    expect(xml).not.toContain("unindexed/");
  });
});

describe("generateUnifiedDiff", () => {
  it("returns empty string on identical text and standard headers for add, delete, and modify", () => {
    expect(generateUnifiedDiff("a.md", "same\n", "same\n")).toBe("");

    const added = generateUnifiedDiff(
      "projects/new.md",
      null,
      "line 1\nline 2\n",
    );
    expect(added).toContain(
      "--- /dev/null\n+++ b/projects/new.md\n@@ -0,0 +1,2 @@\n+line 1\n+line 2",
    );

    const deleted = generateUnifiedDiff("projects/old.md", "line 1\n", null);
    expect(deleted).toContain(
      "--- a/projects/old.md\n+++ /dev/null\n@@ -1 +0,0 @@\n-line 1",
    );

    const modified = generateUnifiedDiff(
      "human.md",
      "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n",
      "a\nb\nc\nD\ne\nf\ng\nh\nI\nj\n",
    );
    expect(modified).toContain("--- a/human.md\n+++ b/human.md");
    expect(modified).toContain("-d\n+D");
    expect(modified).toContain("-i\n+I");

    const noNewline = generateUnifiedDiff("x.md", "hello", "hello\n");
    expect(noNewline).toContain("\\ No newline at end of file");
  });
});

describe("planCommit (dry_run, auto-indexing, skills parity, and security guards)", () => {
  it("plans a deferred memory addition with auto-index update and unified diff without mutating baseTree", () => {
    const base = buildInitScaffold();
    const baseProjectsIndex = base["projects/MEMORY.md"];

    const plan = planCommit(base, {
      writes: [
        {
          path: "projects/lasting-trace.md",
          content:
            "---\nname: lasting-trace\ndescription: Lasting Trace MemFS v2 MCP plugin.\n---\n\nArchitecture summary.\n",
        },
      ],
    });

    expect(plan.ok).toBe(true);
    expect(plan.errors).toEqual([]);
    expect(plan.autoIndexedPaths).toEqual(["projects/MEMORY.md"]);
    expect(plan.additions.map((a) => a.path)).toEqual([
      "projects/MEMORY.md",
      "projects/lasting-trace.md",
    ]);
    expect(plan.deletions).toEqual([]);
    expect(plan.unifiedDiff).toContain("+++ b/projects/lasting-trace.md");
    expect(plan.unifiedDiff).toContain(
      "+- [`lasting-trace`](projects/lasting-trace.md) — Lasting Trace MemFS v2 MCP plugin.",
    );
    // Immutability check
    expect(base["projects/MEMORY.md"]).toBe(baseProjectsIndex);
    expect(Object.hasOwn(base, "projects/lasting-trace.md")).toBe(false);
  });

  it("handles new subdirectory creation, deletions, and no-op writes cleanly", () => {
    const base = buildInitScaffold();

    const addDir = planCommit(base, {
      writes: [
        {
          path: "topics/MEMORY.md",
          content: "Topic syntheses for domain lookups.\n",
        },
        {
          path: "topics/oauth.md",
          content:
            "---\nname: oauth\ndescription: OAuth 2.1 notes.\n---\n\nPKCE S256.\n",
        },
      ],
    });
    expect(addDir.ok).toBe(true);
    expect(addDir.autoIndexedPaths).toEqual(["MEMORY.md", "topics/MEMORY.md"]);
    expect(addDir.nextTree["MEMORY.md"]).toContain(
      "- [`topics/`](topics/MEMORY.md) — Topic syntheses for domain lookups.",
    );
    expect(addDir.nextTree["topics/MEMORY.md"]).toContain(
      "- [`oauth`](topics/oauth.md) — OAuth 2.1 notes.",
    );

    // No-op write produces empty additions and diff
    const noop = planCommit(addDir.nextTree, {
      writes: [
        {
          path: "topics/oauth.md",
          content: addDir.nextTree["topics/oauth.md"] ?? "",
        },
      ],
    });
    expect(noop.ok).toBe(true);
    expect(noop.additions).toEqual([]);
    expect(noop.deletions).toEqual([]);
    expect(noop.unifiedDiff).toBe("");

    // Deleting topics/oauth.md updates topics/MEMORY.md signpost automatically
    const del = planCommit(addDir.nextTree, { deletions: ["topics/oauth.md"] });
    expect(del.ok).toBe(true);
    expect(del.deletions).toEqual(["topics/oauth.md"]);
    expect(del.autoIndexedPaths).toEqual(["topics/MEMORY.md"]);
    expect(del.nextTree["topics/MEMORY.md"]).not.toContain("topics/oauth.md");
  });

  it("permits canonical skills/** writes exempt from memory limits and indexing", () => {
    const base = buildInitScaffold();
    const skillContent = `---\nname: deep-skill\ndescription: Skill with custom fields\nlicense: Apache-2.0\n---\n\n${"a".repeat(12_000)}\n`;

    const plan = planCommit(base, {
      writes: [
        {
          path: "skills/deep-skill/references/nested/guide.md",
          content: skillContent,
        },
      ],
    });

    expect(plan.ok).toBe(true);
    expect(plan.errors).toEqual([]);
    expect(plan.autoIndexedPaths).toEqual([]);
    expect(plan.additions.map((a) => a.path)).toEqual([
      "skills/deep-skill/references/nested/guide.md",
    ]);
    expect(plan.nextTree["MEMORY.md"]).not.toContain("skills");
  });

  it("enforces allowConfigChange, readOnlyFiles, forbidden workflow paths, and conflict checks", () => {
    const base: Record<string, string> = {
      ...buildInitScaffold(),
      ".memfs.config.json": `${JSON.stringify(
        {
          version: 1,
          maxCoreMemoryCharacters: 12000,
          maxFileCharacters: 8000,
          maxDepth: 2,
          fileCharacterLimits: [],
          readOnlyFiles: ["persona.md"],
        },
        null,
        2,
      )}\n`,
    };

    // Attempt to bypass readOnlyFiles by editing config + readOnly file without allowConfigChange
    const bypass = planCommit(base, {
      writes: [
        {
          path: ".memfs.config.json",
          content: JSON.stringify({
            version: 1,
            maxCoreMemoryCharacters: 12000,
            maxFileCharacters: 8000,
            maxDepth: 2,
            fileCharacterLimits: [],
            readOnlyFiles: [],
          }),
        },
        {
          path: "persona.md",
          content: "---\nname: persona\ndescription: Hijacked.\n---\n\nNope.\n",
        },
      ],
    });
    expect(bypass.ok).toBe(false);
    expect(
      bypass.errors.some((e) => e.includes("allow_config_change: true")),
    ).toBe(true);
    expect(bypass.errors.some((e) => e.includes("readOnlyFiles"))).toBe(true);

    // Explicit allowConfigChange succeeds when valid schema
    const allowedConfig = planCommit(base, {
      allowConfigChange: true,
      writes: [
        {
          path: ".memfs.config.json",
          content: `${JSON.stringify(
            {
              version: 1,
              maxCoreMemoryCharacters: 16000,
              maxFileCharacters: 8000,
              maxDepth: 2,
              fileCharacterLimits: [],
              readOnlyFiles: ["persona.md"],
            },
            null,
            2,
          )}\n`,
        },
      ],
    });
    expect(allowedConfig.ok).toBe(true);

    // Forbidden paths and duplicate/conflicting paths rejected
    const bad = planCommit(base, {
      writes: [
        { path: ".github/workflows/evil.yml", content: "name: evil\n" },
        { path: "../escape.md", content: "bad" },
        { path: "human.md", content: base["human.md"] ?? "" },
      ],
      deletions: ["human.md"],
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.some((e) => e.includes("forbidden"))).toBe(true);
    expect(bad.errors.some((e) => e.includes("Invalid write path"))).toBe(true);
    expect(
      bad.errors.some((e) => e.includes("cannot both write and delete")),
    ).toBe(true);
  });
});

describe("listTree and searchTree", () => {
  it("lists entries with accurate kinds, filters by prefix and includeSkills, and searches literal + regex safely", () => {
    const tree = {
      ...buildInitScaffold(),
      "projects/lasting-trace.md":
        "---\nname: lasting-trace\ndescription: Lasting Trace MCP memory plugin.\n---\n\nSupports OAuth 2.1 PKCE.\n",
      "skills/lasting-trace/SKILL.md":
        "---\nname: lasting-trace\ndescription: Skill guide.\n---\n\nRun boot once per session.\n",
    };

    const all = listTree(tree);
    expect(all.find((e) => e.path === ".memfs.config.json")?.kind).toBe(
      "config",
    );
    expect(all.find((e) => e.path === "human.md")?.kind).toBe("core");
    expect(all.find((e) => e.path === "MEMORY.md")?.kind).toBe("index");
    expect(all.find((e) => e.path === "projects/lasting-trace.md")?.kind).toBe(
      "deferred",
    );
    expect(
      all.find((e) => e.path === "skills/lasting-trace/SKILL.md")?.kind,
    ).toBe("skill");
    expect(all.find((e) => e.path === "README.markdown")?.kind).toBe("other");

    const noSkills = listTree(tree, { includeSkills: false });
    expect(noSkills.some((e) => e.path.startsWith("skills/"))).toBe(false);

    const onlySkills = listTree(tree, { prefix: "skills/" });
    expect(onlySkills.map((e) => e.path)).toEqual([
      "skills/lasting-trace/SKILL.md",
    ]);

    const lit = searchTree(tree, { query: "pkce" });
    expect(lit.error).toBeNull();
    expect(lit.matches).toEqual([
      {
        path: "projects/lasting-trace.md",
        line: 6,
        column: 20,
        text: "Supports OAuth 2.1 PKCE.",
      },
    ]);

    const rx = searchTree(tree, {
      query: "OAuth\\s+2\\.1",
      regex: true,
      caseSensitive: true,
    });
    expect(rx.error).toBeNull();
    expect(rx.matches).toHaveLength(1);

    const truncated = searchTree(tree, { query: "memory", maxMatches: 2 });
    expect(truncated.matches).toHaveLength(2);
    expect(truncated.truncated).toBe(true);

    const invalidRx = searchTree(tree, { query: "[unclosed", regex: true });
    expect(invalidRx.error).toContain("Invalid regular expression");
    expect(invalidRx.matches).toEqual([]);
  });
});
