import { describe, expect, it } from "bun:test";
import type { OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import {
  ANTIGRAVITY_CLOUD_CALLBACK,
  bytesToBase64,
  createWorkerApp,
  GitHubClient,
  type KVNamespaceLike,
  type KVNamespaceListOptions,
  type KVNamespaceListResult,
  type KVNamespacePutOptions,
  type OAuthGrantProps,
  sha256Base64Url,
  type WorkerEnv,
} from "./index.ts";

const MCP_ORIGIN = "https://mcp.lastingtrace.dev";
const SITE_ORIGIN = "https://lastingtrace.dev";
const GITHUB_API_ORIGIN = "https://api.github.test";
const GITHUB_ORIGIN = "https://github.test";

interface StoredKvEntry {
  readonly value: string;
  readonly metadata?: unknown;
  readonly expiration?: number;
}

class TestKv implements KVNamespaceLike {
  readonly data = new Map<string, StoredKvEntry>();
  getCount = 0;
  putCount = 0;
  deleteCount = 0;

  get(key: string, type?: "text"): Promise<string | null>;
  get(key: string, options: { readonly type: "text" }): Promise<string | null>;
  get<T = unknown>(key: string, type: "json"): Promise<T | null>;
  get<T = unknown>(
    key: string,
    options: { readonly type: "json" },
  ): Promise<T | null>;
  async get(
    key: string,
    options?: "text" | "json" | { readonly type: "text" | "json" },
  ): Promise<unknown> {
    this.getCount += 1;
    const entry = this.data.get(key);
    if (entry === undefined) {
      return null;
    }
    const mode = typeof options === "string" ? options : options?.type;
    if (mode === "json") {
      return JSON.parse(entry.value);
    }
    return entry.value;
  }

  async put(
    key: string,
    value: string,
    options?: KVNamespacePutOptions,
  ): Promise<void> {
    this.putCount += 1;
    const entry: StoredKvEntry = {
      value,
      ...(options?.metadata !== undefined
        ? { metadata: options.metadata }
        : {}),
      ...(options?.expiration !== undefined
        ? { expiration: options.expiration }
        : {}),
    };
    this.data.set(key, entry);
  }

  async delete(key: string): Promise<void> {
    this.deleteCount += 1;
    this.data.delete(key);
  }

  async list(options?: KVNamespaceListOptions): Promise<KVNamespaceListResult> {
    const prefix = options?.prefix ?? "";
    const limit = options?.limit ?? 1000;
    const allMatching = [...this.data.entries()]
      .filter(([name]) => name.startsWith(prefix))
      .sort(([a], [b]) => a.localeCompare(b));
    const startIndex =
      options?.cursor !== undefined && options.cursor.length > 0
        ? allMatching.findIndex(([name]) => name > options.cursor!)
        : 0;
    if (startIndex === -1) {
      return { keys: [], list_complete: true };
    }
    const page = allMatching.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + page.length < allMatching.length;
    const lastKey = page[page.length - 1]?.[0];
    return {
      keys: page.map(([name, entry]) => ({
        name,
        ...(entry.expiration !== undefined
          ? { expiration: entry.expiration }
          : {}),
        ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
      })),
      list_complete: !hasMore,
      ...(hasMore && lastKey !== undefined ? { cursor: lastKey } : {}),
    };
  }
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  ingest(response: Response): void {
    const setCookies = response.headers.getSetCookie();
    for (const raw of setCookies) {
      const segments = raw.split(";").map((s) => s.trim());
      const first = segments[0];
      if (first === undefined) {
        continue;
      }
      const eq = first.indexOf("=");
      if (eq <= 0) {
        continue;
      }
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      const maxAgeSeg = segments.find((seg) =>
        seg.toLowerCase().startsWith("max-age="),
      );
      if (maxAgeSeg !== undefined && maxAgeSeg.slice(8).trim() === "0") {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()]
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }

  names(): string[] {
    return [...this.cookies.keys()];
  }
}

interface MockGitHubRepo {
  readonly id: number;
  readonly fullName: string;
  readonly defaultBranch: string;
  readonly private: boolean;
  readonly canWrite: boolean;
}

interface MockGitHubBehavior {
  userId?: number;
  login?: string;
  accessToken?: string;
  refreshToken?: string;
  repos: readonly MockGitHubRepo[];
  installationCount?: number;
  refreshHandler?: (refreshToken: string) => Response | Promise<Response>;
}

function createMockGitHubFetch(behavior: MockGitHubBehavior) {
  return async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const parsed = new URL(url);

    if (parsed.pathname === "/login/oauth/access_token") {
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      if (payload.grant_type === "refresh_token") {
        if (behavior.refreshHandler !== undefined) {
          return await behavior.refreshHandler(
            String(payload.refresh_token ?? ""),
          );
        }
        return Response.json({
          access_token: "ghu_refreshed_token",
          expires_in: 28_800,
          refresh_token: "ghr_rotated_refresh",
          refresh_token_expires_in: 15_552_000,
        });
      }
      return Response.json({
        access_token: behavior.accessToken ?? "ghu_initial_secret_token",
        expires_in: 28_800,
        refresh_token: behavior.refreshToken ?? "ghr_initial_secret_refresh",
        refresh_token_expires_in: 15_552_000,
      });
    }

    if (parsed.pathname === "/user") {
      return Response.json({
        id: behavior.userId ?? 4242,
        login: behavior.login ?? "kaaloo",
        name: "Luis",
        avatar_url: null,
      });
    }

    if (parsed.pathname === "/user/installations") {
      const count = behavior.installationCount ?? 1;
      const installations = Array.from({ length: count }, (_, idx) => ({
        id: 7001 + idx,
        permissions: { contents: "write", metadata: "read" },
      }));
      return Response.json({ installations });
    }

    const instMatch = /^\/user\/installations\/(\d+)\/repositories$/.exec(
      parsed.pathname,
    );
    if (instMatch !== null) {
      const instId = Number(instMatch[1]);
      const list = instId === 7001 ? behavior.repos : [];
      return Response.json({
        repositories: list.map((repo) => {
          const [owner, name] = repo.fullName.split("/");
          return {
            id: repo.id,
            name,
            full_name: repo.fullName,
            private: repo.private,
            default_branch: repo.defaultBranch,
            owner: { login: owner },
            permissions: {
              push: repo.canWrite,
              pull: true,
              admin: false,
            },
          };
        }),
      });
    }

    return new Response(`Unexpected GitHub URL: ${url}`, { status: 404 });
  };
}

function createTestEnv(kv: TestKv): WorkerEnv {
  return {
    OAUTH_KV: kv,
    GITHUB_APP_CLIENT_ID: "Iv1.testclientid",
    GITHUB_APP_CLIENT_SECRET: "test-github-app-secret",
    GITHUB_APP_SLUG: "lasting-trace",
    TOKEN_ENCRYPTION_KEY: bytesToBase64(new Uint8Array(32).fill(0x2a)),
    COOKIE_ENCRYPTION_KEY: bytesToBase64(new Uint8Array(32).fill(0x5b)),
    MCP_ORIGIN,
    SITE_ORIGIN,
    GITHUB_API_ORIGIN,
    GITHUB_ORIGIN,
  };
}

function createExecCtx(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

function extractHiddenInput(html: string, name: string): string {
  const re = new RegExp(`name="${name}"\\s+value="([^"]+)"`, "i");
  const match = re.exec(html);
  if (match?.[1] === undefined) {
    throw new Error(`Could not find hidden input ${name} in HTML.`);
  }
  return match[1];
}

async function registerDcrClient(
  app: ReturnType<typeof createWorkerApp>,
  env: WorkerEnv,
  params: {
    readonly clientName: string;
    readonly redirectUris: readonly string[];
  },
): Promise<{ readonly client_id: string }> {
  const res = await app.fetch(
    new Request(`${MCP_ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: params.clientName,
        redirect_uris: params.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
    env,
    createExecCtx(),
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string };
}

describe("Worker Layer 2 — OAuth 2.1, Host Isolation, Consent & Repo Picker", () => {
  it("serves RFC 9728 / RFC 8414 discovery, 401 challenge, and enforces strict lastingtrace.dev host isolation", async () => {
    const kv = new TestKv();
    const env = createTestEnv(kv);
    const app = createWorkerApp();

    // RFC 9728 Protected Resource Metadata for /mcp
    const prmRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp`),
      env,
      createExecCtx(),
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as Record<string, unknown>;
    expect(prm.resource).toBe(`${MCP_ORIGIN}/mcp`);
    expect(prm.authorization_servers).toEqual([MCP_ORIGIN]);
    expect(prm.scopes_supported).toEqual(["memory:read", "memory:write"]);
    expect(prm.bearer_methods_supported).toEqual(["header"]);

    // RFC 8414 Authorization Server Metadata
    const asRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/.well-known/oauth-authorization-server`),
      env,
      createExecCtx(),
    );
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as Record<string, unknown>;
    expect(asMeta.issuer).toBe(MCP_ORIGIN);
    expect(asMeta.authorization_endpoint).toBe(`${MCP_ORIGIN}/authorize`);
    expect(asMeta.token_endpoint).toBe(`${MCP_ORIGIN}/oauth/token`);
    expect(asMeta.registration_endpoint).toBe(`${MCP_ORIGIN}/oauth/register`);
    expect(asMeta.code_challenge_methods_supported).toEqual(["S256"]);
    expect(asMeta.authorization_response_iss_parameter_supported).toBe(true);
    expect(asMeta.client_id_metadata_document_supported).toBe(true);
    expect(asMeta.scopes_supported).toEqual([
      "memory:read",
      "memory:write",
      "offline_access",
    ]);

    // Unauthenticated /mcp returns 401 with RFC 9728 Bearer challenge
    const unauthMcp = await app.fetch(
      new Request(`${MCP_ORIGIN}/mcp`, { method: "POST" }),
      env,
      createExecCtx(),
    );
    expect(unauthMcp.status).toBe(401);
    const wwwAuth = unauthMcp.headers.get("WWW-Authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain(
      `resource_metadata="${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(wwwAuth).toContain('scope="memory:read memory:write"');

    // lastingtrace.dev serves static pages and /healthz with strict security headers
    for (const path of ["/", "/privacy", "/terms"]) {
      const pageRes = await app.fetch(
        new Request(`${SITE_ORIGIN}${path}`),
        env,
        createExecCtx(),
      );
      expect(pageRes.status).toBe(200);
      expect(pageRes.headers.get("X-Frame-Options")).toBe("DENY");
      expect(pageRes.headers.get("Content-Security-Policy")).toContain(
        "frame-ancestors 'none'",
      );
      expect(pageRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(await pageRes.text()).toContain("Lasting Trace");
    }

    const healthRes = await app.fetch(
      new Request(`${SITE_ORIGIN}/healthz`),
      env,
      createExecCtx(),
    );
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      status: "ok",
      service: "lasting-trace-mcp-worker",
      version: "0.1.0",
    });

    // Strict host isolation: OAuth & MCP endpoints MUST 404 on lastingtrace.dev
    for (const blocked of [
      `${SITE_ORIGIN}/authorize`,
      `${SITE_ORIGIN}/oauth/token`,
      `${SITE_ORIGIN}/oauth/register`,
      `${SITE_ORIGIN}/mcp`,
      `${SITE_ORIGIN}/.well-known/oauth-authorization-server`,
      "https://unknown-host.example/healthz",
    ]) {
      const res = await app.fetch(new Request(blocked), env, createExecCtx());
      expect(res.status).toBe(404);
    }

    // DCR rejects unapproved remote redirect URIs
    const badDcr = await app.fetch(
      new Request(`${MCP_ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Evil App",
          redirect_uris: ["https://evil.example/callback"],
          token_endpoint_auth_method: "none",
        }),
      }),
      env,
      createExecCtx(),
    );
    expect(badDcr.status).toBe(400);
    const badDcrBody = (await badDcr.json()) as { error: string };
    expect(badDcrBody.error).toBe("invalid_redirect_uri");
  });

  it("runs the full OAuth 2.1 + PKCE + consent + GitHub 1-repo auto-select flow into authenticated /mcp dispatch", async () => {
    const kv = new TestKv();
    const env = createTestEnv(kv);
    const nowMs = 1_760_000_000_000;
    const capturedAuth: {
      props?: OAuthGrantProps;
      scope?: readonly string[];
    } = {};

    const mockFetch = createMockGitHubFetch({
      userId: 4242,
      login: "kaaloo",
      accessToken: "ghu_super_secret_access_token",
      refreshToken: "ghr_super_secret_refresh_token",
      repos: [
        {
          id: 101,
          fullName: "kaaloo/agent-memory",
          defaultBranch: "main",
          private: true,
          canWrite: true,
        },
        {
          id: 102,
          fullName: "other-org/read-only-repo",
          defaultBranch: "main",
          private: true,
          canWrite: false,
        },
      ],
    });

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: mockFetch,
          now: () => nowMs,
        }),
      mcpHandler: {
        fetch(
          _req: Request,
          _env: WorkerEnv,
          ctx: OAuthResourceContext<OAuthGrantProps>,
        ): Response {
          capturedAuth.props = ctx.props;
          capturedAuth.scope = ctx.auth.scope;
          return Response.json({
            ok: true,
            repo: ctx.props.repoFullName,
            scope: ctx.auth.scope,
          });
        },
      },
    });

    const client = await registerDcrClient(app, env, {
      clientName: '<script>alert("xss")</script> Antigravity Cloud',
      redirectUris: [ANTIGRAVITY_CLOUD_CALLBACK],
    });

    const codeVerifier = "verifier_abcdefghijklmnopqrstuvwxyz_0123456789";
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const jar = new CookieJar();

    // 1. GET /authorize -> renders consent page with XSS escaped and binding cookie
    const authUrl = new URL(`${MCP_ORIGIN}/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", ANTIGRAVITY_CLOUD_CALLBACK);
    authUrl.searchParams.set("scope", "memory:read memory:write");
    authUrl.searchParams.set("state", "client-state-xyz");
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", `${MCP_ORIGIN}/mcp`);

    const consentRes = await app.fetch(
      new Request(authUrl),
      env,
      createExecCtx(),
    );
    expect(consentRes.status).toBe(200);
    jar.ingest(consentRes);
    const consentHtml = await consentRes.text();
    expect(consentHtml).not.toContain("<script>alert");
    expect(consentHtml).toContain("&lt;script&gt;alert");
    expect(consentHtml).toContain("antigravity.google.com");
    expect(consentHtml).toContain("Unverified dynamic registration");
    expect(consentRes.headers.get("X-Frame-Options")).toBe("DENY");

    const consentHandle = extractHiddenInput(consentHtml, "handle");

    // 2. CSRF protection: POST /authorize without browser cookie is rejected locally (400)
    const csrfForm = new URLSearchParams({
      handle: consentHandle,
      decision: "approve",
      scope: "memory:read",
    });
    const csrfRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: csrfForm.toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(csrfRes.status).toBe(400);

    // 3. Scope guard: approving without memory:read is rejected locally (400) without consuming handle
    const noScopeForm = new URLSearchParams({
      handle: consentHandle,
      decision: "approve",
    });
    const noScopeRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: noScopeForm.toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(noScopeRes.status).toBe(400);

    // 4. Legitimate POST /authorize with cookie -> redirects to GitHub App OAuth
    const approveForm = new URLSearchParams();
    approveForm.append("handle", consentHandle);
    approveForm.append("decision", "approve");
    approveForm.append("scope", "memory:read");
    approveForm.append("scope", "memory:write");
    approveForm.append("scope", "offline_access");

    const approveRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: approveForm.toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(approveRes.status).toBe(302);
    jar.ingest(approveRes);

    const ghRedirect = new URL(approveRes.headers.get("Location") ?? "");
    expect(ghRedirect.origin).toBe(GITHUB_ORIGIN);
    expect(ghRedirect.pathname).toBe("/login/oauth/authorize");
    expect(ghRedirect.searchParams.get("client_id")).toBe("Iv1.testclientid");
    expect(ghRedirect.searchParams.get("redirect_uri")).toBe(
      `${MCP_ORIGIN}/callback`,
    );
    const upstreamState = ghRedirect.searchParams.get("state") ?? "";
    expect(upstreamState.length).toBeGreaterThan(16);

    // 5. Stolen-code replay protection: GET /callback without upstream cookie fails locally
    const unauthCb = await app.fetch(
      new Request(
        `${MCP_ORIGIN}/callback?code=gh_code_1&state=${encodeURIComponent(upstreamState)}`,
      ),
      env,
      createExecCtx(),
    );
    expect(unauthCb.status).toBe(400);

    // 6. Legitimate GET /callback -> auto-selects the 1 writable repo and returns OAuth code + iss
    const cbRes = await app.fetch(
      new Request(
        `${MCP_ORIGIN}/callback?code=gh_code_1&state=${encodeURIComponent(upstreamState)}`,
        { headers: { Cookie: jar.header() } },
      ),
      env,
      createExecCtx(),
    );
    expect(cbRes.status).toBe(302);
    jar.ingest(cbRes);

    const clientRedirect = new URL(cbRes.headers.get("Location") ?? "");
    expect(clientRedirect.origin + clientRedirect.pathname).toBe(
      ANTIGRAVITY_CLOUD_CALLBACK,
    );
    expect(clientRedirect.searchParams.get("state")).toBe("client-state-xyz");
    expect(clientRedirect.searchParams.get("iss")).toBe(MCP_ORIGIN);
    const authCode = clientRedirect.searchParams.get("code") ?? "";
    expect(authCode.length).toBeGreaterThan(16);

    // Zero plaintext GitHub tokens anywhere in KV!
    for (const entry of kv.data.values()) {
      expect(entry.value).not.toContain("ghu_super_secret_access_token");
      expect(entry.value).not.toContain("ghr_super_secret_refresh_token");
    }

    // 7. Exchange auth code with PKCE S256 at /oauth/token
    const tokenRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: authCode,
          redirect_uri: ANTIGRAVITY_CLOUD_CALLBACK,
          client_id: client.client_id,
          code_verifier: codeVerifier,
          resource: `${MCP_ORIGIN}/mcp`,
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(tokenRes.status).toBe(200);
    const tokenBody = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
      resource: string;
    };
    expect(tokenBody.resource).toBe(`${MCP_ORIGIN}/mcp`);
    expect(tokenBody.scope).toBe("memory:read memory:write offline_access");
    expect(tokenBody.refresh_token.length).toBeGreaterThan(16);

    // 8. Authenticated /mcp dispatch receives non-secret OAuthGrantProps + verified scopes
    const mcpRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenBody.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
      env,
      createExecCtx(),
    );
    expect(mcpRes.status).toBe(200);
    expect(capturedAuth.scope).toEqual([
      "memory:read",
      "memory:write",
      "offline_access",
    ]);
    expect(capturedAuth.props?.githubUserId).toBe(4242);
    expect(capturedAuth.props?.githubLogin).toBe("kaaloo");
    expect(capturedAuth.props?.repoFullName).toBe("kaaloo/agent-memory");
    expect(capturedAuth.props?.defaultBranch).toBe("main");
    expect(capturedAuth.props?.installationId).toBe(7001);
    expect(
      JSON.stringify(capturedAuth.props).includes("ghu_super_secret"),
    ).toBe(false);
  });

  it("shows multi-repo picker with loopback warning, blocks CSRF/tampering, and completes selected repo", async () => {
    const kv = new TestKv();
    const env = createTestEnv(kv);
    const nowMs = 1_760_000_000_000;
    const loopbackCallback = "http://127.0.0.1:41234/callback";
    let connectedRepo = "";

    const mockFetch = createMockGitHubFetch({
      repos: [
        {
          id: 201,
          fullName: "kaaloo/work-notes",
          defaultBranch: "main",
          private: true,
          canWrite: true,
        },
        {
          id: 202,
          fullName: "kaaloo/agent-memory",
          defaultBranch: "main",
          private: true,
          canWrite: true,
        },
      ],
    });

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: mockFetch,
          now: () => nowMs,
        }),
      mcpHandler: {
        fetch(
          _req: Request,
          _env: WorkerEnv,
          ctx: OAuthResourceContext<OAuthGrantProps>,
        ): Response {
          connectedRepo = ctx.props.repoFullName;
          return Response.json({ repo: connectedRepo });
        },
      },
    });

    const client = await registerDcrClient(app, env, {
      clientName: "Antigravity CLI",
      redirectUris: [loopbackCallback],
    });

    const codeVerifier = "loopback_verifier_abcdefghijklmnopqrstuvwxyz_012345";
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const jar = new CookieJar();

    const startAuthToPicker = async (): Promise<string> => {
      const authUrl = new URL(`${MCP_ORIGIN}/authorize`);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", client.client_id);
      authUrl.searchParams.set("redirect_uri", loopbackCallback);
      authUrl.searchParams.set("state", "loopback-state");
      authUrl.searchParams.set("code_challenge", codeChallenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      authUrl.searchParams.set("resource", `${MCP_ORIGIN}/mcp`);

      const consentRes = await app.fetch(
        new Request(authUrl),
        env,
        createExecCtx(),
      );
      jar.ingest(consentRes);
      const consentHtml = await consentRes.text();
      expect(consentHtml).toContain("Local application redirect");

      const handle = extractHiddenInput(consentHtml, "handle");
      const approveRes = await app.fetch(
        new Request(`${MCP_ORIGIN}/authorize`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: jar.header(),
          },
          body: new URLSearchParams({
            handle,
            decision: "approve",
            scope: "memory:read",
          }).toString(),
        }),
        env,
        createExecCtx(),
      );
      jar.ingest(approveRes);
      const upstreamState = new URL(
        approveRes.headers.get("Location") ?? "",
      ).searchParams.get("state");

      const cbRes = await app.fetch(
        new Request(
          `${MCP_ORIGIN}/callback?code=gh_code_multi&state=${encodeURIComponent(upstreamState ?? "")}`,
          { headers: { Cookie: jar.header() } },
        ),
        env,
        createExecCtx(),
      );
      expect(cbRes.status).toBe(200);
      jar.ingest(cbRes);
      return await cbRes.text();
    };

    const pickerHtml = await startAuthToPicker();
    expect(pickerHtml).toContain("kaaloo/work-notes");
    expect(pickerHtml).toContain("kaaloo/agent-memory");
    const pickerHandle = extractHiddenInput(pickerHtml, "handle");

    // CSRF without cookie -> rejected without consuming session
    const csrfSelect = await app.fetch(
      new Request(`${MCP_ORIGIN}/select-repo`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          handle: pickerHandle,
          action: "select",
          repo: "kaaloo/work-notes",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(csrfSelect.status).toBe(400);

    // Submitting empty repo re-renders with rotated handle
    const emptySelect = await app.fetch(
      new Request(`${MCP_ORIGIN}/select-repo`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: new URLSearchParams({
          handle: pickerHandle,
          action: "select",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(emptySelect.status).toBe(400);
    jar.ingest(emptySelect);
    const rotatedHandle = extractHiddenInput(
      await emptySelect.text(),
      "handle",
    );
    expect(rotatedHandle).not.toBe(pickerHandle);

    // Submitting valid repo completes authorization
    const validSelect = await app.fetch(
      new Request(`${MCP_ORIGIN}/select-repo`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: new URLSearchParams({
          handle: rotatedHandle,
          action: "select",
          repo: "kaaloo/work-notes",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(validSelect.status).toBe(302);
    const code =
      new URL(validSelect.headers.get("Location") ?? "").searchParams.get(
        "code",
      ) ?? "";

    const tokRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: loopbackCallback,
          client_id: client.client_id,
          code_verifier: codeVerifier,
          resource: `${MCP_ORIGIN}/mcp`,
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    const { access_token } = (await tokRes.json()) as { access_token: string };
    const mcpRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${access_token}` },
      }),
      env,
      createExecCtx(),
    );
    expect(mcpRes.status).toBe(200);
    expect(connectedRepo).toBe("kaaloo/work-notes");

    // Separate session: tampered repo outside installation list is rejected and writes 0 gh_tok:*
    const tokKeysBefore = [...kv.data.keys()].filter((k) =>
      k.startsWith("gh_tok:"),
    ).length;
    const pickerHtml2 = await startAuthToPicker();
    const handle2 = extractHiddenInput(pickerHtml2, "handle");
    const tamperedRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/select-repo`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: new URLSearchParams({
          handle: handle2,
          action: "select",
          repo: "victim/private-secrets",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(tamperedRes.status).toBe(400);
    expect(await tamperedRes.text()).toContain("Repository Not Authorized");
    const tokKeysAfter = [...kv.data.keys()].filter((k) =>
      k.startsWith("gh_tok:"),
    ).length;
    expect(tokKeysAfter).toBe(tokKeysBefore);
  });

  it("guides 0-repo users through onboarding and auto-connects on action=refresh after installation", async () => {
    const kv = new TestKv();
    const env = createTestEnv(kv);
    const nowMs = 1_760_000_000_000;
    const behavior: MockGitHubBehavior = {
      repos: [
        {
          id: 301,
          fullName: "kaaloo/read-only",
          defaultBranch: "main",
          private: true,
          canWrite: false,
        },
      ],
    };

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: createMockGitHubFetch(behavior),
          now: () => nowMs,
        }),
    });

    const client = await registerDcrClient(app, env, {
      clientName: "Antigravity Cloud",
      redirectUris: [ANTIGRAVITY_CLOUD_CALLBACK],
    });

    const codeVerifier = "onboarding_verifier_abcdefghijklmnopqrstuvwxyz_0123";
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const jar = new CookieJar();

    const authUrl = new URL(`${MCP_ORIGIN}/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", ANTIGRAVITY_CLOUD_CALLBACK);
    authUrl.searchParams.set("state", "onboard-state");
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", `${MCP_ORIGIN}/mcp`);

    const consentRes = await app.fetch(
      new Request(authUrl),
      env,
      createExecCtx(),
    );
    jar.ingest(consentRes);
    const consentHandle = extractHiddenInput(await consentRes.text(), "handle");

    const approveRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: new URLSearchParams({
          handle: consentHandle,
          decision: "approve",
          scope: "memory:read",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    jar.ingest(approveRes);
    const upstreamState = new URL(
      approveRes.headers.get("Location") ?? "",
    ).searchParams.get("state");

    // 0 writable repos -> onboarding guide
    const cbRes = await app.fetch(
      new Request(
        `${MCP_ORIGIN}/callback?code=gh_code_empty&state=${encodeURIComponent(upstreamState ?? "")}`,
        { headers: { Cookie: jar.header() } },
      ),
      env,
      createExecCtx(),
    );
    expect(cbRes.status).toBe(200);
    jar.ingest(cbRes);
    const emptyHtml = await cbRes.text();
    expect(emptyHtml).toContain("Create private");
    expect(emptyHtml).toContain("Install Lasting Trace GitHub App");
    expect(emptyHtml).toContain("none grant read/write");
    const pickerHandle = extractHiddenInput(emptyHtml, "handle");

    // Simulate user creating private agent-memory and installing Lasting Trace GitHub App
    behavior.repos = [
      {
        id: 302,
        fullName: "kaaloo/agent-memory",
        defaultBranch: "main",
        private: true,
        canWrite: true,
      },
    ];

    const refreshRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/select-repo`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: new URLSearchParams({
          handle: pickerHandle,
          action: "refresh",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(refreshRes.status).toBe(302);
    const redirect = new URL(refreshRes.headers.get("Location") ?? "");
    expect(redirect.origin + redirect.pathname).toBe(
      ANTIGRAVITY_CLOUD_CALLBACK,
    );
    expect(redirect.searchParams.get("state")).toBe("onboard-state");
    expect(redirect.searchParams.get("code")?.length).toBeGreaterThan(16);
  });

  it("handles invalid_scope, consent deny, GitHub error callback, and picker cancel with RFC 9207 iss", async () => {
    const kv = new TestKv();
    const env = createTestEnv(kv);
    const app = createWorkerApp({
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: createMockGitHubFetch({ repos: [] }),
        }),
    });

    const client = await registerDcrClient(app, env, {
      clientName: "Antigravity Cloud",
      redirectUris: [ANTIGRAVITY_CLOUD_CALLBACK],
    });
    const codeChallenge = await sha256Base64Url(
      "cancel_verifier_abcdefghijklmnopqrstuvwxyz_01234567",
    );

    const buildAuthUrl = (state: string, scope: string): URL => {
      const u = new URL(`${MCP_ORIGIN}/authorize`);
      u.searchParams.set("response_type", "code");
      u.searchParams.set("client_id", client.client_id);
      u.searchParams.set("redirect_uri", ANTIGRAVITY_CLOUD_CALLBACK);
      u.searchParams.set("state", state);
      u.searchParams.set("scope", scope);
      u.searchParams.set("code_challenge", codeChallenge);
      u.searchParams.set("code_challenge_method", "S256");
      u.searchParams.set("resource", `${MCP_ORIGIN}/mcp`);
      return u;
    };

    // 1. Unsupported scope -> invalid_scope redirect with iss
    const badScopeRes = await app.fetch(
      new Request(buildAuthUrl("st-scope", "memory:read admin:root")),
      env,
      createExecCtx(),
    );
    expect(badScopeRes.status).toBe(302);
    const badScopeLoc = new URL(badScopeRes.headers.get("Location") ?? "");
    expect(badScopeLoc.searchParams.get("error")).toBe("invalid_scope");
    expect(badScopeLoc.searchParams.get("state")).toBe("st-scope");
    expect(badScopeLoc.searchParams.get("iss")).toBe(MCP_ORIGIN);

    // 2. Consent deny -> access_denied redirect with iss
    const jar1 = new CookieJar();
    const c1 = await app.fetch(
      new Request(buildAuthUrl("st-deny", "memory:read")),
      env,
      createExecCtx(),
    );
    jar1.ingest(c1);
    const h1 = extractHiddenInput(await c1.text(), "handle");
    const denyRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar1.header(),
        },
        body: new URLSearchParams({ handle: h1, decision: "deny" }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(denyRes.status).toBe(302);
    const denyLoc = new URL(denyRes.headers.get("Location") ?? "");
    expect(denyLoc.searchParams.get("error")).toBe("access_denied");
    expect(denyLoc.searchParams.get("state")).toBe("st-deny");
    expect(denyLoc.searchParams.get("iss")).toBe(MCP_ORIGIN);

    // 3. GitHub callback error=access_denied -> access_denied redirect with iss
    const jar2 = new CookieJar();
    const c2 = await app.fetch(
      new Request(buildAuthUrl("st-gh-deny", "memory:read")),
      env,
      createExecCtx(),
    );
    jar2.ingest(c2);
    const h2 = extractHiddenInput(await c2.text(), "handle");
    const a2 = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar2.header(),
        },
        body: new URLSearchParams({
          handle: h2,
          decision: "approve",
          scope: "memory:read",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    jar2.ingest(a2);
    const st2 =
      new URL(a2.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    const ghErrRes = await app.fetch(
      new Request(
        `${MCP_ORIGIN}/callback?error=access_denied&state=${encodeURIComponent(st2)}`,
        { headers: { Cookie: jar2.header() } },
      ),
      env,
      createExecCtx(),
    );
    expect(ghErrRes.status).toBe(302);
    const ghErrLoc = new URL(ghErrRes.headers.get("Location") ?? "");
    expect(ghErrLoc.searchParams.get("error")).toBe("access_denied");
    expect(ghErrLoc.searchParams.get("state")).toBe("st-gh-deny");
    expect(ghErrLoc.searchParams.get("iss")).toBe(MCP_ORIGIN);

    // 4. Picker cancel -> access_denied redirect with iss and 0 gh_tok:* persisted
    const jar3 = new CookieJar();
    const c3 = await app.fetch(
      new Request(buildAuthUrl("st-pick-cancel", "memory:read")),
      env,
      createExecCtx(),
    );
    jar3.ingest(c3);
    const h3 = extractHiddenInput(await c3.text(), "handle");
    const a3 = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar3.header(),
        },
        body: new URLSearchParams({
          handle: h3,
          decision: "approve",
          scope: "memory:read",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    jar3.ingest(a3);
    const st3 =
      new URL(a3.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    const cb3 = await app.fetch(
      new Request(
        `${MCP_ORIGIN}/callback?code=gh_code_cancel&state=${encodeURIComponent(st3)}`,
        { headers: { Cookie: jar3.header() } },
      ),
      env,
      createExecCtx(),
    );
    jar3.ingest(cb3);
    const pickH = extractHiddenInput(await cb3.text(), "handle");

    const cancelRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/select-repo`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar3.header(),
        },
        body: new URLSearchParams({
          handle: pickH,
          action: "cancel",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(cancelRes.status).toBe(302);
    const cancelLoc = new URL(cancelRes.headers.get("Location") ?? "");
    expect(cancelLoc.searchParams.get("error")).toBe("access_denied");
    expect(cancelLoc.searchParams.get("state")).toBe("st-pick-cancel");
    expect(cancelLoc.searchParams.get("iss")).toBe(MCP_ORIGIN);
    expect([...kv.data.keys()].some((k) => k.startsWith("gh_tok:"))).toBe(
      false,
    );
  });

  it("preserves outer OAuth grant on transient GitHub 503/429 refresh failures and revokes grant on permanent 401", async () => {
    const kv = new TestKv();
    const env = createTestEnv(kv);
    let nowMs = 1_760_000_000_000;
    let refreshMode: "503" | "429" | "ok" | "401" = "503";

    const behavior: MockGitHubBehavior = {
      repos: [
        {
          id: 401,
          fullName: "kaaloo/agent-memory",
          defaultBranch: "main",
          private: true,
          canWrite: true,
        },
      ],
      refreshHandler: () => {
        if (refreshMode === "503") {
          return Response.json(
            { message: "Service unavailable" },
            { status: 503 },
          );
        }
        if (refreshMode === "429") {
          return Response.json(
            { message: "API rate limit exceeded" },
            { status: 429, headers: { "Retry-After": "45" } },
          );
        }
        if (refreshMode === "401") {
          return Response.json({
            error: "bad_refresh_token",
            error_description: "The refresh token passed is incorrect.",
          });
        }
        return Response.json({
          access_token: "ghu_rotated_access",
          expires_in: 28_800,
          refresh_token: "ghr_rotated_refresh_2",
          refresh_token_expires_in: 15_552_000,
        });
      },
    };

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: createMockGitHubFetch(behavior),
          now: () => nowMs,
        }),
    });

    const client = await registerDcrClient(app, env, {
      clientName: "Antigravity Cloud",
      redirectUris: [ANTIGRAVITY_CLOUD_CALLBACK],
    });
    const codeVerifier = "refresh_verifier_abcdefghijklmnopqrstuvwxyz_0123456";
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const jar = new CookieJar();

    const authUrl = new URL(`${MCP_ORIGIN}/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", ANTIGRAVITY_CLOUD_CALLBACK);
    authUrl.searchParams.set("state", "refresh-state");
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", `${MCP_ORIGIN}/mcp`);

    const c = await app.fetch(new Request(authUrl), env, createExecCtx());
    jar.ingest(c);
    const h = extractHiddenInput(await c.text(), "handle");
    const refreshApproveForm = new URLSearchParams();
    refreshApproveForm.append("handle", h);
    refreshApproveForm.append("decision", "approve");
    refreshApproveForm.append("scope", "memory:read");
    refreshApproveForm.append("scope", "offline_access");
    const a = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: refreshApproveForm.toString(),
      }),
      env,
      createExecCtx(),
    );
    jar.ingest(a);
    const st =
      new URL(a.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    const cb = await app.fetch(
      new Request(
        `${MCP_ORIGIN}/callback?code=gh_code_ref&state=${encodeURIComponent(st)}`,
        { headers: { Cookie: jar.header() } },
      ),
      env,
      createExecCtx(),
    );
    const authCode =
      new URL(cb.headers.get("Location") ?? "").searchParams.get("code") ?? "";

    const initialTokRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: authCode,
          redirect_uri: ANTIGRAVITY_CLOUD_CALLBACK,
          client_id: client.client_id,
          code_verifier: codeVerifier,
          resource: `${MCP_ORIGIN}/mcp`,
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(initialTokRes.status).toBe(200);
    const initialTokens = (await initialTokRes.json()) as {
      refresh_token: string;
    };

    // Advance virtual clock 8 hours so GitHub access token needs refresh
    nowMs += 8 * 60 * 60 * 1000;

    const runRefresh = (refreshToken: string) =>
      app.fetch(
        new Request(`${MCP_ORIGIN}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            client_id: client.client_id,
            resource: `${MCP_ORIGIN}/mcp`,
          }).toString(),
        }),
        env,
        createExecCtx(),
      );

    // 1. Transient GitHub 503 -> 503 temporarily_unavailable, grant preserved
    refreshMode = "503";
    const res503 = await runRefresh(initialTokens.refresh_token);
    expect(res503.status).toBe(503);
    expect(((await res503.json()) as { error: string }).error).toBe(
      "temporarily_unavailable",
    );

    // 2. Transient GitHub 429 -> 429 temporarily_unavailable with Retry-After, grant preserved
    refreshMode = "429";
    const res429 = await runRefresh(initialTokens.refresh_token);
    expect(res429.status).toBe(429);
    expect(res429.headers.get("Retry-After")).not.toBeNull();
    expect(((await res429.json()) as { error: string }).error).toBe(
      "temporarily_unavailable",
    );

    // 3. GitHub recovers -> refresh succeeds with the preserved grant!
    refreshMode = "ok";
    const resOk = await runRefresh(initialTokens.refresh_token);
    expect(resOk.status).toBe(200);
    const rotated = (await resOk.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(rotated.refresh_token).not.toBe(initialTokens.refresh_token);

    // 4. Advance another 8 hours and simulate revoked GitHub refresh token -> 400 invalid_grant + grant revoked
    nowMs += 8 * 60 * 60 * 1000;
    refreshMode = "401";
    const res401 = await runRefresh(rotated.refresh_token);
    expect(res401.status).toBe(400);
    expect(((await res401.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );
    expect([...kv.data.keys()].some((k) => k.startsWith("gh_tok:"))).toBe(
      false,
    );

    // Retrying even if GitHub returned OK fails because outer grant was revoked
    refreshMode = "ok";
    const retryAfterRevoke = await runRefresh(rotated.refresh_token);
    expect(retryAfterRevoke.status).toBe(400);
    expect(((await retryAfterRevoke.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );

    // Cron scheduled sweep runs cleanly
    await app.scheduled({} as ScheduledController, env, createExecCtx());
  });

  it("enforces hard 10-minute picker session expiry across refresh rotations and supports HEAD static probes", async () => {
    const kv = new TestKv();
    const env = createTestEnv(kv);
    let nowMs = 1_760_000_000_000;

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: createMockGitHubFetch({ repos: [] }),
          now: () => nowMs,
        }),
    });

    // HEAD /healthz and HEAD / return 200 with empty bodies
    const headHealth = await app.fetch(
      new Request(`${SITE_ORIGIN}/healthz`, { method: "HEAD" }),
      env,
      createExecCtx(),
    );
    expect(headHealth.status).toBe(200);
    expect(await headHealth.text()).toBe("");

    const headLanding = await app.fetch(
      new Request(`${SITE_ORIGIN}/`, { method: "HEAD" }),
      env,
      createExecCtx(),
    );
    expect(headLanding.status).toBe(200);
    expect(await headLanding.text()).toBe("");

    const client = await registerDcrClient(app, env, {
      clientName: "Antigravity Cloud",
      redirectUris: [ANTIGRAVITY_CLOUD_CALLBACK],
    });
    const codeChallenge = await sha256Base64Url(
      "expiry_verifier_abcdefghijklmnopqrstuvwxyz_01234567",
    );
    const jar = new CookieJar();

    const authUrl = new URL(`${MCP_ORIGIN}/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", ANTIGRAVITY_CLOUD_CALLBACK);
    authUrl.searchParams.set("state", "exp-state");
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", `${MCP_ORIGIN}/mcp`);

    const consentRes = await app.fetch(
      new Request(authUrl),
      env,
      createExecCtx(),
    );
    jar.ingest(consentRes);
    const consentHandle = extractHiddenInput(await consentRes.text(), "handle");

    const approveRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: new URLSearchParams({
          handle: consentHandle,
          decision: "approve",
          scope: "memory:read",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    jar.ingest(approveRes);
    const upstreamState =
      new URL(approveRes.headers.get("Location") ?? "").searchParams.get(
        "state",
      ) ?? "";

    const cbRes = await app.fetch(
      new Request(
        `${MCP_ORIGIN}/callback?code=gh_code_exp&state=${encodeURIComponent(upstreamState)}`,
        { headers: { Cookie: jar.header() } },
      ),
      env,
      createExecCtx(),
    );
    expect(cbRes.status).toBe(200);
    jar.ingest(cbRes);
    const handle1 = extractHiddenInput(await cbRes.text(), "handle");

    // Advance 6 minutes and refresh: rotation succeeds, preserving original deadline (4 min remaining)
    nowMs += 6 * 60 * 1000;
    const refresh1 = await app.fetch(
      new Request(`${MCP_ORIGIN}/select-repo`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: new URLSearchParams({
          handle: handle1,
          action: "refresh",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(refresh1.status).toBe(200);
    jar.ingest(refresh1);
    const handle2 = extractHiddenInput(await refresh1.text(), "handle");

    // Advance 5 more minutes (11 min total from original callback): hard deadline triggers 400
    nowMs += 5 * 60 * 1000;
    const expiredRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/select-repo`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: new URLSearchParams({
          handle: handle2,
          action: "refresh",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(expiredRes.status).toBe(400);
    expect(await expiredRes.text()).toContain("Session Expired");
  });

  it("Codex PR #12 regressions: omits form-action 'self' on OAuth redirect forms while locking static pages to form-action 'none'", async () => {
    const kv = new TestKv();
    const env = createTestEnv(kv);
    const app = createWorkerApp({
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: createMockGitHubFetch({ repos: [] }),
        }),
    });

    // Static pages disallow forms completely
    const landing = await app.fetch(
      new Request(`${SITE_ORIGIN}/`),
      env,
      createExecCtx(),
    );
    expect(landing.headers.get("Content-Security-Policy")).toContain(
      "form-action 'none'",
    );

    // Consent form and repo-picker form MUST NOT send `form-action 'self'` so Chromium allows OAuth 302 redirect chains
    const client = await registerDcrClient(app, env, {
      clientName: "Antigravity Cloud",
      redirectUris: [ANTIGRAVITY_CLOUD_CALLBACK],
    });
    const codeChallenge = await sha256Base64Url(
      "csp_verifier_abcdefghijklmnopqrstuvwxyz_012345678",
    );
    const jar = new CookieJar();
    const authUrl = new URL(`${MCP_ORIGIN}/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", ANTIGRAVITY_CLOUD_CALLBACK);
    authUrl.searchParams.set("state", "csp-state");
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", `${MCP_ORIGIN}/mcp`);

    const consentRes = await app.fetch(
      new Request(authUrl),
      env,
      createExecCtx(),
    );
    jar.ingest(consentRes);
    const consentCsp = consentRes.headers.get("Content-Security-Policy") ?? "";
    expect(consentCsp).toContain("frame-ancestors 'none'");
    expect(consentCsp).toContain("default-src 'none'");
    expect(consentCsp).not.toContain("form-action");

    const consentHandle = extractHiddenInput(await consentRes.text(), "handle");
    const approveRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: new URLSearchParams({
          handle: consentHandle,
          decision: "approve",
          scope: "memory:read",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    jar.ingest(approveRes);
    const st =
      new URL(approveRes.headers.get("Location") ?? "").searchParams.get(
        "state",
      ) ?? "";

    const pickerRes = await app.fetch(
      new Request(
        `${MCP_ORIGIN}/callback?code=gh_code_csp&state=${encodeURIComponent(st)}`,
        { headers: { Cookie: jar.header() } },
      ),
      env,
      createExecCtx(),
    );
    const pickerCsp = pickerRes.headers.get("Content-Security-Policy") ?? "";
    expect(pickerCsp).toContain("frame-ancestors 'none'");
    expect(pickerCsp).not.toContain("form-action");
  });

  it("Codex PR #12 regressions: omits refresh_token when offline_access was not granted", async () => {
    const kv = new TestKv();
    const env = createTestEnv(kv);
    const app = createWorkerApp({
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: createMockGitHubFetch({
            repos: [
              {
                id: 501,
                fullName: "kaaloo/agent-memory",
                defaultBranch: "main",
                private: true,
                canWrite: true,
              },
            ],
          }),
        }),
    });

    const client = await registerDcrClient(app, env, {
      clientName: "Antigravity Cloud",
      redirectUris: [ANTIGRAVITY_CLOUD_CALLBACK],
    });
    const codeVerifier = "no_offline_verifier_abcdefghijklmnopqrstuvwxyz_0123";
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const jar = new CookieJar();

    const authUrl = new URL(`${MCP_ORIGIN}/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", ANTIGRAVITY_CLOUD_CALLBACK);
    authUrl.searchParams.set(
      "scope",
      "memory:read memory:write offline_access",
    );
    authUrl.searchParams.set("state", "no-offline");
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", `${MCP_ORIGIN}/mcp`);

    const c = await app.fetch(new Request(authUrl), env, createExecCtx());
    jar.ingest(c);
    const h = extractHiddenInput(await c.text(), "handle");

    // User unchecks offline_access (approves only memory:read)
    const a = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: new URLSearchParams({
          handle: h,
          decision: "approve",
          scope: "memory:read",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    jar.ingest(a);
    const st =
      new URL(a.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    const cb = await app.fetch(
      new Request(
        `${MCP_ORIGIN}/callback?code=gh_no_offline&state=${encodeURIComponent(st)}`,
        { headers: { Cookie: jar.header() } },
      ),
      env,
      createExecCtx(),
    );
    const code =
      new URL(cb.headers.get("Location") ?? "").searchParams.get("code") ?? "";

    const tokRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: ANTIGRAVITY_CLOUD_CALLBACK,
          client_id: client.client_id,
          code_verifier: codeVerifier,
          resource: `${MCP_ORIGIN}/mcp`,
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(tokRes.status).toBe(200);
    const tok = (await tokRes.json()) as {
      access_token: string;
      refresh_token?: string;
    };
    expect(tok.access_token.length).toBeGreaterThan(16);
    expect(tok.refresh_token).toBeUndefined();
  });

  it("Codex PR #12 regressions: refuses to auto-select a single writable repo when discovery is truncated", async () => {
    const kv = new TestKv();
    const env = createTestEnv(kv);
    const app = createWorkerApp({
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: createMockGitHubFetch({
            installationCount: 21, // Exceeds MAX_INSTALLATIONS_SCAN (20) -> truncated: true
            repos: [
              {
                id: 601,
                fullName: "kaaloo/agent-memory",
                defaultBranch: "main",
                private: true,
                canWrite: true,
              },
            ],
          }),
        }),
    });

    const client = await registerDcrClient(app, env, {
      clientName: "Antigravity Cloud",
      redirectUris: [ANTIGRAVITY_CLOUD_CALLBACK],
    });
    const codeChallenge = await sha256Base64Url(
      "trunc_verifier_abcdefghijklmnopqrstuvwxyz_0123456",
    );
    const jar = new CookieJar();

    const authUrl = new URL(`${MCP_ORIGIN}/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", ANTIGRAVITY_CLOUD_CALLBACK);
    authUrl.searchParams.set("state", "trunc-state");
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", `${MCP_ORIGIN}/mcp`);

    const c = await app.fetch(new Request(authUrl), env, createExecCtx());
    jar.ingest(c);
    const h = extractHiddenInput(await c.text(), "handle");
    const a = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: new URLSearchParams({
          handle: h,
          decision: "approve",
          scope: "memory:read",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    jar.ingest(a);
    const st =
      new URL(a.headers.get("Location") ?? "").searchParams.get("state") ?? "";

    // Callback MUST show the picker with truncation warning instead of 302 auto-selecting
    const cbRes = await app.fetch(
      new Request(
        `${MCP_ORIGIN}/callback?code=gh_trunc&state=${encodeURIComponent(st)}`,
        { headers: { Cookie: jar.header() } },
      ),
      env,
      createExecCtx(),
    );
    expect(cbRes.status).toBe(200);
    jar.ingest(cbRes);
    const cbHtml = await cbRes.text();
    expect(cbHtml).toContain("kaaloo/agent-memory");
    expect(cbHtml).toContain("first batch of accessible repositories");
    const pickerHandle = extractHiddenInput(cbHtml, "handle");

    // Refresh MUST also keep showing the picker while truncated === true
    const refreshRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/select-repo`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: new URLSearchParams({
          handle: pickerHandle,
          action: "refresh",
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(refreshRes.status).toBe(200);
    expect(await refreshRes.text()).toContain(
      "first batch of accessible repositories",
    );
  });

  it("Codex PR #12 regressions: shares refresh single-flight across concurrent tokenExchangeCallback invocations", async () => {
    const kv = new TestKv();
    const env = createTestEnv(kv);
    let nowMs = 1_760_000_000_000;
    let refreshCalls = 0;
    let releaseFirstRefresh: () => void = () => {};
    const firstRefreshGate = new Promise<void>((resolve) => {
      releaseFirstRefresh = resolve;
    });

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: createMockGitHubFetch({
            repos: [
              {
                id: 701,
                fullName: "kaaloo/agent-memory",
                defaultBranch: "main",
                private: true,
                canWrite: true,
              },
            ],
            refreshHandler: async () => {
              refreshCalls += 1;
              if (refreshCalls === 1) {
                await firstRefreshGate;
                return Response.json({
                  access_token: "ghu_coalesced_access",
                  expires_in: 28_800,
                  refresh_token: "ghr_coalesced_refresh",
                  refresh_token_expires_in: 15_552_000,
                });
              }
              // Simulate GitHub single-use refresh token rejection if a second concurrent call slips through
              return Response.json({
                error: "bad_refresh_token",
                error_description: "Refresh token already rotated.",
              });
            },
          }),
          now: () => nowMs,
        }),
    });

    const client = await registerDcrClient(app, env, {
      clientName: "Antigravity Cloud",
      redirectUris: [ANTIGRAVITY_CLOUD_CALLBACK],
    });
    const codeVerifier = "coalesce_verifier_abcdefghijklmnopqrstuvwxyz_012345";
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const jar = new CookieJar();

    const authUrl = new URL(`${MCP_ORIGIN}/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", ANTIGRAVITY_CLOUD_CALLBACK);
    authUrl.searchParams.set("scope", "memory:read offline_access");
    authUrl.searchParams.set("state", "coalesce-state");
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", `${MCP_ORIGIN}/mcp`);

    const c = await app.fetch(new Request(authUrl), env, createExecCtx());
    jar.ingest(c);
    const h = extractHiddenInput(await c.text(), "handle");
    const approveForm = new URLSearchParams();
    approveForm.append("handle", h);
    approveForm.append("decision", "approve");
    approveForm.append("scope", "memory:read");
    approveForm.append("scope", "offline_access");
    const a = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: approveForm.toString(),
      }),
      env,
      createExecCtx(),
    );
    jar.ingest(a);
    const st =
      new URL(a.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    const cb = await app.fetch(
      new Request(
        `${MCP_ORIGIN}/callback?code=gh_coalesce&state=${encodeURIComponent(st)}`,
        { headers: { Cookie: jar.header() } },
      ),
      env,
      createExecCtx(),
    );
    const code =
      new URL(cb.headers.get("Location") ?? "").searchParams.get("code") ?? "";

    const tokRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: ANTIGRAVITY_CLOUD_CALLBACK,
          client_id: client.client_id,
          code_verifier: codeVerifier,
          resource: `${MCP_ORIGIN}/mcp`,
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    const { refresh_token } = (await tokRes.json()) as {
      refresh_token: string;
    };

    // Advance 8 hours so GitHub access token needs refresh, then trigger TWO concurrent outer refresh requests
    nowMs += 8 * 60 * 60 * 1000;
    const callRefresh = () =>
      app.fetch(
        new Request(`${MCP_ORIGIN}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token,
            client_id: client.client_id,
            resource: `${MCP_ORIGIN}/mcp`,
          }).toString(),
        }),
        env,
        createExecCtx(),
      );

    const p1 = callRefresh();
    const p2 = callRefresh();
    await Promise.resolve();
    await Promise.resolve();
    releaseFirstRefresh();
    const [r1, r2] = await Promise.all([p1, p2]);

    // Single-flight ensures GitHub refresh endpoint was called ONCE and NEITHER revoked the grant
    expect(refreshCalls).toBe(1);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect([...kv.data.keys()].some((k) => k.startsWith("gh_tok:"))).toBe(true);
  });

  it("Codex PR #12 regressions: persists purgeExpiredData cursor across scheduled invocations and cleans up orphaned tokens after >250 grants", async () => {
    const kv = new TestKv();
    const env = createTestEnv(kv);
    const app = createWorkerApp();

    // Register a live client so the 260 live grants survive and fill more than 5 batches of 50
    const client = await registerDcrClient(app, env, {
      clientName: "Antigravity Cloud",
      redirectUris: [ANTIGRAVITY_CLOUD_CALLBACK],
    });
    const futureExp = Math.floor(Date.now() / 1000) + 86_400;
    for (let i = 0; i < 260; i += 1) {
      const id = String(i).padStart(4, "0");
      await kv.put(
        `grant:u1:g${id}`,
        JSON.stringify({
          id: `g${id}`,
          clientId: client.client_id,
          userId: "u1",
          scope: ["memory:read"],
          metadata: {},
          encryptedProps: "enc",
          createdAt: futureExp - 1000,
          expiresAt: futureExp,
        }),
      );
    }
    // Add an orphaned token whose grant does not exist (reachable only after the grant sweep finishes)
    await kv.put(
      "token:u1:missing-grant:orphan1",
      JSON.stringify({
        id: "orphan1",
        grantId: "missing-grant",
        userId: "u1",
        createdAt: futureExp - 1000,
        expiresAt: futureExp,
        wrappedEncryptionKey: "k",
        grant: {
          clientId: client.client_id,
          scope: ["memory:read"],
          encryptedProps: "enc",
        },
      }),
    );

    // First scheduled invocation checks 250 grants (5 batches x 50), saves cursor, orphan still present
    await app.scheduled({} as ScheduledController, env, createExecCtx());
    expect(kv.data.has("lasting-trace:purge_cursor:v1")).toBe(true);
    expect(kv.data.has("token:u1:missing-grant:orphan1")).toBe(true);

    // Second scheduled invocation resumes from persisted cursor, finishes grants + purges orphan, clears cursor
    await app.scheduled({} as ScheduledController, env, createExecCtx());
    expect(kv.data.has("token:u1:missing-grant:orphan1")).toBe(false);
    expect(kv.data.has("lasting-trace:purge_cursor:v1")).toBe(false);
  });

  it("offers offline_access on consent by default when MCP clients only request resource scopes", async () => {
    const kv = new TestKv();
    const env = createTestEnv(kv);
    const app = createWorkerApp({
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: createMockGitHubFetch({
            repos: [
              {
                id: 701,
                fullName: "kaaloo/agent-memory",
                defaultBranch: "main",
                private: true,
                canWrite: true,
              },
            ],
          }),
        }),
    });

    const client = await registerDcrClient(app, env, {
      clientName: "Google Antigravity",
      redirectUris: [ANTIGRAVITY_CLOUD_CALLBACK],
    });

    // 1. Read-only client requesting only `memory:read` sees `offline_access` but NOT `memory:write`
    const roVerifier = "ro_offline_verifier_abcdefghijklmnopqrstuvwxyz_01234";
    const roChallenge = await sha256Base64Url(roVerifier);
    const roAuthUrl = new URL(`${MCP_ORIGIN}/authorize`);
    roAuthUrl.searchParams.set("response_type", "code");
    roAuthUrl.searchParams.set("client_id", client.client_id);
    roAuthUrl.searchParams.set("redirect_uri", ANTIGRAVITY_CLOUD_CALLBACK);
    roAuthUrl.searchParams.set("scope", "memory:read");
    roAuthUrl.searchParams.set("state", "ro-state");
    roAuthUrl.searchParams.set("code_challenge", roChallenge);
    roAuthUrl.searchParams.set("code_challenge_method", "S256");
    roAuthUrl.searchParams.set("resource", `${MCP_ORIGIN}/mcp`);

    const roConsent = await app.fetch(
      new Request(roAuthUrl),
      env,
      createExecCtx(),
    );
    expect(roConsent.status).toBe(200);
    const roHtml = await roConsent.text();
    expect(roHtml).toContain('value="memory:read" checked');
    expect(roHtml).toContain('value="offline_access" checked');
    expect(roHtml).not.toContain('value="memory:write"');

    // 2. Typical MCP client (e.g. agy) discovering resource scopes `memory:read memory:write`
    //    omits `offline_access`, yet consent offers all 3 checkboxes checked and issues a refresh_token
    const rwVerifier = "rw_offline_verifier_abcdefghijklmnopqrstuvwxyz_01234";
    const rwChallenge = await sha256Base64Url(rwVerifier);
    const jar = new CookieJar();
    const rwAuthUrl = new URL(`${MCP_ORIGIN}/authorize`);
    rwAuthUrl.searchParams.set("response_type", "code");
    rwAuthUrl.searchParams.set("client_id", client.client_id);
    rwAuthUrl.searchParams.set("redirect_uri", ANTIGRAVITY_CLOUD_CALLBACK);
    rwAuthUrl.searchParams.set("scope", "memory:read memory:write");
    rwAuthUrl.searchParams.set("state", "agy-state");
    rwAuthUrl.searchParams.set("code_challenge", rwChallenge);
    rwAuthUrl.searchParams.set("code_challenge_method", "S256");
    rwAuthUrl.searchParams.set("resource", `${MCP_ORIGIN}/mcp`);

    const rwConsent = await app.fetch(
      new Request(rwAuthUrl),
      env,
      createExecCtx(),
    );
    expect(rwConsent.status).toBe(200);
    jar.ingest(rwConsent);
    const rwHtml = await rwConsent.text();
    expect(rwHtml).toContain('value="memory:read" checked');
    expect(rwHtml).toContain('value="memory:write" checked');
    expect(rwHtml).toContain('value="offline_access" checked');

    const handle = extractHiddenInput(rwHtml, "handle");
    const approveForm = new URLSearchParams();
    approveForm.append("handle", handle);
    approveForm.append("decision", "approve");
    approveForm.append("scope", "memory:read");
    approveForm.append("scope", "memory:write");
    approveForm.append("scope", "offline_access");

    const approveRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: jar.header(),
        },
        body: approveForm.toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(approveRes.status).toBe(302);
    jar.ingest(approveRes);
    const ghState =
      new URL(approveRes.headers.get("Location") ?? "").searchParams.get(
        "state",
      ) ?? "";

    const cbRes = await app.fetch(
      new Request(
        `${MCP_ORIGIN}/callback?code=gh_code_agy&state=${encodeURIComponent(ghState)}`,
        { headers: { Cookie: jar.header() } },
      ),
      env,
      createExecCtx(),
    );
    expect(cbRes.status).toBe(302);
    const clientRedirect = new URL(cbRes.headers.get("Location") ?? "");
    expect(clientRedirect.origin + clientRedirect.pathname).toBe(
      ANTIGRAVITY_CLOUD_CALLBACK,
    );
    const authCode = clientRedirect.searchParams.get("code") ?? "";
    expect(authCode.length).toBeGreaterThan(8);

    const tokenRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: client.client_id,
          code: authCode,
          redirect_uri: ANTIGRAVITY_CLOUD_CALLBACK,
          code_verifier: rwVerifier,
          resource: `${MCP_ORIGIN}/mcp`,
        }).toString(),
      }),
      env,
      createExecCtx(),
    );
    expect(tokenRes.status).toBe(200);
    const tokenBody = (await tokenRes.json()) as {
      access_token: string;
      refresh_token?: string;
      scope: string;
    };
    expect(tokenBody.scope).toBe("memory:read memory:write offline_access");
    expect(typeof tokenBody.refresh_token).toBe("string");
    expect((tokenBody.refresh_token ?? "").length).toBeGreaterThan(16);
  });
});
