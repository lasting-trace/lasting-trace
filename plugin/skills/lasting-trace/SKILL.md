---
name: lasting-trace
description: >-
  Manage persistent Git-backed Letta MemFS v2 memory and canonical skills over the Lasting Trace remote MCP server. Use when initializing a memory repository, saving durable preferences or architectural decisions, syncing canonical skills under skills/**, auditing health with doctor, reflecting/dreaming with lasting-trace-reflector, or defragmenting memory with tag_backup and lasting-trace-defrag.
license: Apache-2.0
---

# Lasting Trace (MemFS v2 over Remote MCP)

Use the Lasting Trace MCP server (`memory`, namespaced `lasting-trace_memory`) to read, audit, and atomically commit Git-backed memory and canonical skills directly to the user's connected GitHub repository.

## MCP Tool Quick Reference

- **Eager tools (pre-loaded every turn):**
  - `boot({ branch? })` — Load core memory (root `*.md`), root `MEMORY.md`, deferred directory manifest, `headOid`, and a MemFS v2 health summary. Excludes `skills/**`.
  - `read({ path, branch? })` — Fetch a single text file (`projects/...`, `decisions/...`, `reference/...`, `MEMORY.md`, `.memfs.config.json`, or `skills/**`) in one GitHub GraphQL call.
  - `commit({ message, writes?, deletions?, dry_run?, expectedHeadOid?, auto_index?, allow_config_change?, branch? })` — Validate against MemFS v2 `doctor` rules, auto-sync `MEMORY.md` signposts (`auto_index: true` by default), preview unified diffs when `dry_run: true`, and publish an atomic GitHub-verified signed commit when `dry_run: false`.
- **Lazy tools (discover schema on demand):**
  - `search({ query, regex?, case_sensitive?, prefix?, include_skills?, max_matches?, branch? })` — Literal or linear-time ReDoS-safe regex search across memory and optional `skills/**`.
  - `list({ prefix?, include_skills?, include_hidden?, branch? })` — List paths with MemFS v2 classification (`core`, `deferred`, `index`, `skill`, `config`, `other`), sizes, depth, and frontmatter descriptions.
  - `doctor({ branch? })` — Full MemFS v2 compliance audit (frontmatter, character budgets, depth limits, `MEMORY.md` presence/links, `.memfs.config.json` schema, and defrag thresholds).
  - `init({ include_readme?, branch? })` — Scaffold a starter MemFS v2 layout on an empty or uninitialized repository without overwriting existing MemFS files.
  - `tag_backup({ tag_name?, target_oid?, branch? })` — Create a backup Git tag (`backup/YYYYMMDD-HHMMSS` UTC by default) before reorganizations or defragmentation.

## MemFS v2 Layout and Strict Invariants

1. **Core memory (root `*.md`, excluding `MEMORY.md`):**
   - Loaded on every `boot` (`human.md`, `persona.md`, `workflow.md`, etc.).
   - Keep sharp, distilled, and within `maxCoreMemoryCharacters` (scaffold default `12,000` chars; Letta fallback `65,536` chars).
   - Refine existing principles in place instead of appending chronological logs. Never create a root `README.md` (use `README.markdown` if documentation is needed).
2. **Deferred memory (`decisions/`, `projects/`, `reference/`):**
   - Subject-specific, durable knowledge loaded on demand via `read`.
   - Every memory subdirectory **must** contain a `MEMORY.md` index file.
   - Respect `maxDepth` (default `2` — at most two directory levels, such as `projects/acme/notes.md`).
   - Stay within `maxFileCharacters` (scaffold default `8,000` chars; Letta fallback `20,000` chars) and any `fileCharacterLimits` glob overrides in `.memfs.config.json`.
   - Target `<= 10` entries per directory and `15–25` total content files.
3. **Strict frontmatter rules (enforced by `doctor` and `commit`):**
   - Every memory `.md` file **except `MEMORY.md`** must have YAML frontmatter with **exactly two keys**: `name` and `description` (both non-empty scalars). Do not add `read_only`, `tags`, `updated`, or other custom keys.
   - `MEMORY.md` files must **not** contain YAML frontmatter. Lead each `MEMORY.md` with a concise 1–2 sentence prose summary paragraph followed by the `<!-- MEMFS_INDEX_START -->` ... `<!-- MEMFS_INDEX_END -->` block managed by `auto_index: true`.
4. **Canonical skills (`skills/**`):**
   - Reserved for portable Agent Skills (`skills/<skill-name>/SKILL.md` plus optional `scripts/`, `references/`, `assets/`).
   - Exempt from MemFS frontmatter rules, character budgets, depth limits, and `MEMORY.md` indexing. Read with `read` and publish updates atomically with `commit`.
5. **Protected paths and limits:**
   - Never write `.git/**`, `.github/workflows/**`, binary/NUL-byte content, or files over `512 KiB`.
   - Never modify files matching `.memfs.config.json` `readOnlyFiles`.
   - Never modify or delete `.memfs.config.json` without explicit user approval and `allow_config_change: true`.

## Safe Write and Commit Protocol

Follow this sequence for every memory or skill mutation:

1. **Inspect current state:** Confirm the latest `headOid` (from `boot` or `read`) and read any target file before editing so existing content is preserved intentionally.
2. **Draft cohesive edits:** Prefer editing existing bullets in place over creating redundant files or duplicating facts across core and deferred memory. Never include secrets, tokens, private keys, or ephemeral session transcripts.
3. **Dry-run first:** Call `commit` with `dry_run: true`, a Conventional Commit headline (for example `docs(memory): record deployment checklist for acme`), and your `writes` / `deletions`.
4. **Verify diagnostics and diff:** Confirm `doctor.ok` is `true`, review any warnings, and inspect the unified diff (including auto-updated `MEMORY.md` blocks). Fix any errors before proceeding.
5. **Publish atomically:** Re-run `commit` with `dry_run: false` and `expectedHeadOid` set to the observed HEAD SHA. If GitHub returns `CONFLICT`, re-boot or re-read the affected files, reconcile cleanly, re-run `dry_run: true`, and retry.

## First-Time Initialization (`init`)

When `boot` reports an empty repository or missing MemFS v2 scaffolding:

1. Ask the user to confirm initializing their connected memory repository.
2. Call `init({ include_readme: true })` to create `.memfs.config.json`, `MEMORY.md`, `human.md`, `persona.md`, `workflow.md`, `decisions/MEMORY.md`, `projects/MEMORY.md`, `reference/MEMORY.md`, and `README.markdown`.
3. Call `boot` to confirm a clean baseline, then populate `human.md` / `workflow.md` via the safe commit protocol if the user shares initial preferences.

## Dreaming / Reflection (`lasting-trace-reflector`)

When the user asks to reflect or dream — or at the end of a substantial session that produced durable preferences, workflow corrections, or architectural decisions:

1. Delegate to the `lasting-trace-reflector` subagent (`invoke_subagent`) with a concise summary of the session's durable takeaways and any relevant `boot` / file context.
2. Review the subagent's structured proposal (`writes`, `deletions`, `commitMessage`, `rationale`).
3. Validate the edits in the main agent using `commit({ ..., dry_run: true })`.
4. If clean (and confirmed by the user when changes are broad), publish with `commit({ ..., dry_run: false, expectedHeadOid })`.

## Defragmentation (`tag_backup` + `lasting-trace-defrag`)

When `doctor` reports > 25 content files, core/file budget warnings, directories exceeding 10 entries, stale duplicates, or broken links — or when the user asks to defrag memory:

1. **Create a backup tag first:** Call `tag_backup()` to snapshot the current commit (`backup/YYYYMMDD-HHMMSS` UTC) before making structural edits.
2. **Run the specialist audit:** Delegate to the `lasting-trace-defrag` subagent to inspect the full memory tree (`list`, `doctor`, `read`) and return a concrete merge, trim, delete, and re-index plan.
3. **Preview and verify:** Apply the proposed `writes` and `deletions` with `commit({ ..., dry_run: true })` in the main agent. Confirm `doctor.ok === true`, zero broken links, and zero unintentional data loss.
4. **Publish:** Ask the user to approve large structural consolidations if destructive deletions are included, then commit with `dry_run: false` and `expectedHeadOid`.
