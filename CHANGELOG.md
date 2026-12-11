# Changelog

## 0.1.0 (2026-12-11)


### Features

* **memfs:** implement pure TypeScript Letta MemFS v2 engine ([c7e14a8](https://github.com/lasting-trace/lasting-trace/commit/c7e14a828159439b492afa1b9b8a7610ac64f231))
* **memfs:** implement pure TypeScript Letta MemFS v2 engine ([ed5b17a](https://github.com/lasting-trace/lasting-trace/commit/ed5b17a67525f69a4c7ccf43183f6efaaf022d52)), closes [#5](https://github.com/lasting-trace/lasting-trace/issues/5)
* **plugin:** add Antigravity Marketplace plugin bundle, validator, and release zip packaging ([ea6d53f](https://github.com/lasting-trace/lasting-trace/commit/ea6d53f3eff649cd8417a74fc1d7698a0ac56101))
* **plugin:** add Antigravity Marketplace plugin bundle, validator, and release zip packaging ([a567c72](https://github.com/lasting-trace/lasting-trace/commit/a567c7254fe3f5c3f348d86d4ca21923a18425ce)), closes [#20](https://github.com/lasting-trace/lasting-trace/issues/20)
* **worker:** add AES-GCM token crypto, KV store, and GitHub App client ([c4e0d91](https://github.com/lasting-trace/lasting-trace/commit/c4e0d91749e74262d241326eca6e0becdf18fbda)), closes [#10](https://github.com/lasting-trace/lasting-trace/issues/10)
* **worker:** add OAuth 2.1 provider, consent/repo picker UI, and static pages ([42ac2c0](https://github.com/lasting-trace/lasting-trace/commit/42ac2c0b3b5e89978b9351f29525a8925d971d8d))
* **worker:** implement Streamable HTTP /mcp server and all 8 MemFS v2 tools ([ef9623f](https://github.com/lasting-trace/lasting-trace/commit/ef9623f2231109d92fdf3dfb300d7bf395ebdcc9))
* **worker:** implement Streamable HTTP /mcp server and all 8 MemFS v2 tools ([a71abc2](https://github.com/lasting-trace/lasting-trace/commit/a71abc2ef756b2b23079b2cccd6bc7d28905f80a))


### Bug Fixes

* **memfs:** address Codex review findings (linear NFA regex, collisions, diffs, links, null-proto) ([ea76990](https://github.com/lasting-trace/lasting-trace/commit/ea769909027c5d94378f2d7080ca7ace0a34d3b8))
* **memfs:** address Codex round-2 findings (linear NFA globs, regex escapes, link titles, Unicode offsets) ([10e0e87](https://github.com/lasting-trace/lasting-trace/commit/10e0e87f150e847be8edd7675c6dd927cf4bc842))
* **memfs:** address Codex round-3 findings (relative links, final sigma, nested .git) ([eb2a1ce](https://github.com/lasting-trace/lasting-trace/commit/eb2a1ce3f1547eab1b04b7f749a85b463459db86))
* **memfs:** address Codex round-4 findings (code spans, frontmatter proto, Unicode \s, diff EOF LF) ([b7e4eb9](https://github.com/lasting-trace/lasting-trace/commit/b7e4eb97310276427521651d8bcd5763dd681024))
* **memfs:** emit Git diff mode headers for empty-file creation and deletion ([57b6faf](https://github.com/lasting-trace/lasting-trace/commit/57b6faf52e595ded656daf292cf5273078496949))
* **worker:** address PR [#12](https://github.com/lasting-trace/lasting-trace/issues/12) review findings on CSP, offline_access, truncation, refresh coalescing, and purge cursor ([60b1ab7](https://github.com/lasting-trace/lasting-trace/commit/60b1ab77a4deeb7839f83074c47f838d4517f72e))
* **worker:** address PR [#14](https://github.com/lasting-trace/lasting-trace/issues/14) review findings and Biome lint ([03fd1aa](https://github.com/lasting-trace/lasting-trace/commit/03fd1aafaa17fe6a6e08a3cea4f3b4ff940649b8))
* **worker:** always offer offline_access on OAuth consent for refresh tokens ([5fb5701](https://github.com/lasting-trace/lasting-trace/commit/5fb57017fb9bee572bc210506571b45548f004d7))
* **worker:** always offer offline_access on OAuth consent for refresh tokens ([db9d433](https://github.com/lasting-trace/lasting-trace/commit/db9d433a4d272c64ebb773ee6284a745560e0127)), closes [#25](https://github.com/lasting-trace/lasting-trace/issues/25)
* **worker:** coalesce full token read/decrypt/refresh lifecycle and guard KV deletion ([7f2d4cf](https://github.com/lasting-trace/lasting-trace/commit/7f2d4cf1bde88c6521f108ab45cd30550d586605))
* **worker:** isolate memory and skill snapshots and enforce 6 MiB non-skill cap ([3256f24](https://github.com/lasting-trace/lasting-trace/commit/3256f246e282b4c8a602cd73a5a87fd37fdbe0fc))
* **worker:** preserve complete path inventory and prefix scoping in list and search ([2731498](https://github.com/lasting-trace/lasting-trace/commit/2731498cc98998604719632149983b5b0b387017))
* **worker:** reject NUL-byte binary content in text commit writes ([aaaa39b](https://github.com/lasting-trace/lasting-trace/commit/aaaa39b915165879c79b5391bce2a8b2bbe689bd))
