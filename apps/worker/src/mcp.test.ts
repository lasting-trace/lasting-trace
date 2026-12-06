import { describe, expect, it } from "bun:test";
import {
  ANTIGRAVITY_CLOUD_CALLBACK,
  base64ToUtf8,
  bytesToBase64,
  createWorkerApp,
  GitHubClient,
  type KVNamespaceLike,
  type KVNamespaceListOptions,
  type KVNamespaceListResult,
  type KVNamespacePutOptions,
  MAX_MCP_REQUEST_BYTES,
  MCP_PROTOCOL_VERSION,
  type RateLimitLike,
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

class MemoryKv implements KVNamespaceLike {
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
    this.data.set(key, {
      value,
      ...(options?.metadata !== undefined
        ? { metadata: options.metadata }
        : {}),
      ...(options?.expiration !== undefined
        ? { expiration: options.expiration }
        : {}),
    });
  }

  async delete(key: string): Promise<void> {
    this.deleteCount += 1;
    this.data.delete(key);
  }

  async list(options?: KVNamespaceListOptions): Promise<KVNamespaceListResult> {
    const prefix = options?.prefix ?? "";
    const limit = options?.limit ?? 1000;
    const matching = [...this.data.entries()]
      .filter(([name]) => name.startsWith(prefix))
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(0, limit)
      .map(([name, entry]) => ({
        name,
        ...(entry.expiration !== undefined
          ? { expiration: entry.expiration }
          : {}),
        ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
      }));
    return { keys: matching, list_complete: true };
  }
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  ingest(response: Response): void {
    for (const raw of response.headers.getSetCookie()) {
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
}

function makeOid(counter: number): string {
  return counter.toString(16).padStart(40, "a");
}

interface SimulatedBlob {
  readonly content: string;
  readonly isBinary: boolean;
}

class FakeGitHubRepoServer {
  readonly files = new Map<string, SimulatedBlob>();
  readonly tags = new Map<string, string>();
  readonly blobsBySha = new Map<string, SimulatedBlob>();
  commitSeq = 0;
  headOid: string | null = null;
  writeCount = 0;
  readFileGraphqlCount = 0;
  truncatedTree = false;
  failNextCommitConflict = false;
  failNextCommitStatus: number | null = null;

  private rebuildBlobIndex(): Array<{
    readonly path: string;
    readonly type: "blob";
    readonly sha: string;
    readonly size: number;
  }> {
    this.blobsBySha.clear();
    const entries: Array<{
      readonly path: string;
      readonly type: "blob";
      readonly sha: string;
      readonly size: number;
    }> = [];
    let idx = 1;
    for (const [path, blob] of [...this.files.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const sha = idx.toString(16).padStart(40, "b");
      idx += 1;
      this.blobsBySha.set(sha, blob);
      entries.push({
        path,
        type: "blob",
        sha,
        size: new TextEncoder().encode(blob.content).byteLength,
      });
    }
    return entries;
  }

  readonly fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const parsed = new URL(url);
    const method = (init?.method ?? "GET").toUpperCase();

    if (parsed.pathname === "/login/oauth/access_token") {
      return Response.json({
        access_token: "ghu_live_token_1",
        expires_in: 28_800,
        refresh_token: "ghr_live_refresh_1",
        refresh_token_expires_in: 15_552_000,
      });
    }

    if (parsed.pathname === "/user") {
      return Response.json({
        id: 4242,
        login: "kaaloo",
        name: "Luis",
        avatar_url: null,
      });
    }

    if (parsed.pathname === "/user/installations") {
      return Response.json({
        installations: [
          { id: 7001, permissions: { contents: "write", metadata: "read" } },
        ],
      });
    }

    if (parsed.pathname === "/user/installations/7001/repositories") {
      return Response.json({
        repositories: [
          {
            id: 901,
            name: "agent-memory",
            full_name: "kaaloo/agent-memory",
            private: true,
            default_branch: "main",
            owner: { login: "kaaloo" },
            permissions: { push: true, pull: true, admin: true },
          },
        ],
      });
    }

    if (parsed.pathname === "/repos/kaaloo/agent-memory" && method === "GET") {
      return Response.json({
        id: 901,
        name: "agent-memory",
        full_name: "kaaloo/agent-memory",
        private: true,
        default_branch: "main",
        owner: { login: "kaaloo" },
        permissions: { push: true, pull: true, admin: true },
      });
    }

    if (
      parsed.pathname === "/repos/kaaloo/agent-memory/git/ref/heads/main" &&
      method === "GET"
    ) {
      if (this.headOid === null) {
        return Response.json(
          { message: "Git Repository is empty." },
          { status: 409 },
        );
      }
      return Response.json({
        ref: "refs/heads/main",
        object: { sha: this.headOid },
      });
    }

    if (
      parsed.pathname.startsWith("/repos/kaaloo/agent-memory/git/trees/") &&
      method === "GET"
    ) {
      const tree = this.rebuildBlobIndex();
      return Response.json({
        sha: this.headOid,
        tree,
        truncated: this.truncatedTree,
      });
    }

    if (
      parsed.pathname.startsWith("/repos/kaaloo/agent-memory/contents/") &&
      method === "PUT"
    ) {
      const relPath = decodeURIComponent(
        parsed.pathname.slice("/repos/kaaloo/agent-memory/contents/".length),
      );
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        content: string;
      };
      this.files.set(relPath, {
        content: base64ToUtf8(body.content),
        isBinary: false,
      });
      this.commitSeq += 1;
      this.writeCount += 1;
      this.headOid = makeOid(this.commitSeq);
      return Response.json(
        {
          commit: {
            sha: this.headOid,
            html_url: `https://github.com/kaaloo/agent-memory/commit/${this.headOid}`,
          },
        },
        { status: 201 },
      );
    }

    if (
      parsed.pathname === "/repos/kaaloo/agent-memory/git/refs" &&
      method === "POST"
    ) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        ref: string;
        sha: string;
      };
      if (this.tags.has(body.ref)) {
        return Response.json(
          { message: "Reference already exists" },
          { status: 422 },
        );
      }
      this.tags.set(body.ref, body.sha);
      this.writeCount += 1;
      return Response.json(
        { ref: body.ref, object: { sha: body.sha } },
        { status: 201 },
      );
    }

    if (parsed.pathname === "/graphql" && method === "POST") {
      const { query, variables } = JSON.parse(String(init?.body ?? "{}")) as {
        query: string;
        variables: Record<string, unknown>;
      };

      if (query.includes("query ReadMemoryFile")) {
        this.readFileGraphqlCount += 1;
        const expression = String(variables.expression ?? "");
        const colonIdx = expression.indexOf(":");
        const relPath = colonIdx >= 0 ? expression.slice(colonIdx + 1) : "";

        const ref =
          this.headOid !== null ? { target: { oid: this.headOid } } : null;
        const exact = this.files.get(relPath);
        if (exact !== undefined) {
          return Response.json({
            data: {
              repository: {
                ref,
                object: {
                  __typename: "Blob",
                  oid: makeOid(999),
                  byteSize: new TextEncoder().encode(exact.content).byteLength,
                  isBinary: exact.isBinary,
                  text: exact.isBinary ? null : exact.content,
                },
              },
            },
          });
        }

        const dirPrefix = `${relPath}/`;
        const isDir = [...this.files.keys()].some((k) =>
          k.startsWith(dirPrefix),
        );
        return Response.json({
          data: {
            repository: {
              ref,
              object: isDir ? { __typename: "Tree", oid: makeOid(888) } : null,
            },
          },
        });
      }

      if (query.includes("query FetchMemoryBlobs")) {
        const repoObj: Record<string, unknown> = {};
        for (const [varName, oidVal] of Object.entries(variables)) {
          if (!varName.startsWith("oid")) {
            continue;
          }
          const idx = varName.slice(3);
          const blob = this.blobsBySha.get(String(oidVal));
          if (blob !== undefined) {
            repoObj[`b${idx}`] = {
              isBinary: blob.isBinary,
              text: blob.isBinary ? null : blob.content,
            };
          } else {
            repoObj[`b${idx}`] = null;
          }
        }
        return Response.json({ data: { repository: repoObj } });
      }

      if (query.includes("mutation CreateSignedMemoryCommit")) {
        if (this.failNextCommitStatus !== null) {
          const status = this.failNextCommitStatus;
          this.failNextCommitStatus = null;
          return Response.json(
            { message: "Simulated upstream outage" },
            { status },
          );
        }
        const inputObj = variables.input as {
          expectedHeadOid: string;
          fileChanges: {
            additions?: Array<{ path: string; contents: string }>;
            deletions?: Array<{ path: string }>;
          };
        };

        if (
          this.failNextCommitConflict ||
          this.headOid === null ||
          inputObj.expectedHeadOid !== this.headOid
        ) {
          this.failNextCommitConflict = false;
          return Response.json({
            errors: [
              {
                type: "UNPROCESSABLE",
                message: `Expected branch to point to "${inputObj.expectedHeadOid}" but is at ${this.headOid ?? "none"}`,
              },
            ],
          });
        }

        for (const add of inputObj.fileChanges.additions ?? []) {
          this.files.set(add.path, {
            content: base64ToUtf8(add.contents),
            isBinary: false,
          });
        }
        for (const del of inputObj.fileChanges.deletions ?? []) {
          this.files.delete(del.path);
        }
        this.commitSeq += 1;
        this.writeCount += 1;
        this.headOid = makeOid(this.commitSeq);
        return Response.json({
          data: {
            createCommitOnBranch: {
              commit: {
                oid: this.headOid,
                url: `https://github.com/kaaloo/agent-memory/commit/${this.headOid}`,
                committedDate: "2026-12-01T20:00:00Z",
                signature: { isValid: true, state: "VALID" },
              },
            },
          },
        });
      }
    }

    return new Response(`Unhandled GitHub ${method} ${url}`, { status: 404 });
  };
}

function createExecCtx(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

function createTestEnv(kv: MemoryKv, rateLimiter?: RateLimitLike): WorkerEnv {
  return {
    OAUTH_KV: kv,
    ...(rateLimiter !== undefined ? { MCP_RATE_LIMITER: rateLimiter } : {}),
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

function extractHiddenInput(html: string, name: string): string {
  const re = new RegExp(`name="${name}"\\s+value="([^"]+)"`, "i");
  const match = re.exec(html);
  if (match?.[1] === undefined) {
    throw new Error(`Missing hidden input ${name}`);
  }
  return match[1];
}

async function authorizeAndGetAccessToken(
  app: ReturnType<typeof createWorkerApp>,
  env: WorkerEnv,
  scopes: readonly string[],
): Promise<string> {
  const dcrRes = await app.fetch(
    new Request(`${MCP_ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Antigravity Cloud",
        redirect_uris: [ANTIGRAVITY_CLOUD_CALLBACK],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
    env,
    createExecCtx(),
  );
  const { client_id } = (await dcrRes.json()) as { client_id: string };

  const codeVerifier = "mcp_e2e_verifier_abcdefghijklmnopqrstuvwxyz_0123456";
  const codeChallenge = await sha256Base64Url(codeVerifier);
  const jar = new CookieJar();

  const authUrl = new URL(`${MCP_ORIGIN}/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", client_id);
  authUrl.searchParams.set("redirect_uri", ANTIGRAVITY_CLOUD_CALLBACK);
  authUrl.searchParams.set("scope", scopes.join(" "));
  authUrl.searchParams.set("state", "mcp-e2e");
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", `${MCP_ORIGIN}/mcp`);

  const consentRes = await app.fetch(
    new Request(authUrl),
    env,
    createExecCtx(),
  );
  jar.ingest(consentRes);
  const handle = extractHiddenInput(await consentRes.text(), "handle");

  const form = new URLSearchParams();
  form.append("handle", handle);
  form.append("decision", "approve");
  for (const s of scopes) {
    form.append("scope", s);
  }
  const approveRes = await app.fetch(
    new Request(`${MCP_ORIGIN}/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: jar.header(),
      },
      body: form.toString(),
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
      `${MCP_ORIGIN}/callback?code=gh_mcp_code&state=${encodeURIComponent(upstreamState)}`,
      { headers: { Cookie: jar.header() } },
    ),
    env,
    createExecCtx(),
  );
  const authCode =
    new URL(cbRes.headers.get("Location") ?? "").searchParams.get("code") ?? "";

  const tokRes = await app.fetch(
    new Request(`${MCP_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: ANTIGRAVITY_CLOUD_CALLBACK,
        client_id,
        code_verifier: codeVerifier,
        resource: `${MCP_ORIGIN}/mcp`,
      }).toString(),
    }),
    env,
    createExecCtx(),
  );
  const body = (await tokRes.json()) as { access_token: string };
  return body.access_token;
}

async function rpcCall(
  app: ReturnType<typeof createWorkerApp>,
  env: WorkerEnv,
  token: string,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  return await app.fetch(
    new Request(`${MCP_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
        ...extraHeaders,
      },
      body: typeof payload === "string" ? payload : JSON.stringify(payload),
    }),
    env,
    createExecCtx(),
  );
}

describe("Worker Layer 3 — Streamable HTTP /mcp & all 8 MemFS v2 MCP tools", () => {
  it("handles MCP Streamable HTTP lifecycle, protocol guards, rate limiting, and strict unknown-key rejection with 0 KV writes", async () => {
    const kv = new MemoryKv();
    const ghServer = new FakeGitHubRepoServer();
    let allowRateLimit = true;
    const rateLimiter: RateLimitLike = {
      async limit() {
        return { success: allowRateLimit };
      },
    };
    const env = createTestEnv(kv, rateLimiter);
    const nowMs = Date.UTC(2026, 11, 1, 20, 30, 0);

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: ghServer.fetchImpl,
          now: () => nowMs,
        }),
    });

    const token = await authorizeAndGetAccessToken(app, env, [
      "memory:read",
      "memory:write",
    ]);
    const putsBefore = kv.putCount;
    const deletesBefore = kv.deleteCount;

    // GET /mcp and DELETE /mcp -> 405 on stateless server
    const getRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/mcp`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      }),
      env,
      createExecCtx(),
    );
    expect(getRes.status).toBe(405);

    const delRes = await app.fetch(
      new Request(`${MCP_ORIGIN}/mcp`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      }),
      env,
      createExecCtx(),
    );
    expect(delRes.status).toBe(405);

    // Header validation: 406 Accept, 415 Content-Type, 400 unsupported protocol version
    expect(
      (
        await rpcCall(
          app,
          env,
          token,
          { jsonrpc: "2.0", id: 1, method: "ping" },
          { Accept: "text/html" },
        )
      ).status,
    ).toBe(406);

    expect(
      (
        await rpcCall(
          app,
          env,
          token,
          { jsonrpc: "2.0", id: 1, method: "ping" },
          { "Content-Type": "text/plain" },
        )
      ).status,
    ).toBe(415);

    expect(
      (
        await rpcCall(
          app,
          env,
          token,
          { jsonrpc: "2.0", id: 1, method: "ping" },
          { "MCP-Protocol-Version": "2020-01-01" },
        )
      ).status,
    ).toBe(400);

    // Malformed JSON and batch array rejected per MCP 2026-07-28
    expect((await rpcCall(app, env, token, "{bad-json")).status).toBe(400);
    expect(
      (
        await rpcCall(app, env, token, [
          { jsonrpc: "2.0", id: 1, method: "ping" },
        ])
      ).status,
    ).toBe(400);

    // Oversized body > 2 MiB -> 413
    const hugeBody = "x".repeat(MAX_MCP_REQUEST_BYTES + 16);
    expect((await rpcCall(app, env, token, hugeBody)).status).toBe(413);

    // initialize -> 200 with 2026-07-28 capabilities & serverInfo
    const initRes = await rpcCall(app, env, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {} },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("MCP-Protocol-Version")).toBe(
      MCP_PROTOCOL_VERSION,
    );
    const initJson = (await initRes.json()) as {
      result: {
        protocolVersion: string;
        serverInfo: { name: string };
      };
    };
    expect(initJson.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(initJson.result.serverInfo.name).toBe("lasting-trace");

    // notifications/initialized -> 202 Accepted
    const notifRes = await rpcCall(app, env, token, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notifRes.status).toBe(202);

    // ping -> {}
    const pingRes = await rpcCall(app, env, token, {
      jsonrpc: "2.0",
      id: 2,
      method: "ping",
    });
    expect(pingRes.status).toBe(200);
    expect(((await pingRes.json()) as { result: unknown }).result).toEqual({});

    // tools/list -> all 8 tools
    const listRes = await rpcCall(app, env, token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listJson.result.tools.map((t) => t.name)).toEqual([
      "boot",
      "read",
      "commit",
      "search",
      "list",
      "doctor",
      "init",
      "tag_backup",
    ]);

    // Typo guard: camelCase `dryRun` instead of `dry_run` is rejected with -32602 (never silently commits!)
    const typoRes = await rpcCall(app, env, token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "commit",
        arguments: {
          message: "should not commit",
          writes: [{ path: "human.md", content: "x" }],
          dryRun: true,
        },
      },
    });
    expect(typoRes.status).toBe(200);
    const typoJson = (await typoRes.json()) as {
      error?: { code: number; message: string };
    };
    expect(typoJson.error?.code).toBe(-32602);
    expect(typoJson.error?.message).toContain("dryRun");
    expect(ghServer.writeCount).toBe(0);

    // Rate limiting -> 429 with Retry-After
    allowRateLimit = false;
    const rlRes = await rpcCall(app, env, token, {
      jsonrpc: "2.0",
      id: 5,
      method: "ping",
    });
    expect(rlRes.status).toBe(429);
    expect(rlRes.headers.get("Retry-After")).toBe("60");
    allowRateLimit = true;

    // Free-tier KV invariant: ZERO KV writes across all steady-state MCP traffic!
    expect(kv.putCount).toBe(putsBefore);
    expect(kv.deleteCount).toBe(deletesBefore);
  });

  it("executes full end-to-end MemFS v2 lifecycle across all 8 tools including skills/** parity and 0 KV writes", async () => {
    const kv = new MemoryKv();
    const ghServer = new FakeGitHubRepoServer();
    const env = createTestEnv(kv);
    const nowMs = Date.UTC(2026, 11, 1, 20, 45, 30);

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: ghServer.fetchImpl,
          now: () => nowMs,
        }),
    });

    const token = await authorizeAndGetAccessToken(app, env, [
      "memory:read",
      "memory:write",
    ]);
    const kvPutsAfterAuth = kv.putCount;
    const kvDeletesAfterAuth = kv.deleteCount;

    const callTool = async (
      name: string,
      args: Record<string, unknown> = {},
    ) => {
      const res = await rpcCall(app, env, token, {
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent?: Record<string, unknown>;
        };
      };
      return body.result;
    };

    // 1. Empty repo: boot guides to init, commit rejects cleanly
    const emptyBoot = await callTool("boot");
    expect(emptyBoot.isError).toBeUndefined();
    expect(emptyBoot.structuredContent?.isEmpty).toBe(true);

    const emptyCommit = await callTool("commit", {
      message: "cannot commit to empty repo",
      writes: [{ path: "human.md", content: "hi" }],
    });
    expect(emptyCommit.isError).toBe(true);
    expect(emptyCommit.structuredContent?.code).toBe("EMPTY_REPOSITORY");

    // 2. init scaffolds empty repo via bootstrap + atomic signed commit
    const initResult = await callTool("init");
    expect(initResult.isError).toBeUndefined();
    expect(initResult.structuredContent?.initialized).toBe(true);
    expect(initResult.structuredContent?.verified).toBe(true);
    expect(ghServer.files.has(".memfs.config.json")).toBe(true);
    expect(ghServer.files.has("MEMORY.md")).toBe(true);
    expect(ghServer.files.has("human.md")).toBe(true);
    expect(ghServer.files.has("README.markdown")).toBe(true);

    // Re-running init refuses to overwrite existing MemFS repo
    const secondInit = await callTool("init");
    expect(secondInit.isError).toBe(true);
    expect(secondInit.structuredContent?.code).toBe("ALREADY_INITIALIZED");

    // 3. boot renders Letta MemFS v2 XML and doctor passes
    const bootRes = await callTool("boot");
    expect(bootRes.isError).toBeUndefined();
    const prompt = String(bootRes.structuredContent?.prompt ?? "");
    expect(prompt).toContain("<human>");
    expect(prompt).toContain("<persona>");
    expect(prompt).toContain("<workflow>");
    expect(prompt).toContain("<deferred-memory>");
    const headAfterInit = String(bootRes.structuredContent?.headOid ?? "");
    expect(headAfterInit).toHaveLength(40);

    const docRes = await callTool("doctor");
    expect(docRes.isError).toBeUndefined();
    const docReport = docRes.structuredContent?.report as
      | { ok: boolean }
      | undefined;
    expect(docReport?.ok).toBe(true);

    // 4. read single file uses 1 GraphQL call; handles missing, directory, and binary cleanly
    const readCountBefore = ghServer.readFileGraphqlCount;
    const readHuman = await callTool("read", { path: "human.md" });
    expect(readHuman.isError).toBeUndefined();
    expect(ghServer.readFileGraphqlCount).toBe(readCountBefore + 1);
    expect(readHuman.content[0]?.text).toContain("name: human");

    const readMissing = await callTool("read", { path: "projects/nope.md" });
    expect(readMissing.isError).toBe(true);
    expect(readMissing.structuredContent?.kind).toBe("missing");

    const readDir = await callTool("read", { path: "projects" });
    expect(readDir.isError).toBe(true);
    expect(readDir.structuredContent?.kind).toBe("tree");

    // 5. commit(dry_run: true) previews auto-indexed MEMORY.md diff with 0 GitHub writes
    const writesBeforeDry = ghServer.writeCount;
    const newProjectContent = [
      "---",
      "name: lasting-trace",
      "description: Cloudflare Worker + MemFS v2 MCP plugin.",
      "---",
      "",
      "Lasting Trace syncs memory via GitHub GraphQL signed commits.",
      "",
    ].join("\n");

    const dryCommit = await callTool("commit", {
      message: "docs(memory): add lasting-trace project notes",
      writes: [
        { path: "projects/lasting-trace.md", content: newProjectContent },
      ],
      dry_run: true,
    });
    expect(dryCommit.isError).toBeUndefined();
    expect(dryCommit.structuredContent?.dryRun).toBe(true);
    expect(dryCommit.structuredContent?.autoIndexedPaths).toContain(
      "projects/MEMORY.md",
    );
    expect(String(dryCommit.structuredContent?.unifiedDiff ?? "")).toContain(
      "+Lasting Trace syncs memory",
    );
    expect(ghServer.writeCount).toBe(writesBeforeDry);

    // 6. commit rejects stale expectedHeadOid, forbidden .github/workflows, and unopted config edits
    const staleCommit = await callTool("commit", {
      message: "stale head test",
      writes: [
        { path: "projects/lasting-trace.md", content: newProjectContent },
      ],
      expectedHeadOid: "0".repeat(40),
    });
    expect(staleCommit.isError).toBe(true);
    expect(staleCommit.structuredContent?.code).toBe("CONFLICT");

    const workflowCommit = await callTool("commit", {
      message: "forbidden workflow edit",
      writes: [{ path: ".github/workflows/ci.yml", content: "name: bad" }],
    });
    expect(workflowCommit.isError).toBe(true);

    const currentConfigRaw = ghServer.files.get(".memfs.config.json")?.content;
    expect(currentConfigRaw).toBeDefined();
    const currentConfig = JSON.parse(currentConfigRaw ?? "{}") as Record<
      string,
      unknown
    >;
    const updatedConfigContent = `${JSON.stringify(
      { ...currentConfig, maxCoreMemoryCharacters: 28_000 },
      null,
      2,
    )}\n`;

    const blockedConfigCommit = await callTool("commit", {
      message: "config edit without opt-in",
      writes: [{ path: ".memfs.config.json", content: updatedConfigContent }],
    });
    expect(blockedConfigCommit.isError).toBe(true);

    // 7. Live commit publishes signed commit and auto-updates projects/MEMORY.md
    const liveCommit = await callTool("commit", {
      message:
        "docs(memory): add lasting-trace project notes\n\nDetailed body.",
      writes: [
        { path: "projects/lasting-trace.md", content: newProjectContent },
      ],
      expectedHeadOid: headAfterInit,
    });
    expect(liveCommit.isError).toBeUndefined();
    expect(liveCommit.structuredContent?.committed).toBe(true);
    expect(liveCommit.structuredContent?.verified).toBe(true);
    expect(ghServer.files.get("projects/MEMORY.md")?.content).toContain(
      "projects/lasting-trace.md",
    );

    // Config change succeeds with explicit allow_config_change: true
    const allowedConfigCommit = await callTool("commit", {
      message: "chore(memfs): adjust core budget",
      writes: [{ path: ".memfs.config.json", content: updatedConfigContent }],
      allow_config_change: true,
    });
    expect(allowedConfigCommit.isError).toBeUndefined();
    expect(allowedConfigCommit.structuredContent?.committed).toBe(true);

    // 8. skills/** parity: commit, read, list, search — and excluded from boot & MEMORY.md
    const skillCommit = await callTool("commit", {
      message: "feat(skills): add canonical git-signed-commits skill",
      writes: [
        {
          path: "skills/git-signed/SKILL.md",
          content:
            "---\nname: git-signed\ndescription: Signed commits helper\nextra_field: allowed-in-skills\n---\n\nAlways use createCommitOnBranch.\n",
        },
      ],
    });
    expect(skillCommit.isError).toBeUndefined();
    expect(skillCommit.structuredContent?.committed).toBe(true);

    const readSkill = await callTool("read", {
      path: "skills/git-signed/SKILL.md",
    });
    expect(readSkill.isError).toBeUndefined();
    expect(readSkill.content[0]?.text).toContain("createCommitOnBranch");

    const bootWithSkills = await callTool("boot");
    expect(
      String(bootWithSkills.structuredContent?.prompt ?? ""),
    ).not.toContain("git-signed");

    const listOnlySkills = await callTool("list", { prefix: "skills/" });
    expect(listOnlySkills.structuredContent?.count).toBe(1);

    const listNoSkills = await callTool("list", { include_skills: false });
    const noSkillEntries = (listNoSkills.structuredContent?.entries ??
      []) as Array<{ path: string }>;
    const noSkillPaths = noSkillEntries.map((e) => e.path);
    expect(noSkillPaths.some((p) => p.startsWith("skills/"))).toBe(false);

    // 9. search supports literal + linear-time regex and respects include_skills
    const searchAll = await callTool("search", {
      query: "createCommitOnBranch",
      include_skills: true,
    });
    expect(searchAll.structuredContent?.count).toBe(1);

    const searchNoSkills = await callTool("search", {
      query: "createCommitOnBranch",
      include_skills: false,
    });
    expect(searchNoSkills.structuredContent?.count).toBe(0);

    const searchRegex = await callTool("search", {
      query: "GraphQL\\s+signed",
      regex: true,
    });
    expect(searchRegex.structuredContent?.count).toBe(1);

    // 10. tag_backup creates UTC backup tag and rejects duplicate tag name
    const tagRes = await callTool("tag_backup");
    expect(tagRes.isError).toBeUndefined();
    expect(tagRes.structuredContent?.tagName).toBe("backup/20261201-204530");
    expect(tagRes.structuredContent?.ref).toBe(
      "refs/tags/backup/20261201-204530",
    );

    const dupTagRes = await callTool("tag_backup", {
      tag_name: "backup/20261201-204530",
    });
    expect(dupTagRes.isError).toBe(true);
    expect(dupTagRes.structuredContent?.code).toBe("CONFLICT");

    // 0 KV writes across the entire 10-step MCP session!
    expect(kv.putCount).toBe(kvPutsAfterAuth);
    expect(kv.deleteCount).toBe(kvDeletesAfterAuth);
  });

  it("enforces OAuth scope step-up (403 insufficient_scope) on write tools and revokes dead grants on GitHubAuthExpiredError (401)", async () => {
    const kv = new MemoryKv();
    const ghServer = new FakeGitHubRepoServer();
    const env = createTestEnv(kv);
    const nowMs = Date.UTC(2026, 11, 1, 21, 0, 0);

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: ghServer.fetchImpl,
          now: () => nowMs,
        }),
    });

    // Authorize read-only token (memory:read ONLY)
    const readOnlyToken = await authorizeAndGetAccessToken(app, env, [
      "memory:read",
    ]);

    // Read tool works
    const bootRes = await rpcCall(app, env, readOnlyToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "boot", arguments: {} },
    });
    expect(bootRes.status).toBe(200);

    // commit(dry_run: true) works with read-only scope
    const dryRes = await rpcCall(app, env, readOnlyToken, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "commit",
        arguments: {
          message: "preview",
          writes: [{ path: "human.md", content: "x" }],
          dry_run: true,
        },
      },
    });
    expect(dryRes.status).toBe(200);

    // Write tools (`commit` live, `init`, `tag_backup`) return 403 insufficient_scope with RFC 6750 challenge
    for (const [toolName, args] of [
      ["init", {}],
      ["tag_backup", {}],
      [
        "commit",
        {
          message: "write attempt",
          writes: [{ path: "human.md", content: "x" }],
        },
      ],
    ] as const) {
      const res = await rpcCall(app, env, readOnlyToken, {
        jsonrpc: "2.0",
        id: toolName,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      });
      expect(res.status).toBe(403);
      const wwwAuth = res.headers.get("WWW-Authenticate") ?? "";
      expect(wwwAuth).toContain('error="insufficient_scope"');
      expect(wwwAuth).toContain('scope="memory:read memory:write"');
      expect(wwwAuth).toContain(
        `resource_metadata="${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
      );
    }

    // Delete encrypted GitHub token record to simulate terminal GitHubAuthExpiredError
    for (const key of [...kv.data.keys()]) {
      if (key.startsWith("gh_tok:")) {
        await kv.delete(key);
      }
    }

    const expiredRes = await rpcCall(app, env, readOnlyToken, {
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "boot", arguments: {} },
    });
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.headers.get("WWW-Authenticate")).toContain(
      'error="invalid_token"',
    );

    // Outer grant was revoked so subsequent /mcp call is rejected by OAuthProvider itself
    const afterRevoke = await rpcCall(app, env, readOnlyToken, {
      jsonrpc: "2.0",
      id: 100,
      method: "ping",
    });
    expect(afterRevoke.status).toBe(401);
  });

  it("handles non-empty repo init, binary read/commit guards, truncated snapshot refusal, and upstream commit conflict", async () => {
    const kv = new MemoryKv();
    const ghServer = new FakeGitHubRepoServer();
    ghServer.files.set(".gitignore", {
      content: ".DS_Store\n",
      isBinary: false,
    });
    ghServer.files.set("skills/logo/icon.png", {
      content: "\u0000PNG",
      isBinary: true,
    });
    ghServer.commitSeq = 1;
    ghServer.headOid = makeOid(1);

    const env = createTestEnv(kv);
    const nowMs = Date.UTC(2026, 11, 1, 21, 15, 0);

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: ghServer.fetchImpl,
          now: () => nowMs,
        }),
    });

    const token = await authorizeAndGetAccessToken(app, env, [
      "memory:read",
      "memory:write",
    ]);

    const callTool = async (
      name: string,
      args: Record<string, unknown> = {},
    ) => {
      const res = await rpcCall(app, env, token, {
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      });
      expect(res.status).toBe(200);
      return (
        (await res.json()) as {
          result: {
            isError?: boolean;
            content: Array<{ type: string; text: string }>;
            structuredContent?: Record<string, unknown>;
          };
        }
      ).result;
    };

    // 1. Non-empty repo init succeeds without overwriting .gitignore
    const initRes = await callTool("init");
    expect(initRes.isError).toBeUndefined();
    expect(initRes.structuredContent?.initialized).toBe(true);
    expect(ghServer.files.get(".gitignore")?.content).toBe(".DS_Store\n");

    // 2. Binary file read returns isError with isBinary: true
    const binRead = await callTool("read", { path: "skills/logo/icon.png" });
    expect(binRead.isError).toBe(true);
    expect(binRead.structuredContent?.isBinary).toBe(true);

    // 3. Attempting to delete a binary skill asset via text commit returns BINARY_TARGET
    const binDel = await callTool("commit", {
      message: "delete binary",
      deletions: ["skills/logo/icon.png"],
    });
    expect(binDel.isError).toBe(true);
    expect(binDel.structuredContent?.code).toBe("BINARY_TARGET");

    // 4. Truncated snapshot refuses commit to prevent silent index/budget corruption
    ghServer.truncatedTree = true;
    const truncCommit = await callTool("commit", {
      message: "should refuse truncated",
      writes: [
        {
          path: "projects/note.md",
          content: "---\nname: note\ndescription: A note.\n---\n\nBody.\n",
        },
      ],
    });
    expect(truncCommit.isError).toBe(true);
    expect(truncCommit.structuredContent?.code).toBe("SNAPSHOT_TRUNCATED");
    ghServer.truncatedTree = false;

    // 5. Concurrent HEAD race during createSignedCommit returns CONFLICT
    ghServer.failNextCommitConflict = true;
    const raceCommit = await callTool("commit", {
      message: "concurrent head race",
      writes: [
        {
          path: "projects/note.md",
          content: "---\nname: note\ndescription: A note.\n---\n\nBody.\n",
        },
      ],
    });
    expect(raceCommit.isError).toBe(true);
    expect(raceCommit.structuredContent?.code).toBe("CONFLICT");
  });

  it("Codex PR #14 regressions: preserves skill link targets during memory-only commits, doctor, and boot", async () => {
    const kv = new MemoryKv();
    const ghServer = new FakeGitHubRepoServer();
    const env = createTestEnv(kv);
    const nowMs = Date.UTC(2026, 11, 1, 21, 30, 0);

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: ghServer.fetchImpl,
          now: () => nowMs,
        }),
    });

    const token = await authorizeAndGetAccessToken(app, env, [
      "memory:read",
      "memory:write",
    ]);

    const callTool = async (
      name: string,
      args: Record<string, unknown> = {},
    ) => {
      const res = await rpcCall(app, env, token, {
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      });
      expect(res.status).toBe(200);
      return (
        (await res.json()) as {
          result: {
            isError?: boolean;
            content: Array<{ type: string; text: string }>;
            structuredContent?: Record<string, unknown>;
          };
        }
      ).result;
    };

    expect((await callTool("init")).isError).toBeUndefined();

    // Add a canonical skill and link to it from MEMORY.md
    const existingMemory = ghServer.files.get("MEMORY.md")?.content ?? "";
    const addSkillAndLink = await callTool("commit", {
      message: "docs(memory): link canonical git skill from MEMORY.md",
      writes: [
        {
          path: "skills/git/SKILL.md",
          content: "---\nname: git\ndescription: Git skill\n---\n\nDetails.\n",
        },
        {
          path: "MEMORY.md",
          content: `See [Git skill](skills/git/SKILL.md) for commit signing.\n\n${existingMemory}`,
        },
      ],
    });
    expect(addSkillAndLink.isError).toBeUndefined();

    // Unrelated memory-only commit MUST succeed without falsely reporting skills/git/SKILL.md as missing
    const memoryOnlyCommit = await callTool("commit", {
      message: "docs(memory): update human preferences",
      writes: [
        {
          path: "human.md",
          content:
            "---\nname: human\ndescription: User preferences.\n---\n\nPrefers concise responses.\n",
        },
      ],
    });
    expect(memoryOnlyCommit.isError).toBeUndefined();
    expect(memoryOnlyCommit.structuredContent?.committed).toBe(true);

    // doctor and boot also resolve the skill link cleanly
    const docRes = await callTool("doctor");
    const report = docRes.structuredContent?.report as
      | { ok: boolean; errors: string[] }
      | undefined;
    expect(report?.ok).toBe(true);
    expect(report?.errors).toEqual([]);

    const bootRes = await callTool("boot");
    const bootDoc = bootRes.structuredContent?.doctor as
      | { ok: boolean; errors: string[] }
      | undefined;
    expect(bootDoc?.ok).toBe(true);
    expect(bootDoc?.errors).toEqual([]);
  });

  it("Codex PR #14 regressions: recovers cleanly when init fails after bootstrap commit", async () => {
    const kv = new MemoryKv();
    const ghServer = new FakeGitHubRepoServer();
    const env = createTestEnv(kv);
    const nowMs = Date.UTC(2026, 11, 1, 21, 35, 0);

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: ghServer.fetchImpl,
          now: () => nowMs,
        }),
    });

    const token = await authorizeAndGetAccessToken(app, env, [
      "memory:read",
      "memory:write",
    ]);

    const callTool = async (
      name: string,
      args: Record<string, unknown> = {},
    ) => {
      const res = await rpcCall(app, env, token, {
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      });
      expect(res.status).toBe(200);
      return (
        (await res.json()) as {
          result: {
            isError?: boolean;
            content: Array<{ type: string; text: string }>;
            structuredContent?: Record<string, unknown>;
          };
        }
      ).result;
    };

    // Simulate transient 503 on the scaffold commit right after initializeEmptyRepo writes .memfs.config.json
    ghServer.failNextCommitStatus = 503;
    const failedInit = await callTool("init");
    expect(failedInit.isError).toBe(true);
    expect([...ghServer.files.keys()]).toEqual([".memfs.config.json"]);

    // Retrying init resumes partial bootstrap and creates MEMORY.md + core memory files
    const recoveredInit = await callTool("init");
    expect(recoveredInit.isError).toBeUndefined();
    expect(recoveredInit.structuredContent?.initialized).toBe(true);
    expect(ghServer.files.has("MEMORY.md")).toBe(true);
    expect(ghServer.files.has("human.md")).toBe(true);
    expect(ghServer.files.has("persona.md")).toBe(true);

    // Subsequent init after complete initialization is still rejected
    const thirdInit = await callTool("init");
    expect(thirdInit.isError).toBe(true);
    expect(thirdInit.structuredContent?.code).toBe("ALREADY_INITIALIZED");
  });

  it("Codex PR #14 regressions: rejects >512 KiB commits and lets commit overwrite or delete pre-existing oversized skills", async () => {
    const kv = new MemoryKv();
    const ghServer = new FakeGitHubRepoServer();
    const env = createTestEnv(kv);
    const nowMs = Date.UTC(2026, 11, 1, 21, 40, 0);

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: ghServer.fetchImpl,
          now: () => nowMs,
        }),
    });

    const token = await authorizeAndGetAccessToken(app, env, [
      "memory:read",
      "memory:write",
    ]);

    const callTool = async (
      name: string,
      args: Record<string, unknown> = {},
    ) => {
      const res = await rpcCall(app, env, token, {
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      });
      expect(res.status).toBe(200);
      return (
        (await res.json()) as {
          result: {
            isError?: boolean;
            content: Array<{ type: string; text: string }>;
            structuredContent?: Record<string, unknown>;
          };
        }
      ).result;
    };

    expect((await callTool("init")).isError).toBeUndefined();

    // 1. Refuse creating a >512 KiB skill file so commit never creates an unmaintainable blob
    const hugeContent = "a".repeat(600 * 1024);
    const oversizedWrite = await callTool("commit", {
      message: "feat(skills): oversized skill",
      writes: [{ path: "skills/large/SKILL.md", content: hugeContent }],
    });
    expect(oversizedWrite.isError).toBe(true);
    expect(oversizedWrite.structuredContent?.code).toBe("FILE_TOO_LARGE");
    expect(ghServer.files.has("skills/large/SKILL.md")).toBe(false);

    // 2. If a pre-existing >512 KiB skill exists on GitHub, commit can overwrite it with smaller content
    ghServer.files.set("skills/legacy/huge.md", {
      content: hugeContent,
      isBinary: false,
    });
    const shrinkRes = await callTool("commit", {
      message: "refactor(skills): shrink legacy oversized skill",
      writes: [
        {
          path: "skills/legacy/huge.md",
          content:
            "---\nname: legacy\ndescription: Trimmed.\n---\n\nTrimmed.\n",
        },
      ],
    });
    expect(shrinkRes.isError).toBeUndefined();
    expect(shrinkRes.structuredContent?.committed).toBe(true);
    expect(ghServer.files.get("skills/legacy/huge.md")?.content).toContain(
      "Trimmed.",
    );

    // 3. And if another pre-existing >512 KiB skill exists, commit can delete it cleanly
    ghServer.files.set("skills/legacy/drop-me.md", {
      content: hugeContent,
      isBinary: false,
    });
    const delRes = await callTool("commit", {
      message: "chore(skills): delete legacy oversized skill",
      deletions: ["skills/legacy/drop-me.md"],
    });
    expect(delRes.isError).toBeUndefined();
    expect(delRes.structuredContent?.committed).toBe(true);
    expect(ghServer.files.has("skills/legacy/drop-me.md")).toBe(false);
  });

  it("Codex PR #14 regressions: keeps memory commits/deletions working with >6 MiB of skills and rejects commits that exceed the 6 MiB non-skill snapshot cap", async () => {
    const kv = new MemoryKv();
    const ghServer = new FakeGitHubRepoServer();
    const env = createTestEnv(kv);
    const nowMs = Date.UTC(2026, 11, 1, 21, 50, 0);

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: ghServer.fetchImpl,
          now: () => nowMs,
        }),
    });

    const token = await authorizeAndGetAccessToken(app, env, [
      "memory:read",
      "memory:write",
    ]);

    const callTool = async (
      name: string,
      args: Record<string, unknown> = {},
    ) => {
      const res = await rpcCall(app, env, token, {
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      });
      expect(res.status).toBe(200);
      return (
        (await res.json()) as {
          result: {
            isError?: boolean;
            content: Array<{ type: string; text: string }>;
            structuredContent?: Record<string, unknown>;
          };
        }
      ).result;
    };

    expect((await callTool("init")).isError).toBeUndefined();

    // Populate eleven 512 KiB skills (below per-file limit, ~5.63 MiB total)
    const maxSkillBody = "s".repeat(512 * 1024);
    for (let i = 1; i <= 11; i += 1) {
      const idx = String(i).padStart(2, "0");
      ghServer.files.set(`skills/s${idx}/SKILL.md`, {
        content: maxSkillBody,
        isBinary: false,
      });
    }

    // Adding a 12th skill (521,730 bytes, below 512 KiB) pushes aggregate skills > 6 MiB
    const twelfthSkill = await callTool("commit", {
      message: "feat(skills): add twelfth large skill",
      writes: [
        {
          path: "skills/s12/SKILL.md",
          content: "s".repeat(521_730),
        },
      ],
    });
    expect(twelfthSkill.isError).toBeUndefined();
    expect(twelfthSkill.structuredContent?.committed).toBe(true);

    // Updating workflow.md (which sorts AFTER skills/) MUST still succeed cleanly
    const updateWorkflow = await callTool("commit", {
      message: "docs(memory): update workflow after >6 MiB skills",
      writes: [
        {
          path: "workflow.md",
          content:
            "---\nname: workflow\ndescription: Workflow conventions.\n---\n\nAlways sign commits.\n",
        },
      ],
    });
    expect(updateWorkflow.isError).toBeUndefined();
    expect(updateWorkflow.structuredContent?.committed).toBe(true);

    // Deleting skills/s12/SKILL.md MUST still succeed cleanly
    const deleteTwelfth = await callTool("commit", {
      message: "chore(skills): prune twelfth skill",
      deletions: ["skills/s12/SKILL.md"],
    });
    expect(deleteTwelfth.isError).toBeUndefined();
    expect(deleteTwelfth.structuredContent?.committed).toBe(true);
    expect(ghServer.files.has("skills/s12/SKILL.md")).toBe(false);

    // doctor and boot stay healthy with zero false oversized warnings
    const docRes = await callTool("doctor");
    const docReport = docRes.structuredContent?.report as
      | { ok: boolean; errors: string[] }
      | undefined;
    expect(docReport?.ok).toBe(true);
    expect(docRes.structuredContent?.skippedOversizedPaths).toEqual([]);

    const bootRes = await callTool("boot");
    const bootPrompt = String(bootRes.structuredContent?.prompt ?? "");
    expect(bootPrompt).toContain("Always sign commits.");
    expect(bootRes.structuredContent?.skippedOversizedPaths).toEqual([]);

    // Non-skill files: pushing non-skill aggregate size past 6 MiB MUST be rejected before publishing
    const nonSkillChunk = "d".repeat(512 * 1024);
    for (let i = 1; i <= 11; i += 1) {
      const idx = String(i).padStart(2, "0");
      ghServer.files.set(`archive-${idx}.txt`, {
        content: nonSkillChunk,
        isBinary: false,
      });
    }
    const overNonSkillBudget = await callTool("commit", {
      message: "chore(data): push non-skill snapshot past 6 MiB",
      writes: [{ path: "archive-12.txt", content: nonSkillChunk }],
    });
    expect(overNonSkillBudget.isError).toBe(true);
    expect(overNonSkillBudget.structuredContent?.code).toBe(
      "SNAPSHOT_TOO_LARGE",
    );
    expect(ghServer.files.has("archive-12.txt")).toBe(false);

    // Because the over-budget commit was rejected, subsequent workflow.md commits still succeed
    const afterRejectWorkflow = await callTool("commit", {
      message: "docs(memory): verify workflow remains editable",
      writes: [
        {
          path: "workflow.md",
          content:
            "---\nname: workflow\ndescription: Workflow conventions.\n---\n\nAlways sign commits and stay bounded.\n",
        },
      ],
    });
    expect(afterRejectWorkflow.isError).toBeUndefined();
    expect(afterRejectWorkflow.structuredContent?.committed).toBe(true);
  });

  it("Codex PR #14 regressions: list and search preserve full path inventory and prefix scoping with >6 MiB of skills", async () => {
    const kv = new MemoryKv();
    const ghServer = new FakeGitHubRepoServer();
    const env = createTestEnv(kv);
    const nowMs = Date.UTC(2026, 11, 1, 22, 0, 0);

    const app = createWorkerApp({
      now: () => nowMs,
      createGitHubClient: (e) =>
        new GitHubClient({
          clientId: e.GITHUB_APP_CLIENT_ID,
          clientSecret: e.GITHUB_APP_CLIENT_SECRET,
          apiOrigin: GITHUB_API_ORIGIN,
          webOrigin: GITHUB_ORIGIN,
          fetchImpl: ghServer.fetchImpl,
          now: () => nowMs,
        }),
    });

    const token = await authorizeAndGetAccessToken(app, env, [
      "memory:read",
      "memory:write",
    ]);

    const callTool = async (
      name: string,
      args: Record<string, unknown> = {},
    ) => {
      const res = await rpcCall(app, env, token, {
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      });
      expect(res.status).toBe(200);
      return (
        (await res.json()) as {
          result: {
            isError?: boolean;
            content: Array<{ type: string; text: string }>;
            structuredContent?: Record<string, unknown>;
          };
        }
      ).result;
    };

    expect((await callTool("init")).isError).toBeUndefined();
    ghServer.files.set("workflow.md", {
      content:
        "---\nname: workflow\ndescription: Workflow conventions.\n---\n\nWORKFLOW_NEEDLE\n",
      isBinary: false,
    });

    // Populate thirteen 512 KiB skills (~6.5 MiB total) so skills/13 and skills/12 exceed 6 MiB collectively
    for (let i = 1; i <= 13; i += 1) {
      const idx = String(i).padStart(2, "0");
      const header = `---\nname: skill-${idx}\ndescription: Skill ${idx} guide.\n---\n\nNEEDLE_IN_SKILL_${idx}\n`;
      const padding = "x".repeat(512 * 1024 - header.length);
      ghServer.files.set(`skills/${idx}/SKILL.md`, {
        content: header + padding,
        isBinary: false,
      });
    }

    // 1. Prefix-scoped list("skills/12/") applies prefix before budget and loads full metadata
    const listSkill12 = await callTool("list", { prefix: "skills/12/" });
    expect(listSkill12.isError).toBeUndefined();
    expect(listSkill12.structuredContent?.count).toBe(1);
    const skill12Entries = (listSkill12.structuredContent?.entries ??
      []) as Array<{
      path: string;
      description: string | null;
      contentLoaded?: boolean;
    }>;
    expect(skill12Entries[0]?.path).toBe("skills/12/SKILL.md");
    expect(skill12Entries[0]?.description).toBe("Skill 12 guide.");
    expect(skill12Entries[0]?.contentLoaded).toBe(true);
    expect(listSkill12.structuredContent?.skippedOversizedPaths).toEqual([]);

    // 2. Broad list("skills/") returns ALL 13 skill paths and surfaces skipped content paths
    const listAllSkills = await callTool("list", { prefix: "skills/" });
    expect(listAllSkills.isError).toBeUndefined();
    expect(listAllSkills.structuredContent?.count).toBe(13);
    const allSkillEntries = (listAllSkills.structuredContent?.entries ??
      []) as Array<{ path: string; contentLoaded?: boolean }>;
    const allSkillPaths = allSkillEntries.map((e) => e.path);
    expect(allSkillPaths).toContain("skills/12/SKILL.md");
    expect(allSkillPaths).toContain("skills/13/SKILL.md");
    const skippedSkills = (listAllSkills.structuredContent
      ?.skippedOversizedPaths ?? []) as string[];
    expect(skippedSkills).toContain("skills/13/SKILL.md");

    // 3. Full list() preserves workflow.md metadata AND includes all 13 skills
    const listEverything = await callTool("list");
    expect(listEverything.isError).toBeUndefined();
    const everythingEntries = (listEverything.structuredContent?.entries ??
      []) as Array<{
      path: string;
      description: string | null;
      contentLoaded?: boolean;
    }>;
    const workflowEntry = everythingEntries.find(
      (e) => e.path === "workflow.md",
    );
    expect(workflowEntry?.contentLoaded).toBe(true);
    expect(workflowEntry?.description).toBe("Workflow conventions.");
    expect(everythingEntries.map((e) => e.path)).toContain(
      "skills/13/SKILL.md",
    );

    // 4. Prefix-scoped search("skills/12/") finds content inside skill 12 despite >6 MiB total skills
    const searchSkill12 = await callTool("search", {
      prefix: "skills/12/",
      query: "NEEDLE_IN_SKILL_12",
    });
    expect(searchSkill12.isError).toBeUndefined();
    expect(searchSkill12.structuredContent?.count).toBe(1);

    // 5. Full search(include_skills: true) still finds workflow.md even with >6 MiB of skills
    const searchWorkflow = await callTool("search", {
      query: "WORKFLOW_NEEDLE",
      include_skills: true,
    });
    expect(searchWorkflow.isError).toBeUndefined();
    expect(searchWorkflow.structuredContent?.count).toBe(1);

    // 6. NUL-byte content is rejected before publishing (both dry_run and live commit) so commit never creates binary blobs
    const nulDryRun = await callTool("commit", {
      message: "feat(skills): binary skill preview",
      writes: [{ path: "skills/test/SKILL.md", content: "hello\u0000world" }],
      dry_run: true,
    });
    expect(nulDryRun.isError).toBe(true);
    expect(nulDryRun.structuredContent?.code).toBe("BINARY_CONTENT");

    const nulLive = await callTool("commit", {
      message: "feat(skills): binary skill live",
      writes: [{ path: "skills/test/SKILL.md", content: "hello\u0000world" }],
    });
    expect(nulLive.isError).toBe(true);
    expect(nulLive.structuredContent?.code).toBe("BINARY_CONTENT");
    expect(ghServer.files.has("skills/test/SKILL.md")).toBe(false);
  });
});
