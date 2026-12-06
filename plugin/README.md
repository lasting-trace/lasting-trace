# Lasting Trace

Persistent, Git-backed **Letta MemFS v2** memory and portable canonical skills for Antigravity, stored directly in **your own private GitHub repository** over zero-storage remote MCP.

Works identically across Antigravity App, Remote Agents, Antigravity CLI (`agy`), IDE extensions, and SSH sessions — with no local daemon, no local shell hooks, and no server-side memory database.

## Prerequisites & Setup

1. **Create a private memory repository** on GitHub (recommended name: `agent-memory`).
2. **Install Lasting Trace** from the Antigravity Marketplace (or locally with `agy plugin install`).
3. **Complete browser OAuth 2.1 sign-in** when the `memory` MCP server connects:
   - Install the **Lasting Trace GitHub App** using _Only select repositories_ and choose your single private memory repository (`Contents: Read & Write`, `Metadata: Read-only`).
   - Pick that repository in the Lasting Trace repository selector.
4. **Initialize an empty repository (first time only):** ask Antigravity to run `init` to scaffold `.memfs.config.json`, `MEMORY.md`, `human.md`, `persona.md`, `workflow.md`, and the `decisions/`, `projects/`, and `reference/` directories.

## Included Components

### Remote MCP Server (`memory` -> `https://mcp.lastingtrace.dev/mcp`)

Authenticates automatically via OAuth 2.1 + PKCE (Client ID Metadata Documents on local surfaces and Dynamic Client Registration on Remote Agents). At runtime Antigravity namespaces the server as `lasting-trace_memory`.

| Tool         | Loading | Mode  | Purpose                                                                                                                     |
| ------------ | ------- | ----- | --------------------------------------------------------------------------------------------------------------------------- |
| `boot`       | Eager   | Read  | Load core memory (`*.md`), `MEMORY.md`, deferred directory manifest, and health summary (excludes `skills/**`)              |
| `read`       | Eager   | Read  | Read a single memory file, index, `.memfs.config.json`, or `skills/**` file in one GitHub call                              |
| `commit`     | Eager   | Write | Validate, preview (`dry_run: true`), and publish atomic GitHub-verified signed commits with auto-synced `MEMORY.md` indexes |
| `search`     | Lazy    | Read  | Literal or linear-time ReDoS-safe regex search across memory files and optional `skills/**`                                 |
| `list`       | Lazy    | Read  | Inventory repository paths with MemFS v2 classification, sizes, depth, and descriptions                                     |
| `doctor`     | Lazy    | Read  | Audit frontmatter, character budgets, depth limits, indexes, broken links, and `.memfs.config.json` schema                  |
| `init`       | Lazy    | Write | Scaffold a clean MemFS v2 layout on an empty or uninitialized repository without overwriting existing memory files          |
| `tag_backup` | Lazy    | Write | Create a `backup/YYYYMMDD-HHMMSS` (or custom) Git tag before defragmentation or major reorganizations                       |

### Always-On Rule (`rules/AGENTS.md`)

Automatically instructs Antigravity to boot your memory once per conversation, progressively read deferred files only when needed, preview every write with `commit(dry_run=true)`, and uphold MemFS v2 invariants without relying on local shell hooks.

### On-Demand Skill (`/lasting-trace`)

Provides the full MemFS v2 authoring standard, safe commit protocol, canonical `skills/**` parity workflow, dreaming/reflection cadence, and backup-first defragmentation checklist.

### Specialist Subagents (`agents/`)

- **`lasting-trace-reflector`** — Read-only reflection subagent that distills durable learnings from a session and returns a structured edit proposal for the main agent to preview and commit.
- **`lasting-trace-defrag`** — Read-only audit and reorganization subagent that inspects MemFS v2 health and proposes a concrete merge, trim, and re-index plan for the main agent to preview after running `tag_backup`.

## Security & Privacy

- **Zero server-side memory storage:** Lasting Trace never stores, indexes, or trains on your Markdown notes or skills.
- **Least-privilege single-repository access:** The Lasting Trace GitHub App requests only `Contents: Read & Write` and `Metadata: Read-only`, never requests GitHub Actions `Workflows`, and refuses edits to `.github/workflows/**` or `.git/**`.
- **Encrypted OAuth token storage:** GitHub user-to-server tokens are encrypted at rest with AES-256-GCM bound to your GitHub user ID and selected repository, with automatic TTL expiration.
- **Verified signed commits:** Every write is published through GitHub's GraphQL `createCommitOnBranch` API with optimistic concurrency (`expectedHeadOid`).

## Links

- Website: <https://lastingtrace.dev>
- Privacy Policy: <https://lastingtrace.dev/privacy>
- Terms of Service: <https://lastingtrace.dev/terms>
- Source Code & Issues: <https://github.com/lasting-trace/lasting-trace>
- Contact & Security: `hello@lastingtrace.dev`
