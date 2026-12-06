import { describe, expect, it } from "bun:test";
import {
  buildInitScaffold,
  compileLinearRegex,
  generateUnifiedDiff,
  planCommit,
  runDoctor,
  searchTree,
  validateConfigSchema,
} from "./index.ts";

describe("Codex PR #6 review regressions", () => {
  it("1. uses linear-time Thompson NFA regex immune to ReDoS backtracking and rejects backtracking-only syntax", () => {
    const evilLine = `${"a".repeat(120)}!`;
    const tree = {
      ...buildInitScaffold(),
      "projects/redos.md": `---\nname: redos\ndescription: Backtracking test.\n---\n\n${evilLine}\nOAuth 2.1 token_42 end\n`,
    };

    // Exponential patterns under backtracking engines complete deterministically in NFA
    for (const pattern of [
      "^(a+)+$",
      "(a+)+$",
      "(a|aa)+$",
      "^(a*)*b$",
      "^([a-z]+)+$",
    ]) {
      const res = searchTree(tree, {
        query: pattern,
        regex: true,
        prefix: "projects/redos.md",
      });
      expect(res.error).toBeNull();
      expect(res.matches).toEqual([]);
    }
    expect(
      compileLinearRegex("^([a-z]+)*$", true).regex?.findFirstMatch(evilLine),
    ).toBe(-1);

    // Positive NFA matching: anchors, word boundaries, character classes, quantifiers, alternation
    const pos = searchTree(tree, {
      query: "^(?:OAuth|OIDC)\\s+\\d\\.\\d\\s+\\btoken_[0-9]{2}\\b",
      regex: true,
      caseSensitive: true,
    });
    expect(pos.error).toBeNull();
    expect(pos.matches).toEqual([
      {
        path: "projects/redos.md",
        line: 7,
        column: 1,
        text: "OAuth 2.1 token_42 end",
      },
    ]);

    // Rejects lookarounds, backreferences, and excessive repetition bounds
    expect(compileLinearRegex("(?=foo)bar", true).error).toContain(
      "Unsupported group syntax",
    );
    expect(compileLinearRegex("(a)\\1", true).error).toContain("Backreference");
    expect(compileLinearRegex("a{101}", true).error).toContain(
      "exceeds maximum",
    );
  });

  it("2. rejects file/directory path collisions while allowing delete-then-recreate", () => {
    const base = buildInitScaffold();

    // Writing both a file and a descendant under it in the same commit must fail
    const sameCommit = planCommit(base, {
      writes: [
        { path: "skills/test", content: "file" },
        { path: "skills/test/SKILL.md", content: "# skill\n" },
      ],
    });
    expect(sameCommit.ok).toBe(false);
    expect(sameCommit.errors.some((e) => e.includes("collides"))).toBe(true);

    // Ancestor file already in baseTree must block descendant write
    const withAncestorFile = planCommit(base, {
      writes: [{ path: "skills/test", content: "file" }],
    });
    expect(withAncestorFile.ok).toBe(true);

    const collideWithBase = planCommit(withAncestorFile.nextTree, {
      writes: [{ path: "skills/test/SKILL.md", content: "# skill\n" }],
    });
    expect(collideWithBase.ok).toBe(false);
    expect(collideWithBase.errors.some((e) => e.includes("collides"))).toBe(
      true,
    );

    // Writing a file whose path matches an existing directory prefix must also fail
    const withDir = planCommit(base, {
      writes: [{ path: "skills/dir/SKILL.md", content: "# skill\n" }],
    });
    expect(withDir.ok).toBe(true);
    const fileOverDir = planCommit(withDir.nextTree, {
      writes: [{ path: "skills/dir", content: "file" }],
    });
    expect(fileOverDir.ok).toBe(false);
    expect(fileOverDir.errors.some((e) => e.includes("collides"))).toBe(true);

    // Deleting the ancestor file while creating its descendant in one commit is valid
    const replaceWithDir = planCommit(withAncestorFile.nextTree, {
      deletions: ["skills/test"],
      writes: [{ path: "skills/test/SKILL.md", content: "# skill\n" }],
    });
    expect(replaceWithDir.ok).toBe(true);
  });

  it("3. preserves EOF newline changes alongside earlier edits and emits marker on equal non-LF EOF lines", () => {
    // Earlier line changes AND final line gains a trailing newline
    const diffGain = generateUnifiedDiff("file.md", "a\nb", "A\nb\n");
    expect(diffGain).toBe(
      `${[
        "diff --git a/file.md b/file.md",
        "--- a/file.md",
        "+++ b/file.md",
        "@@ -1,2 +1,2 @@",
        "-a",
        "-b",
        "\\ No newline at end of file",
        "+A",
        "+b",
      ].join("\n")}\n`,
    );

    // Earlier line changes AND final line loses a trailing newline
    const diffLose = generateUnifiedDiff("file.md", "a\nb\n", "A\nb");
    expect(diffLose).toBe(
      `${[
        "diff --git a/file.md b/file.md",
        "--- a/file.md",
        "+++ b/file.md",
        "@@ -1,2 +1,2 @@",
        "-a",
        "-b",
        "+A",
        "+b",
        "\\ No newline at end of file",
      ].join("\n")}\n`,
    );

    // Earlier line changes AND both versions lack trailing newline on final equal context line
    const diffBothNoNl = generateUnifiedDiff("file.md", "a\nb", "A\nb");
    expect(diffBothNoNl).toBe(
      `${[
        "diff --git a/file.md b/file.md",
        "--- a/file.md",
        "+++ b/file.md",
        "@@ -1,2 +1,2 @@",
        "-a",
        "+A",
        " b",
        "\\ No newline at end of file",
      ].join("\n")}\n`,
    );
  });

  it("4. validates glob pattern length in config schema and never throws in runDoctor/planCommit", () => {
    const longGlob = "a".repeat(513);
    const badConfig = JSON.stringify({
      version: 1,
      maxCoreMemoryCharacters: 12000,
      maxFileCharacters: 8000,
      maxDepth: 2,
      fileCharacterLimits: [{ pattern: longGlob, maxCharacters: 4000 }],
      readOnlyFiles: [longGlob],
    });

    const schemaErrs = validateConfigSchema(badConfig);
    expect(
      schemaErrs.some((e) => e.includes("fileCharacterLimits[0].pattern")),
    ).toBe(true);
    expect(schemaErrs.some((e) => e.includes("readOnlyFiles[0]"))).toBe(true);

    const tree = { ...buildInitScaffold(), ".memfs.config.json": badConfig };
    const report = runDoctor(tree, { touchedPaths: ["human.md"] });
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.includes("maximum glob length"))).toBe(
      true,
    );

    const plan = planCommit(tree, {
      writes: [
        {
          path: "projects/ok.md",
          content: "---\nname: ok\ndescription: Ok.\n---\n\nBody.\n",
        },
      ],
    });
    expect(plan.ok).toBe(false);
    expect(plan.errors.some((e) => e.includes("maximum glob length"))).toBe(
      true,
    );
  });

  it("5. encodes '#' and '%' in auto-generated index link targets so filenames round-trip", () => {
    const base = buildInitScaffold();
    const plan = planCommit(base, {
      writes: [
        {
          path: "projects/issue#123.md",
          content:
            "---\nname: issue-123\ndescription: Hash filename test.\n---\n\nDetails.\n",
        },
        {
          path: "projects/100% done (v2).md",
          content:
            "---\nname: percent\ndescription: Percent and space filename.\n---\n\nDetails.\n",
        },
      ],
    });

    expect(plan.ok).toBe(true);
    expect(plan.errors).toEqual([]);
    expect(plan.nextTree["projects/MEMORY.md"]).toContain(
      "projects/issue%23123.md",
    );
    expect(plan.nextTree["projects/MEMORY.md"]).toContain(
      "<projects/100%25 done (v2).md>",
    );
    expect(plan.doctor.warnings).toEqual([]);
  });

  it("6. rebases directory-relative links in copied directory summaries into root-relative links", () => {
    const base = buildInitScaffold();
    const plan = planCommit(base, {
      writes: [
        {
          path: "projects/MEMORY.md",
          content:
            "Project overview; see [notes](notes.md#arch) and [site](https://lastingtrace.dev) for details.\n\n<!-- MEMFS_INDEX_START -->\n<!-- MEMFS_INDEX_END -->\n",
        },
        {
          path: "projects/notes.md",
          content:
            "---\nname: notes\ndescription: Detailed project notes.\n---\n\nNotes body.\n",
        },
      ],
    });

    expect(plan.ok).toBe(true);
    expect(plan.errors).toEqual([]);
    expect(plan.nextTree["MEMORY.md"]).toContain(
      "[notes](projects/notes.md#arch)",
    );
    expect(plan.nextTree["MEMORY.md"]).toContain(
      "[site](https://lastingtrace.dev)",
    );
    expect(plan.doctor.ok).toBe(true);
  });

  it("7. preserves __proto__ as an own file entry when staging writes", () => {
    const base = buildInitScaffold();
    const protoKey = "__proto__";
    const plan = planCommit(base, {
      writes: [{ path: protoKey, content: "persist me\n" }],
    });

    expect(plan.ok).toBe(true);
    expect(plan.additions).toEqual([
      { path: protoKey, content: "persist me\n" },
    ]);
    expect(Object.hasOwn(plan.nextTree, protoKey)).toBe(true);
    expect(
      Object.getOwnPropertyDescriptor(plan.nextTree, protoKey)?.value,
    ).toBe("persist me\n");
    expect(plan.unifiedDiff).toContain("+++ b/__proto__");
  });

  it("8. evaluates separated-wildcard globs in linear time without backtracking blowup", () => {
    const base = buildInitScaffold();
    const pattern = `skills/${"*a".repeat(20)}b`;
    const nonMatchingPath = `skills/${"a".repeat(40)}!`;
    const matchingPath = `skills/${"a".repeat(40)}b`;

    const cfg = JSON.stringify({
      version: 1,
      maxCoreMemoryCharacters: 12000,
      maxFileCharacters: 8000,
      maxDepth: 2,
      readOnlyFiles: [pattern],
    });
    const tree = { ...base, ".memfs.config.json": cfg };

    const allowed = planCommit(tree, {
      writes: [{ path: nonMatchingPath, content: "ok\n" }],
    });
    expect(allowed.ok).toBe(true);

    const blocked = planCommit(tree, {
      writes: [{ path: matchingPath, content: "blocked\n" }],
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.errors.some((e) => e.includes("readOnlyFiles"))).toBe(true);
  });

  it("9. parses hex/Unicode/control regex escapes faithfully and rejects invalid/unsupported escapes", () => {
    const tree = { "notes.md": "a x61 u0061 \x00 \x07 end\n" };

    // Hex escape \x61 must match 'a' at column 1, not literal 'x61' at column 3
    const hex = searchTree(tree, { query: "\\x61", regex: true });
    expect(hex.error).toBeNull();
    expect(hex.matches[0]?.column).toBe(1);

    // 4-digit Unicode escape \u0061 must match 'a' at column 1
    const uni4 = searchTree(tree, { query: "\\u0061", regex: true });
    expect(uni4.error).toBeNull();
    expect(uni4.matches[0]?.column).toBe(1);

    // Braced Unicode escape \u{61} must match 'a' at column 1
    const uniBrace = searchTree(tree, { query: "\\u{61}", regex: true });
    expect(uniBrace.error).toBeNull();
    expect(uniBrace.matches[0]?.column).toBe(1);

    // Hex and Unicode escapes inside character classes
    const inClass = searchTree(tree, { query: "[\\x61-\\u0062]", regex: true });
    expect(inClass.error).toBeNull();
    expect(inClass.matches[0]?.column).toBe(1);

    // NUL \0 and control escape \cG (BEL = 0x07)
    const nul = searchTree(tree, { query: "\\0", regex: true });
    expect(nul.error).toBeNull();
    expect(nul.matches[0]?.column).toBe(13);

    const ctrl = searchTree(tree, { query: "\\cG", regex: true });
    expect(ctrl.error).toBeNull();
    expect(ctrl.matches[0]?.column).toBe(15);

    // Astral Unicode code point outside character class
    const astral = searchTree(
      { "emoji.md": "hi 😀 ok\n" },
      { query: "\\u{1F600}", regex: true },
    );
    expect(astral.error).toBeNull();
    expect(astral.matches[0]?.column).toBe(4);

    // Malformed or unsupported escapes must return explicit errors instead of matching literals
    for (const bad of [
      "\\x6",
      "\\xZZ",
      "\\u006",
      "\\u{110000}",
      "\\u{}",
      "\\c1",
      "\\p{L}",
      "\\P{Nd}",
      "\\k<foo>",
      "\\01",
      "\\Afoo",
      "[\\xZZ]",
      "[\\u{1F600}]",
      "[\\B]",
    ]) {
      const compiled = compileLinearRegex(bad, true);
      expect(compiled.error).not.toBeNull();
    }
  });

  it("10. separates optional Markdown link titles from destinations during doctor validation and rebasing", () => {
    const base = buildInitScaffold();
    const plan = planCommit(base, {
      autoIndex: false,
      writes: [
        {
          path: "projects/MEMORY.md",
          content: [
            'Project overview; see [notes](notes.md "Notes"), [single](notes.md \'Single\'), [paren](notes.md (Paren)), and [angled](<spaced note.md> "Spaced").',
            "",
            "<!-- MEMFS_INDEX_START -->",
            '- [`notes`](projects/notes.md "Notes")',
            "<!-- MEMFS_INDEX_END -->",
            "",
          ].join("\n"),
        },
        {
          path: "projects/notes.md",
          content: "---\nname: notes\ndescription: Notes.\n---\n\nBody.\n",
        },
        {
          path: "projects/spaced note.md",
          content:
            "---\nname: spaced-note\ndescription: Spaced note.\n---\n\nBody.\n",
        },
      ],
    });

    expect(plan.ok).toBe(true);
    expect(plan.errors).toEqual([]);

    // With autoIndex enabled, rebasing preserves the link title while rewriting only the destination
    const rebased = planCommit(base, {
      writes: [
        {
          path: "projects/MEMORY.md",
          content:
            "Overview with [notes](notes.md#arch \"Arch notes\") and [angled](<spaced note.md> 'Title').\n\n<!-- MEMFS_INDEX_START -->\n<!-- MEMFS_INDEX_END -->\n",
        },
        {
          path: "projects/notes.md",
          content: "---\nname: notes\ndescription: Notes.\n---\n\nBody.\n",
        },
        {
          path: "projects/spaced note.md",
          content:
            "---\nname: spaced-note\ndescription: Spaced note.\n---\n\nBody.\n",
        },
      ],
    });

    expect(rebased.ok).toBe(true);
    expect(rebased.nextTree["MEMORY.md"]).toContain(
      '[notes](projects/notes.md#arch "Arch notes")',
    );
    expect(rebased.nextTree["MEMORY.md"]).toContain(
      "[angled](<projects/spaced note.md> 'Title')",
    );
  });

  it("11. preserves original column offsets during case-insensitive search when lowercasing expands characters", () => {
    const res = searchTree({ "human.md": "İ PKCE\n" }, { query: "PKCE" });
    expect(res.error).toBeNull();
    expect(res.matches).toEqual([
      {
        path: "human.md",
        line: 1,
        column: 3,
        text: "İ PKCE",
      },
    ]);

    // Matching the expanding character itself reports column 1, and skips partial mid-char splits
    const matchDotI = searchTree({ "human.md": "İ PKCE\n" }, { query: "İ" });
    expect(matchDotI.matches[0]?.column).toBe(1);

    const matchPlainI = searchTree({ "human.md": "İ i\n" }, { query: "i" });
    expect(matchPlainI.matches[0]?.column).toBe(3);

    // Regex mode also returns exact original column 3
    const regexRes = searchTree(
      { "human.md": "İ PKCE\n" },
      { query: "pkce", regex: true },
    );
    expect(regexRes.error).toBeNull();
    expect(regexRes.matches[0]?.column).toBe(3);
  });

  it("12. normalizes parent-relative (../ and ./) Markdown links in doctor validation and summary rebasing", () => {
    const base = buildInitScaffold();

    // Parent-relative link [human](../human.md) in projects/MEMORY.md with autoIndex: false
    const manualPlan = planCommit(base, {
      autoIndex: false,
      writes: [
        {
          path: "projects/MEMORY.md",
          content:
            "See [human](../human.md) and [local](./notes.md).\n\n<!-- MEMFS_INDEX_START -->\n- [`notes`](projects/notes.md)\n<!-- MEMFS_INDEX_END -->\n",
        },
        {
          path: "projects/notes.md",
          content: "---\nname: notes\ndescription: Notes.\n---\n\nBody.\n",
        },
      ],
    });
    expect(manualPlan.ok).toBe(true);
    expect(manualPlan.errors).toEqual([]);

    // Rebased into root MEMORY.md: ../human.md -> human.md, ./notes.md -> projects/notes.md
    const autoPlan = planCommit(base, {
      writes: [
        {
          path: "projects/MEMORY.md",
          content:
            "See [human](../human.md#bio) and [local](./notes.md).\n\n<!-- MEMFS_INDEX_START -->\n<!-- MEMFS_INDEX_END -->\n",
        },
        {
          path: "projects/notes.md",
          content: "---\nname: notes\ndescription: Notes.\n---\n\nBody.\n",
        },
      ],
    });
    expect(autoPlan.ok).toBe(true);
    expect(autoPlan.errors).toEqual([]);
    expect(autoPlan.nextTree["MEMORY.md"]).toContain("[human](human.md#bio)");
    expect(autoPlan.nextTree["MEMORY.md"]).toContain(
      "[local](projects/notes.md)",
    );

    // Escaping above repository root must still be rejected as broken
    const escapedPlan = planCommit(base, {
      autoIndex: false,
      writes: [
        {
          path: "projects/MEMORY.md",
          content: "Bad [escape](../../etc/passwd).\n",
        },
      ],
    });
    expect(escapedPlan.ok).toBe(false);
    expect(escapedPlan.errors.some((e) => e.includes("broken link"))).toBe(
      true,
    );
  });

  it("13. preserves contextual case folding (Greek final sigma) while mapping original offsets", () => {
    const exact = searchTree({ "human.md": "ΟΣ" }, { query: "ΟΣ" });
    expect(exact.error).toBeNull();
    expect(exact.matches).toEqual([
      { path: "human.md", line: 1, column: 1, text: "ΟΣ" },
    ]);

    const lowerFinal = searchTree({ "human.md": "ΟΣ" }, { query: "ος" });
    expect(lowerFinal.matches[0]?.column).toBe(1);

    const medial = searchTree({ "human.md": "ΟΣA" }, { query: "ΟΣ" });
    expect(medial.matches[0]?.column).toBe(1);

    const combined = searchTree({ "human.md": "İ ΟΣ PKCE" }, { query: "ΟΣ" });
    expect(combined.matches[0]?.column).toBe(3);

    const regexFinal = searchTree(
      { "human.md": "ΟΣ" },
      { query: "ος", regex: true },
    );
    expect(regexFinal.error).toBeNull();
    expect(regexFinal.matches[0]?.column).toBe(1);
  });

  it("14. rejects nested .git metadata path components at any depth", () => {
    const base = buildInitScaffold();
    for (const forbidden of [
      "skills/a/.git/config",
      "skills/a/.git",
      "projects/.GIT/HEAD",
      ".GitHub/Workflows/ci.yml",
    ]) {
      const res = planCommit(base, {
        writes: [{ path: forbidden, content: "hello\n" }],
      });
      expect(res.ok).toBe(false);
      expect(res.additions).toEqual([]);
      expect(res.errors.some((e) => e.includes("path is forbidden"))).toBe(
        true,
      );
    }

    // Legitimate dotfiles like .gitignore inside skills/ remain permitted
    const okDotfile = planCommit(base, {
      writes: [{ path: "skills/a/.gitkeep", content: "" }],
    });
    expect(okDotfile.ok).toBe(true);
  });

  it("15. ignores Markdown link examples inside inline code spans, fenced code blocks, and HTML comments", () => {
    const base = buildInitScaffold();
    const plan = planCommit(base, {
      autoIndex: false,
      writes: [
        {
          path: "projects/MEMORY.md",
          content: [
            "Examples use `[label](missing.md)` and ``code `[inner](nope.md)` span`` syntax.",
            "",
            "<!-- comment [ignored](commented-out.md) -->",
            "",
            "```markdown",
            "- [fenced](does-not-exist.md)",
            "```",
            "",
            "~~~md",
            "- [tilde-fenced](also-missing.md)",
            "~~~",
            "",
            "<!-- MEMFS_INDEX_START -->",
            "- [`notes`](projects/notes.md) — Real link with inline code label.",
            "<!-- MEMFS_INDEX_END -->",
            "",
          ].join("\n"),
        },
        {
          path: "projects/notes.md",
          content: "---\nname: notes\ndescription: Notes.\n---\n\nBody.\n",
        },
      ],
    });

    expect(plan.ok).toBe(true);
    expect(plan.errors).toEqual([]);

    // Active broken links outside code/comments are still caught
    const brokenAfterCode = planCommit(base, {
      autoIndex: false,
      writes: [
        {
          path: "projects/MEMORY.md",
          content:
            "Use `[ok](example.md)` in code, but [real-broken](still-missing.md) outside.\n",
        },
      ],
    });
    expect(brokenAfterCode.ok).toBe(false);
    expect(
      brokenAfterCode.errors.some((e) => e.includes("still-missing.md")),
    ).toBe(true);
    expect(brokenAfterCode.errors.some((e) => e.includes("example.md"))).toBe(
      false,
    );
  });

  it("16. records __proto__ frontmatter fields as own properties so validation rejects extra and duplicate keys", () => {
    const base = buildInitScaffold();
    const extraProto = planCommit(base, {
      writes: [
        {
          path: "projects/proto.md",
          content:
            "---\nname: proto\ndescription: Proto test.\n__proto__: injected\n---\n\nBody.\n",
        },
      ],
    });
    expect(extraProto.ok).toBe(false);
    expect(
      extraProto.errors.some((e) =>
        e.includes("exactly 'name' and 'description'"),
      ),
    ).toBe(true);

    const dupProto = planCommit(base, {
      writes: [
        {
          path: "projects/dup-proto.md",
          content:
            "---\n__proto__: one\n__proto__: two\nname: p\ndescription: d\n---\n\nBody.\n",
        },
      ],
    });
    expect(dupProto.ok).toBe(false);
    expect(
      dupProto.errors.some((e) =>
        e.includes("Duplicate frontmatter key '__proto__'"),
      ),
    ).toBe(true);
  });

  it("17. matches Unicode whitespace (NBSP, ideographic/em spaces) with regex \\s and excludes it from \\S", () => {
    const nbsp = searchTree(
      { "human.md": "hello\u00a0world\n" },
      { query: "hello\\s+world", regex: true },
    );
    expect(nbsp.error).toBeNull();
    expect(nbsp.matches).toEqual([
      { path: "human.md", line: 1, column: 1, text: "hello\u00a0world" },
    ]);

    const nonWs = searchTree(
      { "human.md": "\u00a0\u2003\u3000\n" },
      { query: "\\S", regex: true },
    );
    expect(nonWs.error).toBeNull();
    expect(nonWs.matches).toEqual([]);

    const wideSpaces = searchTree(
      { "human.md": "a\u2003b\u3000c\n" },
      { query: "a[\\s]b\\sc", regex: true },
    );
    expect(wideSpaces.error).toBeNull();
    expect(wideSpaces.matches[0]?.column).toBe(1);
  });

  it("18. terminates serialized unified diffs with a trailing newline for single and multi-file patches", () => {
    const single = generateUnifiedDiff("test.txt", null, "hello\n");
    expect(single.endsWith("\n")).toBe(true);
    expect(single).toBe(
      "diff --git a/test.txt b/test.txt\nnew file mode 100644\n--- /dev/null\n+++ b/test.txt\n@@ -0,0 +1 @@\n+hello\n",
    );

    const base = buildInitScaffold();
    const plan = planCommit(base, {
      writes: [
        {
          path: "projects/new.md",
          content: "---\nname: new\ndescription: New note.\n---\n\nHello.\n",
        },
      ],
    });
    expect(plan.ok).toBe(true);
    expect(plan.unifiedDiff.endsWith("\n")).toBe(true);
    expect(plan.unifiedDiff).not.toContain("\n\ndiff --git ");
  });

  it("19. emits Git-compatible mode headers for empty-file creation, empty-file deletion, and spaced paths", () => {
    expect(generateUnifiedDiff("empty.txt", null, "")).toBe(
      "diff --git a/empty.txt b/empty.txt\nnew file mode 100644\n",
    );
    expect(generateUnifiedDiff("empty.txt", "", null)).toBe(
      "diff --git a/empty.txt b/empty.txt\ndeleted file mode 100644\n",
    );
    expect(generateUnifiedDiff("skills/my file.txt", null, "")).toBe(
      'diff --git "a/skills/my file.txt" "b/skills/my file.txt"\nnew file mode 100644\n',
    );

    const base = {
      ...buildInitScaffold(),
      "skills/old-empty.txt": "",
    };
    const plan = planCommit(base, {
      writes: [
        { path: "skills/new-empty.txt", content: "" },
        {
          path: "projects/note.md",
          content: "---\nname: note\ndescription: Note.\n---\n\nBody.\n",
        },
      ],
      deletions: ["skills/old-empty.txt"],
    });
    expect(plan.ok).toBe(true);
    expect(plan.unifiedDiff).toContain(
      "diff --git a/skills/new-empty.txt b/skills/new-empty.txt\nnew file mode 100644\n",
    );
    expect(plan.unifiedDiff).toContain(
      "diff --git a/skills/old-empty.txt b/skills/old-empty.txt\ndeleted file mode 100644\n",
    );
  });
});
