# Lasting Trace

Public open-source Antigravity Marketplace plugin and remote MCP service providing cross-org Letta MemFS v2 Git-backed memory and canonical skills across Antigravity Cloud, Desktop, CLI (`agy`), IDE extensions, and SSH.

- Website: <https://lastingtrace.dev>
- Contact / Security: `hello@lastingtrace.dev` (see [SECURITY.md](SECURITY.md))
- License: [Apache-2.0](LICENSE)

## Repository structure

- `.github/` — GitHub Actions workflows (`quality`, `gitleaks`, `osv-scanner`, `release-please`) and Dependabot config
- `.moon/` — Moon v2 workspace configuration
- `apps/` — Deployable applications (`apps/worker/` — Cloudflare Worker serving `https://mcp.lastingtrace.dev/mcp` and `https://lastingtrace.dev`)
- `packages/` — Shared libraries (`packages/memfs/` — pure TypeScript Letta MemFS v2 engine)
- `plugin/` — Clean Antigravity Marketplace plugin bundle (zero backend, build, or test files)
- `scripts/` — Zero-dependency strict plugin validator, contract tests, and deterministic ZIP packager
- `private/` — Gitignored local-only directory for sensitive outputs, audit evidence, and derived credentials (created locally on demand)

## Prerequisites

- **Bun `1.4.5`** (pinned via `packageManager` in `package.json`; enforces a 7-day dependency cooldown via `bunfig.toml`)
- **Go** (required by the local Gitleaks pre-commit hook)
- **pre-commit** (recommended installation: `uv tool install pre-commit`)

## Setup & local verification

Install locked dependencies:

```bash
bun install --frozen-lockfile
```

Run quality checks across all workspaces and validate/package the Antigravity plugin bundle:

```bash
bun run lint
bun run typecheck
bun run test
bun run build
bun run plugin:package
bun run cve:check
```

To validate or install the plugin locally with the Antigravity CLI (`agy`):

```bash
agy plugin validate --strict ./plugin
agy plugin install ./plugin
```

Or from a GitHub Release archive (`lasting-trace-plugin.zip`):

```bash
sha256sum -c lasting-trace-plugin.zip.sha256
unzip lasting-trace-plugin.zip
agy plugin validate --strict ./lasting-trace
agy plugin install ./lasting-trace
```

## Security hooks

Activate both `pre-commit` (Gitleaks staged secret scan) and `pre-push` (CVE Lite lockfile scan) hooks in every fresh clone or worktree:

```bash
pre-commit install --install-hooks
pre-commit run gitleaks
pre-commit run cve-lite --all-files --hook-stage pre-push
```

## CI & supply-chain controls

- **7-day dependency cooldown & grouped PRs:** Enforced in Bun (`[install] minimumReleaseAge = 604800` in `bunfig.toml`) and Dependabot (`cooldown: default-days: 7`, grouped `minor`/`patch` version updates per ecosystem with ungrouped major bumps, and auto-merge disabled in `.github/dependabot.yml` across `bun`, `github-actions`, and `pre-commit`).
- **Quality CI (`.github/workflows/quality.yml`):** Runs locked Bun install, Biome lint/format check, Moon `typecheck`, `test`, `build`, strict plugin validation, deterministic `lasting-trace-plugin.zip` packaging, and archive/checksum verification.
- **Gitleaks CI (`.github/workflows/gitleaks.yml`):** Scans full repository history using the SHA-256-verified open-source Gitleaks CLI binary (`v8.30.1`).
- **OSV-Scanner CI (`.github/workflows/osv-scanner.yml`):** Runs a weekly/default-branch inventory scan uploaded as SARIF to GitHub Code Scanning plus a blocking PR differential scan (`fail-on-vuln: true`).
- **Signed commits & releases:** `main` requires verified signed commits and passing status checks. Releases are managed by `release-please` (`0.0.0` unreleased baseline + `initial-version: "0.1.0"`, `versioning: "default"`, `bump-minor-pre-major: true`, `always-update: true`) with serialized concurrency, a stale-head guard, SSH re-signing of release PR commits, and automated attachment of `lasting-trace-plugin.zip` + `lasting-trace-plugin.zip.sha256` from the exact release tag. Merging a release PR is always a manual maintainer decision.

## Secrets & environment placeholders

Never commit credentials. Copy `.env.example` to `.env` (gitignored) for local runtime configuration when working on `apps/worker/`.

Repository Actions secrets (project-scoped):

- `RELEASE_PLEASE` — Fine-grained PAT scoped strictly to `lasting-trace/lasting-trace` (`Contents: RW`, `Issues: RW`, `Pull requests: RW`, `Metadata: RO`)
- `GIT_SIGNING_KEY` — Dedicated SSH private signing key for re-signing `release-please` PR commits
