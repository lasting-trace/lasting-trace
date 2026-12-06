# Security Policy

## Reporting a Vulnerability

Please **do not** open public GitHub issues for suspected security vulnerabilities in `lasting-trace/lasting-trace`.

Report vulnerabilities privately through one of these channels:

1. **GitHub Private Vulnerability Reporting** on [`lasting-trace/lasting-trace`](https://github.com/lasting-trace/lasting-trace/security/advisories/new) (preferred).
2. **Email:** `hello@lastingtrace.dev` with reproduction steps, affected component (`packages/memfs`, `apps/worker`, or `plugin`), and impact assessment.

## Scope & Dependency Hygiene

- Dependency updates enforce a 7-day minimum release age in both Bun (`bunfig.toml`) and Dependabot (`.github/dependabot.yml`).
- Local pre-commit/pre-push hooks (`gitleaks`, `cve-lite`) and CI workflows (`gitleaks`, `OSV-Scanner`) scan commits and lockfiles continuously.
- Security patches are triaged weekly by the repository maintainer (`kaaloo`); high/critical advisories are prioritized ahead of routine updates.
