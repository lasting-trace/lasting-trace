import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import {
  LASTING_TRACE_SCOPE_OFFLINE,
  LASTING_TRACE_SCOPE_READ,
  LASTING_TRACE_SCOPE_WRITE,
} from "./env.ts";
import type { AccessibleRepo } from "./github.ts";

/**
 * CSP for interactive OAuth forms (`/authorize`, `/select-repo`).
 * Omits `form-action` because Chromium enforces `form-action` across the entire
 * cross-origin 302 redirect chain of a form POST (GitHub OAuth, SAML IdPs, and
 * client callback redirects), while `default-src 'none'`, `base-uri 'none'`, and
 * `frame-ancestors 'none'` still block scripts, framing, and external loads.
 */
export const OAUTH_FORM_HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'" as const;

export const SECURITY_HTML_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const SCOPE_LABELS: Readonly<
  Record<string, { readonly title: string; readonly summary: string }>
> = {
  [LASTING_TRACE_SCOPE_READ]: {
    title: "Read memory & skills",
    summary:
      "Boot your memory index, read Markdown memory files and skills, search, and run MemFS diagnostics.",
  },
  [LASTING_TRACE_SCOPE_WRITE]: {
    title: "Commit memory updates",
    summary:
      "Create verified Git commits, initialize empty memory repositories, and create backup tags.",
  },
  [LASTING_TRACE_SCOPE_OFFLINE]: {
    title: "Stay connected (refresh tokens)",
    summary:
      "Keep your MCP session active across conversations without prompting on every hour.",
  },
};

const MEMORY_STRATA_LOGO_SVG = `<svg width="36" height="36" viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <rect width="36" height="36" rx="10" fill="#0F172A"/>
  <path d="M9 12.5L18 8L27 12.5L18 17L9 12.5Z" fill="#38BDF8"/>
  <path d="M9 18L18 22.5L27 18" stroke="#94A3B8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M9 23.5L18 28L27 23.5" stroke="#E2E8F0" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const BASE_STYLES = `
:root {
  color-scheme: light;
  --bg: #F8FAFC;
  --surface: #FFFFFF;
  --ink: #0F172A;
  --muted: #475569;
  --border: #E2E8F0;
  --accent: #0F172A;
  --accent-hover: #1E293B;
  --sky: #0284C7;
  --warn-bg: #FEF3C7;
  --warn-border: #F59E0B;
  --warn-ink: #92400E;
  --err-bg: #FEE2E2;
  --err-border: #EF4444;
  --err-ink: #991B1B;
  --ok-bg: #E0F2FE;
  --ok-ink: #075985;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  background: var(--bg);
  color: var(--ink);
  line-height: 1.55;
  padding: 2rem 1rem 3rem;
}
main {
  max-width: 680px;
  margin: 0 auto;
}
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 2rem;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.06);
}
header.brand {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  margin-bottom: 1.25rem;
}
header.brand strong {
  font-size: 1.15rem;
  letter-spacing: -0.01em;
}
header.brand span {
  display: block;
  font-size: 0.85rem;
  color: var(--muted);
}
h1 {
  font-size: 1.5rem;
  line-height: 1.25;
  margin: 0 0 0.75rem;
  letter-spacing: -0.02em;
}
h2 {
  font-size: 1.1rem;
  margin: 1.5rem 0 0.5rem;
}
p { margin: 0.5rem 0 1rem; color: var(--muted); }
p strong, li strong { color: var(--ink); }
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.9em;
  background: #F1F5F9;
  color: var(--ink);
  padding: 0.15em 0.4em;
  border-radius: 5px;
}
ul, ol { padding-left: 1.25rem; color: var(--muted); }
li { margin: 0.4rem 0; }
.badge {
  display: inline-block;
  font-size: 0.75rem;
  font-weight: 600;
  padding: 0.2rem 0.55rem;
  border-radius: 999px;
  background: var(--ok-bg);
  color: var(--ok-ink);
}
.badge-muted {
  background: #F1F5F9;
  color: var(--muted);
}
.callout {
  border-radius: 10px;
  padding: 0.9rem 1rem;
  margin: 1rem 0;
  font-size: 0.92rem;
}
.callout-warn {
  background: var(--warn-bg);
  border: 1px solid var(--warn-border);
  color: var(--warn-ink);
}
.callout-err {
  background: var(--err-bg);
  border: 1px solid var(--err-border);
  color: var(--err-ink);
}
.callout-info {
  background: #F1F5F9;
  border: 1px solid var(--border);
  color: var(--ink);
}
.option-list {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  margin: 1rem 0 1.25rem;
}
label.option {
  display: flex;
  align-items: flex-start;
  gap: 0.75rem;
  padding: 0.85rem 1rem;
  border: 1px solid var(--border);
  border-radius: 10px;
  cursor: pointer;
}
label.option:hover {
  border-color: #94A3B8;
}
label.option input {
  margin-top: 0.22rem;
}
label.option .opt-title {
  display: block;
  font-weight: 600;
  color: var(--ink);
}
label.option .opt-desc {
  display: block;
  font-size: 0.88rem;
  color: var(--muted);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin-top: 1.5rem;
}
button, a.btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font: inherit;
  font-weight: 600;
  font-size: 0.95rem;
  padding: 0.65rem 1.15rem;
  border-radius: 9px;
  border: 1px solid transparent;
  cursor: pointer;
  text-decoration: none;
}
.btn-primary {
  background: var(--accent);
  color: #FFFFFF;
}
.btn-primary:hover {
  background: var(--accent-hover);
}
.btn-secondary {
  background: #FFFFFF;
  color: var(--ink);
  border-color: var(--border);
}
.btn-secondary:hover {
  background: #F8FAFC;
  border-color: #94A3B8;
}
.btn-danger {
  background: #FFFFFF;
  color: #B91C1C;
  border-color: #FECACA;
}
.btn-danger:hover {
  background: #FEF2F2;
}
a { color: var(--sky); }
footer {
  margin-top: 1.5rem;
  text-align: center;
  font-size: 0.85rem;
  color: var(--muted);
}
footer a {
  color: var(--muted);
  margin: 0 0.5rem;
}
.meta-grid {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 0.35rem 1rem;
  margin: 0.75rem 0 1.25rem;
  font-size: 0.9rem;
}
.meta-grid dt { color: var(--muted); font-weight: 500; }
.meta-grid dd { margin: 0; color: var(--ink); word-break: break-word; }
`;

/**
 * Escape untrusted text before inserting into HTML text nodes or double-quoted attributes.
 */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

/**
 * Apply strict security headers for HTML responses without discarding existing `Set-Cookie` headers.
 */
export function applySecurityHtmlHeaders(
  headers: Headers,
  options?: {
    readonly cacheControl?: string;
    readonly allowFormRedirect?: boolean;
  },
): Headers {
  for (const [key, value] of Object.entries(SECURITY_HTML_HEADERS)) {
    headers.set(key, value);
  }
  if (options?.allowFormRedirect === true) {
    headers.set("Content-Security-Policy", OAUTH_FORM_HTML_CSP);
  }
  if (options?.cacheControl !== undefined) {
    headers.set("Cache-Control", options.cacheControl);
  }
  return headers;
}

function renderShell(params: {
  readonly title: string;
  readonly subtitle: string;
  readonly bodyHtml: string;
  readonly siteOrigin: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(params.title)}</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <main>
    <div class="card">
      <header class="brand">
        ${MEMORY_STRATA_LOGO_SVG}
        <div>
          <strong>Lasting Trace</strong>
          <span>${escapeHtml(params.subtitle)}</span>
        </div>
      </header>
      ${params.bodyHtml}
    </div>
    <footer>
      <a href="${escapeHtml(params.siteOrigin)}/">Home</a>
      <a href="${escapeHtml(params.siteOrigin)}/privacy">Privacy</a>
      <a href="${escapeHtml(params.siteOrigin)}/terms">Terms</a>
      <a href="https://github.com/lasting-trace/lasting-trace" target="_blank" rel="noopener noreferrer">GitHub</a>
    </footer>
  </main>
</body>
</html>`;
}

export interface StaticPageOptions {
  readonly mcpOrigin: string;
  readonly siteOrigin: string;
  readonly githubAppSlug?: string;
}

export function renderLandingPage(options: StaticPageOptions): string {
  const mcpUrl = `${options.mcpOrigin}/mcp`;
  const appSlug = options.githubAppSlug ?? "lasting-trace";
  const installUrl = `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new`;
  const bodyHtml = `
    <h1>Git-backed memory for every AI workspace</h1>
    <p>Lasting Trace gives Antigravity and MCP-compatible agents persistent, auditable MemFS v2 memory and portable skills stored directly in <strong>your own private GitHub repository</strong>.</p>
    <div class="callout callout-info">
      <strong>Remote MCP endpoint:</strong> <code>${escapeHtml(mcpUrl)}</code>
    </div>
    <h2>How it works</h2>
    <ul>
      <li><strong>Zero server-side memory storage:</strong> Lasting Trace never persists your Markdown notes or skills. Reads and verified Git commits flow directly between your MCP session and GitHub.</li>
      <li><strong>Least-privilege GitHub App:</strong> Grant access to a single private <code>agent-memory</code> repository with <code>Contents: Read &amp; Write</code> and <code>Metadata: Read-only</code>.</li>
      <li><strong>OAuth 2.1 + PKCE:</strong> Supports MCP <code>2026-07-28</code>, Client ID Metadata Documents (CIMD), and Antigravity Cloud, Desktop, CLI, and IDE clients.</li>
    </ul>
    <div class="actions">
      <a class="btn btn-primary" href="${escapeHtml(installUrl)}" target="_blank" rel="noopener noreferrer">Install Lasting Trace GitHub App</a>
      <a class="btn btn-secondary" href="https://github.com/lasting-trace/lasting-trace" target="_blank" rel="noopener noreferrer">View source on GitHub</a>
    </div>`;

  return renderShell({
    title: "Lasting Trace — Git-Backed Agent Memory",
    subtitle: "MemFS v2 over MCP",
    bodyHtml,
    siteOrigin: options.siteOrigin,
  });
}

export function renderPrivacyPage(options: StaticPageOptions): string {
  const bodyHtml = `
    <h1>Privacy Policy</h1>
    <p>Effective date: December 2026. This policy applies to <code>${escapeHtml(options.siteOrigin)}</code> and the Lasting Trace MCP service at <code>${escapeHtml(options.mcpOrigin)}</code>.</p>
    <h2>1. Zero server-side memory storage</h2>
    <p>Lasting Trace does not store, index, or train on your memory files, notes, or skills. Every memory read and commit is executed on demand against the single GitHub repository you select during sign-in.</p>
    <h2>2. Data temporarily stored to operate OAuth</h2>
    <ul>
      <li><strong>Encrypted GitHub credentials:</strong> Your GitHub App user-to-server access and refresh tokens are encrypted at rest with AES-256-GCM in Cloudflare KV and bound to your GitHub user ID and selected repository.</li>
      <li><strong>OAuth 2.1 grants and short-lived transactions:</strong> OAuth client metadata, hashed access/refresh tokens, and 10-minute sign-in transaction records are stored in Cloudflare KV and automatically expire via TTL.</li>
      <li><strong>Operational metadata:</strong> Standard Cloudflare edge request metadata (status codes, latency, rate-limit counters) is processed to protect service reliability.</li>
    </ul>
    <h2>3. GitHub App permissions</h2>
    <p>Lasting Trace requests only <code>Contents: Read &amp; Write</code> and <code>Metadata: Read-only</code> on the repository you explicitly authorize. Lasting Trace never requests GitHub Actions <code>Workflows</code> permissions and refuses to modify <code>.github/workflows/**</code>.</p>
    <h2>4. Revocation and deletion</h2>
    <p>You can revoke Lasting Trace at any time by removing the Lasting Trace GitHub App installation or revoking OAuth authorization in your GitHub account settings. Revoked GitHub tokens invalidate associated MCP grants on the next refresh.</p>
    <h2>5. Contact</h2>
    <p>Privacy questions or deletion requests: <a href="mailto:hello@lastingtrace.dev">hello@lastingtrace.dev</a>.</p>`;

  return renderShell({
    title: "Privacy Policy — Lasting Trace",
    subtitle: "Privacy & data handling",
    bodyHtml,
    siteOrigin: options.siteOrigin,
  });
}

export function renderTermsPage(options: StaticPageOptions): string {
  const bodyHtml = `
    <h1>Terms of Service</h1>
    <p>Effective date: December 2026. By connecting a client to <code>${escapeHtml(options.mcpOrigin)}</code> or using <code>${escapeHtml(options.siteOrigin)}</code>, you agree to these terms.</p>
    <h2>1. Open-source software and hosted service</h2>
    <p>The Lasting Trace codebase is licensed under the Apache License, Version 2.0. The hosted Cloudflare Worker at <code>${escapeHtml(options.mcpOrigin)}</code> is provided as a convenience bridge between MCP clients and your GitHub repository.</p>
    <h2>2. Your repository and content</h2>
    <p>You retain full ownership and responsibility for all content stored in your GitHub repository. You must only connect repositories you are authorized to access and comply with GitHub's Terms of Service.</p>
    <h2>3. Acceptable use</h2>
    <p>You agree not to abuse rate limits, probe or interfere with the service, store malware, or use Lasting Trace to violate applicable law.</p>
    <h2>4. No warranty and limitation of liability</h2>
    <p>The service is provided &ldquo;AS IS&rdquo; without warranties of any kind. To the maximum extent permitted by law, Lasting Trace maintainers are not liable for indirect, incidental, or consequential damages, or for data loss in external repositories.</p>
    <h2>5. Contact</h2>
    <p>Questions: <a href="mailto:hello@lastingtrace.dev">hello@lastingtrace.dev</a>.</p>`;

  return renderShell({
    title: "Terms of Service — Lasting Trace",
    subtitle: "Terms of service",
    bodyHtml,
    siteOrigin: options.siteOrigin,
  });
}

export interface RenderConsentPageOptions {
  readonly details: ConsentDescription;
  readonly handle: string;
  readonly offeredScopes: readonly string[];
  readonly selectedScopes: readonly string[];
  readonly siteOrigin: string;
  readonly errorMessage?: string;
}

export function renderConsentPage(options: RenderConsentPageOptions): string {
  const { details } = options;
  const selectedSet = new Set(options.selectedScopes);
  const safeName = escapeHtml(details.clientName);
  const safeRedirectHost = escapeHtml(details.redirectHost);
  const safeRedirectUri = escapeHtml(details.redirectUri);

  const clientVerificationHtml = details.clientDomain
    ? `<span class="badge">Verified domain: ${escapeHtml(details.clientDomain)}</span>`
    : `<span class="badge badge-muted">Unverified dynamic registration</span>`;

  const loopbackWarningHtml = details.redirectIsLoopback
    ? `<div class="callout callout-warn">
        <strong>Local application redirect:</strong> Authorization will be sent to <code>${safeRedirectHost}</code> on your device. Continue only if you just started signing in from an app running on your computer.
      </div>`
    : "";

  const errorBannerHtml = options.errorMessage
    ? `<div class="callout callout-err" role="alert">${escapeHtml(options.errorMessage)}</div>`
    : "";

  const scopesHtml = options.offeredScopes
    .map((scope) => {
      const meta = SCOPE_LABELS[scope] ?? {
        title: scope,
        summary: `Grant OAuth scope ${scope}.`,
      };
      const checkedAttr = selectedSet.has(scope) ? " checked" : "";
      return `<label class="option">
        <input type="checkbox" name="scope" value="${escapeHtml(scope)}"${checkedAttr}>
        <span>
          <span class="opt-title">${escapeHtml(meta.title)} <code>${escapeHtml(scope)}</code></span>
          <span class="opt-desc">${escapeHtml(meta.summary)}</span>
        </span>
      </label>`;
    })
    .join("\n");

  const bodyHtml = `
    <h1>Authorize ${safeName}</h1>
    <p>${clientVerificationHtml}</p>
    <p><strong>${safeName}</strong> is requesting access to your Lasting Trace Git-backed memory service. On the next step, you will sign in with GitHub and choose which single memory repository to connect.</p>
    <dl class="meta-grid">
      <dt>Redirect host</dt>
      <dd><code>${safeRedirectHost}</code></dd>
      <dt>Callback URL</dt>
      <dd><code>${safeRedirectUri}</code></dd>
    </dl>
    ${loopbackWarningHtml}
    ${errorBannerHtml}
    <form method="post" action="/authorize">
      <input type="hidden" name="handle" value="${escapeHtml(options.handle)}">
      <h2>Permissions</h2>
      <div class="option-list">
        ${scopesHtml}
      </div>
      <div class="actions">
        <button type="submit" name="decision" value="approve" class="btn-primary">Continue with GitHub</button>
        <button type="submit" name="decision" value="deny" class="btn-danger">Deny</button>
      </div>
    </form>`;

  return renderShell({
    title: `Authorize ${details.clientName} — Lasting Trace`,
    subtitle: "OAuth 2.1 authorization",
    bodyHtml,
    siteOrigin: options.siteOrigin,
  });
}

export interface RenderRepoPickerPageOptions {
  readonly githubLogin: string;
  readonly githubAppSlug: string;
  readonly githubOrigin: string;
  readonly siteOrigin: string;
  readonly handle: string;
  readonly repositories: readonly AccessibleRepo[];
  readonly readOnlyRepoCount: number;
  readonly truncated: boolean;
  readonly errorMessage?: string;
}

export function renderRepoPickerPage(
  options: RenderRepoPickerPageOptions,
): string {
  const safeLogin = escapeHtml(options.githubLogin);
  const createRepoUrl = `${options.githubOrigin}/new?name=agent-memory&visibility=private`;
  const installAppUrl = `${options.githubOrigin}/apps/${encodeURIComponent(options.githubAppSlug)}/installations/new`;

  const errorBannerHtml = options.errorMessage
    ? `<div class="callout callout-err" role="alert">${escapeHtml(options.errorMessage)}</div>`
    : "";

  let contentHtml: string;
  if (options.repositories.length === 0) {
    const readOnlyNote =
      options.readOnlyRepoCount > 0
        ? `<div class="callout callout-warn">
            Found ${options.readOnlyRepoCount} repository installation${options.readOnlyRepoCount === 1 ? "" : "s"}, but none grant read/write <code>Contents</code> access to Lasting Trace. Update the Lasting Trace GitHub App permissions and refresh below.
          </div>`
        : "";

    contentHtml = `
      <h1>Connect your memory repository</h1>
      <p>Signed in as <strong>@${safeLogin}</strong>. No writable repository is currently connected to the Lasting Trace GitHub App.</p>
      ${readOnlyNote}
      ${errorBannerHtml}
      <ol>
        <li>
          <strong>Create a private memory repository</strong> (recommended name: <code>agent-memory</code>):
          <br><a href="${escapeHtml(createRepoUrl)}" target="_blank" rel="noopener noreferrer">Create private <code>agent-memory</code> on GitHub &rarr;</a>
        </li>
        <li>
          <strong>Install the Lasting Trace GitHub App</strong> and choose <em>Only select repositories</em> &rarr; select your memory repository:
          <br><a href="${escapeHtml(installAppUrl)}" target="_blank" rel="noopener noreferrer">Install Lasting Trace GitHub App on GitHub &rarr;</a>
        </li>
      </ol>
      <form method="post" action="/select-repo">
        <input type="hidden" name="handle" value="${escapeHtml(options.handle)}">
        <div class="actions">
          <button type="submit" name="action" value="refresh" class="btn-primary">Refresh repository list</button>
          <button type="submit" name="action" value="cancel" class="btn-danger">Cancel</button>
        </div>
      </form>`;
  } else {
    const defaultRepo =
      options.repositories.find(
        (repo) => repo.name.toLowerCase() === "agent-memory",
      ) ?? options.repositories[0];

    const reposHtml = options.repositories
      .map((repo) => {
        const checkedAttr =
          defaultRepo !== undefined && repo.fullName === defaultRepo.fullName
            ? " checked"
            : "";
        const visibility = repo.private ? "Private" : "Public";
        return `<label class="option">
          <input type="radio" name="repo" value="${escapeHtml(repo.fullName)}"${checkedAttr}>
          <span>
            <span class="opt-title">${escapeHtml(repo.fullName)} <span class="badge badge-muted">${visibility}</span></span>
            <span class="opt-desc">Default branch: <code>${escapeHtml(repo.defaultBranch)}</code></span>
          </span>
        </label>`;
      })
      .join("\n");

    const truncatedNote = options.truncated
      ? `<div class="callout callout-info">Only the first batch of accessible repositories is displayed. Restrict the Lasting Trace GitHub App installation to your single memory repository for best security.</div>`
      : "";

    contentHtml = `
      <h1>Select a memory repository</h1>
      <p>Signed in as <strong>@${safeLogin}</strong>. Choose the single GitHub repository to bind to this MCP session.</p>
      ${truncatedNote}
      ${errorBannerHtml}
      <form method="post" action="/select-repo">
        <input type="hidden" name="handle" value="${escapeHtml(options.handle)}">
        <div class="option-list">
          ${reposHtml}
        </div>
        <div class="actions">
          <button type="submit" name="action" value="select" class="btn-primary">Connect repository</button>
          <button type="submit" name="action" value="refresh" class="btn-secondary">Refresh list</button>
          <button type="submit" name="action" value="cancel" class="btn-danger">Cancel</button>
        </div>
      </form>
      <p style="margin-top: 1.25rem; font-size: 0.9rem;">
        Don&apos;t see your repository? <a href="${escapeHtml(installAppUrl)}" target="_blank" rel="noopener noreferrer">Configure Lasting Trace GitHub App installations &rarr;</a> then click <strong>Refresh list</strong>.
      </p>`;
  }

  return renderShell({
    title: "Select Memory Repository — Lasting Trace",
    subtitle: "Repository selection",
    bodyHtml: contentHtml,
    siteOrigin: options.siteOrigin,
  });
}

export function renderErrorPage(params: {
  readonly title: string;
  readonly message: string;
  readonly siteOrigin: string;
  readonly hint?: string;
}): string {
  const hintHtml = params.hint ? `<p>${escapeHtml(params.hint)}</p>` : "";
  const bodyHtml = `
    <h1>${escapeHtml(params.title)}</h1>
    <div class="callout callout-err" role="alert">${escapeHtml(params.message)}</div>
    ${hintHtml}
    <p>Close this tab and restart authorization from your MCP client.</p>`;

  return renderShell({
    title: `${params.title} — Lasting Trace`,
    subtitle: "Authorization error",
    bodyHtml,
    siteOrigin: params.siteOrigin,
  });
}
