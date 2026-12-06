# Lasting Trace Memory Rules

The **Lasting Trace** MCP server (`memory`, namespaced `lasting-trace_memory`) connects this session to the user's private Letta MemFS v2 GitHub memory repository. Follow these rules in every session while the plugin is enabled:

1. **Boot once at session start:** Before answering repository-, workflow-, or preference-sensitive questions in a new conversation, call `boot` once to load core memory (`*.md`), `MEMORY.md`, and the deferred-memory routing table. If the repository is uninitialized or empty, offer to initialize it with `init`.
2. **Progressive disclosure:** Do not bulk-read deferred files at startup. Open specific notes under `decisions/`, `projects/`, `reference/`, or `skills/` on demand via `read`, or locate them with `search` / `list` only when relevant to the active task.
3. **Preview every write before committing:** Always run `commit` with `dry_run: true` first, verify that `doctor` reports zero errors, and review the unified diff before publishing a live signed commit (`dry_run: false`). Pass `expectedHeadOid` from the latest `boot`, `read`, or `commit` result to prevent silent overwrites.
4. **Uphold MemFS v2 invariants:**
   - Root `*.md` files (excluding `MEMORY.md`) are core memory loaded on every boot; keep them concise and within `maxCoreMemoryCharacters`. Never create a root `README.md` (use `README.markdown` if needed).
   - Every memory `.md` file except `MEMORY.md` must have YAML frontmatter containing **only** `name` and `description` (both non-empty). `MEMORY.md` files must **not** contain YAML frontmatter.
   - `skills/**` holds canonical Agent Skills and is exempt from memory budgets and `MEMORY.md` indexing.
   - Respect `.memfs.config.json` `readOnlyFiles`, and never modify or delete `.memfs.config.json` without explicit user approval (`allow_config_change: true`).
5. **Protect privacy and portability:** Never store secrets, tokens, private keys, credentials, or ephemeral conversation transcripts in memory. Keep notes distilled and portable across workspaces.
6. **Use `/lasting-trace` for full workflows:** Load the `lasting-trace` skill when authoring new memory structures, updating canonical `skills/**`, reflecting via `lasting-trace-reflector`, or defragmenting via `tag_backup` + `lasting-trace-defrag`.
