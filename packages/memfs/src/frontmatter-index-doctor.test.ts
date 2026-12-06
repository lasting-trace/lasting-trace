import { describe, expect, it } from "bun:test";
import {
  buildIndexBlock,
  buildInitScaffold,
  extractFirstProseParagraph,
  iterMarkdownLinkTargets,
  parseFrontmatter,
  runDoctor,
  syncMemoryIndexes,
  validateMemoryFrontmatter,
} from "./index.ts";

describe("frontmatter parsing and validation", () => {
  it("parses valid exact 2-field YAML frontmatter including colons and quotes", () => {
    const doc = [
      "---",
      'name: "auth-flow"',
      'description: "OAuth 2.1: \\"PKCE\\" path\\\\v2"',
      "---",
      "",
      "# Auth Flow",
      "Body line.",
    ].join("\n");

    const parsed = parseFrontmatter(doc);
    expect(parsed.error).toBeNull();
    expect(parsed.metadata).toEqual({
      name: "auth-flow",
      description: 'OAuth 2.1: "PKCE" path\\v2',
    });
    expect(parsed.body).toBe("# Auth Flow\nBody line.");
    expect(validateMemoryFrontmatter("decisions/auth-flow.md", doc)).toEqual(
      [],
    );
  });

  it("enforces strict MemFS v2 rules (no frontmatter on MEMORY.md, exact name+description elsewhere)", () => {
    const validIndex =
      "Directory summary.\n\n<!-- MEMFS_INDEX_START -->\n<!-- MEMFS_INDEX_END -->\n";
    expect(validateMemoryFrontmatter("MEMORY.md", validIndex)).toEqual([]);
    expect(
      validateMemoryFrontmatter(
        "projects/MEMORY.md",
        "---\nname: p\ndescription: d\n---\n",
      ),
    ).toEqual([expect.stringContaining("must NOT contain YAML frontmatter")]);

    expect(validateMemoryFrontmatter("human.md", "# No frontmatter")).toEqual([
      expect.stringContaining("missing YAML frontmatter"),
    ]);
    expect(validateMemoryFrontmatter("human.md", "---\nname: human\n")).toEqual(
      [expect.stringContaining("Unclosed YAML frontmatter")],
    );
    expect(
      validateMemoryFrontmatter(
        "human.md",
        "---\nname: human\ndescription: ok\nread_only: true\n---\n",
      ),
    ).toEqual([expect.stringContaining("exactly 'name' and 'description'")]);
    expect(
      validateMemoryFrontmatter(
        "human.md",
        "---\nname: human\nname: dup\ndescription: ok\n---\n",
      ),
    ).toEqual([expect.stringContaining("Duplicate frontmatter key")]);
    expect(
      validateMemoryFrontmatter(
        "human.md",
        "---\nname: \ndescription: \n---\n",
      ),
    ).toHaveLength(2);
  });

  it("extracts first prose paragraph skipping HTML comments, headings, and lists", () => {
    const md = [
      "<!-- leading comment -->",
      "# Heading",
      "",
      "First sentence of summary.",
      "Second line of summary.",
      "",
      "- bullet item",
    ].join("\n");
    expect(extractFirstProseParagraph(md)).toBe(
      "First sentence of summary. Second line of summary.",
    );
  });
});

describe("markdown link extraction and MEMORY.md auto-indexing", () => {
  it("extracts standard, angle-bracketed, and balanced-parenthesis link targets", () => {
    const md = [
      "- [Acme](projects/acme.md#section)",
      "- [Spaced](<projects/my (v2) notes.md#top>)",
      "- [Balanced](projects/foo(bar).md)",
      "- [External](https://example.com)",
    ].join("\n");
    expect(iterMarkdownLinkTargets(md)).toEqual([
      "projects/acme.md",
      "projects/my (v2) notes.md",
      "projects/foo(bar).md",
      "https://example.com",
    ]);
  });

  it("synchronizes root and subdirectory MEMORY.md signposts while excluding skills/ and root files", () => {
    const base = {
      ...buildInitScaffold(),
      "projects/lasting-trace.md":
        "---\nname: lasting-trace\ndescription: Lasting Trace MCP memory plugin architecture.\n---\n\nDetails.\n",
      "projects/sub/MEMORY.md":
        "Nested project notes.\n\n<!-- MEMFS_INDEX_START -->\n<!-- MEMFS_INDEX_END -->\n",
      "projects/sub/detail.md":
        "---\nname: detail\ndescription: Nested detail note.\n---\n\nBody.\n",
      "skills/my-skill/SKILL.md":
        "---\nname: my-skill\ndescription: Skill\nversion: 1\n---\n\nSkill body.\n",
    };

    const { nextTree, updatedPaths } = syncMemoryIndexes(base);
    expect(updatedPaths).toEqual([
      "projects/MEMORY.md",
      "projects/sub/MEMORY.md",
    ]);

    const rootIndex = nextTree["MEMORY.md"] ?? "";
    expect(rootIndex).toContain("- [`projects/`](projects/MEMORY.md)");
    expect(rootIndex).not.toContain("human.md");
    expect(rootIndex).not.toContain("skills/");

    const projIndex = nextTree["projects/MEMORY.md"] ?? "";
    expect(projIndex).toContain(
      "- [`lasting-trace`](projects/lasting-trace.md) — Lasting Trace MCP memory plugin architecture.",
    );
    expect(projIndex).toContain(
      "- [`sub/`](projects/sub/MEMORY.md) — Nested project notes.",
    );

    expect(buildIndexBlock(nextTree, "projects/sub")).toContain(
      "- [`detail`](projects/sub/detail.md) — Nested detail note.",
    );
  });
});

describe("runDoctor auditing", () => {
  it("passes cleanly with zero errors and warnings on buildInitScaffold()", () => {
    const scaffold = buildInitScaffold();
    const report = runDoctor(scaffold);
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.contentFileCount).toBe(3);
  });

  it("flags depth, budget, missing subdir MEMORY.md, broken links, readOnlyFiles, and config change violations", () => {
    const base = buildInitScaffold();
    const mutated = {
      ...base,
      ".memfs.config.json": JSON.stringify(
        {
          version: 1,
          maxCoreMemoryCharacters: 500,
          maxFileCharacters: 120,
          maxDepth: 2,
          fileCharacterLimits: [],
          readOnlyFiles: ["persona.md"],
        },
        null,
        2,
      ),
      "projects/a/b/too-deep.md":
        "---\nname: deep\ndescription: Too deeply nested.\n---\n\nBody.\n",
      "orphan/note.md":
        "---\nname: orphan\ndescription: Missing subdir index.\n---\n\nBody.\n",
      "decisions/MEMORY.md":
        "ADRs.\n\n- [Broken](decisions/missing.md)\n- [OK](https://lastingtrace.dev)\n",
      // skills/** is exempt from depth, frontmatter, and char limits
      "skills/deep/a/b/c/huge.md": "x".repeat(500),
    };

    const report = runDoctor(mutated, {
      touchedPaths: ["persona.md", ".memfs.config.json"],
      allowConfigChange: false,
    });

    expect(report.ok).toBe(false);
    expect(
      report.errors.some((e) => e.includes("maxCoreMemoryCharacters")),
    ).toBe(true);
    expect(
      report.errors.some((e) => e.includes("depth 3 exceeds maxDepth=2")),
    ).toBe(true);
    expect(
      report.errors.some((e) => e.includes("orphan/: missing MEMORY.md index")),
    ).toBe(true);
    expect(
      report.errors.some((e) =>
        e.includes("broken link -> decisions/missing.md"),
      ),
    ).toBe(true);
    expect(
      report.errors.some((e) =>
        e.includes("persona.md: matched by .memfs.config.json readOnlyFiles"),
      ),
    ).toBe(true);
    expect(
      report.errors.some((e) => e.includes("allow_config_change: true")),
    ).toBe(true);

    // Positive proof that skills/** was exempt (zero errors mentioning skills/)
    expect(report.errors.some((e) => e.includes("skills/"))).toBe(false);
  });

  it("emits defrag warnings for >10 entries in a directory and >25 content files", () => {
    const tree: Record<string, string> = { ...buildInitScaffold() };
    for (let i = 1; i <= 11; i += 1) {
      const slug = `proj-${String(i).padStart(2, "0")}`;
      tree[`projects/${slug}.md`] =
        `---\nname: ${slug}\ndescription: Project ${i}.\n---\n\nSynthesis.\n`;
    }
    for (let i = 1; i <= 13; i += 1) {
      const slug = `ref-${String(i).padStart(2, "0")}`;
      tree[`reference/${slug}.md`] =
        `---\nname: ${slug}\ndescription: Reference ${i}.\n---\n\nSynthesis.\n`;
    }
    const synced = syncMemoryIndexes(tree).nextTree;
    const report = runDoctor(synced);
    expect(report.ok).toBe(true);
    expect(
      report.warnings.some((w) => w.includes("projects/ has 11 entries")),
    ).toBe(true);
    expect(
      report.warnings.some((w) => w.includes("Memory has 27 content files")),
    ).toBe(true);
  });
});
