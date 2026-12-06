import { describe, expect, it } from "bun:test";
import {
  base64ToUtf8,
  type FetchLike,
  GitHubApiError,
  GitHubClient,
  isValidGitRefName,
} from "./index.ts";

function jsonResponse(
  payload: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status: init.status ?? 200,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

const HEAD_OID = "a".repeat(40);
const NEW_OID = "b".repeat(40);

describe("GitHubClient OAuth exchange, refresh, and installation repo discovery", () => {
  it("exchanges OAuth codes, refreshes user tokens, and maps GitHub 200-OK error payloads to UNAUTHORIZED", async () => {
    const nowMs = 1_700_000_000_000;
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      calls.push({ url, body });

      if (body.code === "good_code") {
        return jsonResponse({
          access_token: "ghu_access_1",
          expires_in: 28_800,
          refresh_token: "ghr_refresh_1",
          refresh_token_expires_in: 15_897_600,
        });
      }
      if (body.code === "bad_code") {
        return jsonResponse({
          error: "bad_verification_code",
          error_description: "The code passed is incorrect or expired.",
        });
      }
      if (body.refresh_token === "ghr_refresh_1") {
        return jsonResponse({
          access_token: "ghu_access_2",
          expires_in: 28_800,
          refresh_token: "ghr_refresh_2",
          refresh_token_expires_in: 15_897_600,
        });
      }
      return jsonResponse({
        error: "bad_refresh_token",
        error_description: "The refresh token passed is incorrect or expired.",
      });
    };

    const client = new GitHubClient({
      clientId: "Iv1.test",
      clientSecret: "secret_test",
      fetchImpl: fetchMock,
      now: () => nowMs,
    });

    const exchanged = await client.exchangeOAuthCode({
      code: "good_code",
      redirectUri: "https://mcp.lastingtrace.dev/callback",
    });
    expect(exchanged).toEqual({
      accessToken: "ghu_access_1",
      accessTokenExpiresAt: nowMs + 28_800 * 1000,
      refreshToken: "ghr_refresh_1",
      refreshTokenExpiresAt: nowMs + 15_897_600 * 1000,
    });
    expect(calls[0]?.url).toBe("https://github.com/login/oauth/access_token");

    await expect(
      client.exchangeOAuthCode({
        code: "bad_code",
        redirectUri: "https://mcp.lastingtrace.dev/callback",
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", status: 401 });

    const refreshed = await client.refreshUserToken("ghr_refresh_1");
    expect(refreshed.accessToken).toBe("ghu_access_2");
    expect(refreshed.refreshToken).toBe("ghr_refresh_2");

    await expect(client.refreshUserToken("ghr_revoked")).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      status: 401,
    });
  });

  it("lists deduplicated accessible installation repositories with accurate write permission flags", async () => {
    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("/user/installations?")) {
        return jsonResponse({
          installations: [
            { id: 101, permissions: { contents: "write", metadata: "read" } },
            { id: 102, permissions: { contents: "read", metadata: "read" } },
          ],
        });
      }
      if (url.includes("/user/installations/101/repositories")) {
        return jsonResponse({
          repositories: [
            {
              id: 1,
              full_name: "kaaloo/agent-memory",
              name: "agent-memory",
              owner: { login: "kaaloo" },
              private: true,
              default_branch: "main",
              permissions: { push: true, pull: true },
            },
            {
              id: 2,
              full_name: "acme/readonly-mem",
              name: "readonly-mem",
              owner: { login: "acme" },
              private: true,
              default_branch: "main",
              permissions: { push: false, pull: true },
            },
          ],
        });
      }
      if (url.includes("/user/installations/102/repositories")) {
        return jsonResponse({
          repositories: [
            {
              id: 1,
              full_name: "kaaloo/agent-memory",
              name: "agent-memory",
              owner: { login: "kaaloo" },
              private: true,
              default_branch: "main",
              permissions: { push: true, pull: true },
            },
            {
              id: 3,
              full_name: "org/read-app-repo",
              name: "read-app-repo",
              owner: { login: "org" },
              private: false,
              default_branch: "main",
              permissions: { push: true, pull: true },
            },
          ],
        });
      }
      if (url.endsWith("/user")) {
        return jsonResponse({
          id: 7,
          login: "kaaloo",
          name: "Luis Arias",
          avatar_url: "https://avatars.githubusercontent.com/u/7",
        });
      }
      return jsonResponse({ message: "Not Found" }, { status: 404 });
    };

    const client = new GitHubClient({
      clientId: "cid",
      clientSecret: "csec",
      fetchImpl: fetchMock,
    });

    const user = await client.getAuthenticatedUser("ghu_tok");
    expect(user).toEqual({
      id: 7,
      login: "kaaloo",
      name: "Luis Arias",
      avatarUrl: "https://avatars.githubusercontent.com/u/7",
    });

    const res = await client.listAccessibleRepositories("ghu_tok");
    expect(res.truncated).toBe(false);
    expect(res.repositories).toEqual([
      {
        id: 2,
        fullName: "acme/readonly-mem",
        owner: "acme",
        name: "readonly-mem",
        private: true,
        defaultBranch: "main",
        installationId: 101,
        canWrite: false,
      },
      {
        id: 1,
        fullName: "kaaloo/agent-memory",
        owner: "kaaloo",
        name: "agent-memory",
        private: true,
        defaultBranch: "main",
        installationId: 101,
        canWrite: true,
      },
      {
        id: 3,
        fullName: "org/read-app-repo",
        owner: "org",
        name: "read-app-repo",
        private: false,
        defaultBranch: "main",
        installationId: 102,
        canWrite: false,
      },
    ]);
  });
});

describe("GitHubClient readFile and loadMemorySnapshot", () => {
  it("reads single files in 1 GraphQL call using refs/heads/<branch>:<path> and handles binary/tree/missing states", async () => {
    const expressions: string[] = [];
    const fetchMock: FetchLike = async (_input, init) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        variables: { expression: string };
      };
      const expr = payload.variables.expression;
      expressions.push(expr);

      if (expr === "refs/heads/main:human.md") {
        return jsonResponse({
          data: {
            repository: {
              ref: { target: { oid: HEAD_OID } },
              object: {
                __typename: "Blob",
                oid: "1".repeat(40),
                byteSize: 12,
                isBinary: false,
                text: "# Human\n",
              },
            },
          },
        });
      }
      if (expr === "refs/heads/main:skills/logo.png") {
        return jsonResponse({
          data: {
            repository: {
              ref: { target: { oid: HEAD_OID } },
              object: {
                __typename: "Blob",
                oid: "2".repeat(40),
                byteSize: 2048,
                isBinary: true,
                text: null,
              },
            },
          },
        });
      }
      if (expr === "refs/heads/main:projects") {
        return jsonResponse({
          data: {
            repository: {
              ref: { target: { oid: HEAD_OID } },
              object: { __typename: "Tree", oid: "3".repeat(40) },
            },
          },
        });
      }
      if (expr === "refs/heads/main:.github/workflows/memfs-doctor.yml") {
        return jsonResponse({
          data: {
            repository: {
              ref: { target: { oid: HEAD_OID } },
              object: {
                __typename: "Blob",
                oid: "4".repeat(40),
                byteSize: 10,
                isBinary: false,
                text: "name: doc\n",
              },
            },
          },
        });
      }
      return jsonResponse({
        data: {
          repository: {
            ref: { target: { oid: HEAD_OID } },
            object: null,
          },
        },
      });
    };

    const client = new GitHubClient({
      clientId: "cid",
      clientSecret: "csec",
      fetchImpl: fetchMock,
    });

    const text = await client.readFile("ghu_tok", {
      owner: "kaaloo",
      repo: "agent-memory",
      branch: "main",
      path: "human.md",
    });
    expect(text).toEqual({
      headOid: HEAD_OID,
      exists: true,
      kind: "blob",
      oid: "1".repeat(40),
      byteSize: 12,
      isBinary: false,
      content: "# Human\n",
    });

    const bin = await client.readFile("ghu_tok", {
      owner: "kaaloo",
      repo: "agent-memory",
      branch: "main",
      path: "skills/logo.png",
    });
    expect(bin.isBinary).toBe(true);
    expect(bin.content).toBeNull();

    const dir = await client.readFile("ghu_tok", {
      owner: "kaaloo",
      repo: "agent-memory",
      branch: "main",
      path: "projects",
    });
    expect(dir.kind).toBe("tree");

    const wf = await client.readFile("ghu_tok", {
      owner: "kaaloo",
      repo: "agent-memory",
      branch: "main",
      path: ".github/workflows/memfs-doctor.yml",
    });
    expect(wf.content).toBe("name: doc\n");

    const missing = await client.readFile("ghu_tok", {
      owner: "kaaloo",
      repo: "agent-memory",
      branch: "main",
      path: "nope.md",
    });
    expect(missing.exists).toBe(false);
    expect(missing.kind).toBe("missing");

    // Rejects .git metadata and traversal
    await expect(
      client.readFile("ghu_tok", {
        owner: "kaaloo",
        repo: "agent-memory",
        branch: "main",
        path: "skills/a/.git/config",
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      client.readFile("ghu_tok", {
        owner: "kaaloo",
        repo: "agent-memory",
        branch: "main",
        path: "../secret.md",
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("batches >50 blobs across GraphQL calls, skips binary/oversized files, and handles __proto__ safely", async () => {
    const gqlBatchSizes: number[] = [];
    const blobCount = 55;
    const rawTree = [
      {
        path: "skills/huge.md",
        type: "blob",
        sha: "9".repeat(40),
        size: 900_000,
      },
      {
        path: "skills/logo.png",
        type: "blob",
        sha: "8".repeat(40),
        size: 1024,
      },
      {
        path: "__proto__",
        type: "blob",
        sha: "7".repeat(40),
        size: 10,
      },
      {
        path: "projects",
        type: "tree",
        sha: "6".repeat(40),
      },
      ...Array.from({ length: blobCount }, (_, idx) => ({
        path: `projects/file-${String(idx).padStart(2, "0")}.md`,
        type: "blob",
        sha: `${String(idx).padStart(4, "0")}${"c".repeat(36)}`,
        size: 20,
      })),
    ];

    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/repos/kaaloo/agent-memory")) {
        return jsonResponse({
          id: 1,
          full_name: "kaaloo/agent-memory",
          name: "agent-memory",
          owner: { login: "kaaloo" },
          private: true,
          default_branch: "main",
          permissions: { push: true },
        });
      }
      if (url.endsWith("/git/ref/heads/main")) {
        return jsonResponse({
          ref: "refs/heads/main",
          object: { type: "commit", sha: HEAD_OID },
        });
      }
      if (url.includes(`/git/trees/${HEAD_OID}?recursive=1`)) {
        return jsonResponse({
          sha: HEAD_OID,
          truncated: false,
          tree: rawTree,
        });
      }
      if (url.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          variables: Record<string, string>;
        };
        const oidKeys = Object.keys(body.variables).filter((k) =>
          k.startsWith("oid"),
        );
        gqlBatchSizes.push(oidKeys.length);
        const repoOut: Record<string, unknown> = {};
        for (const k of oidKeys) {
          const idx = k.slice(3);
          const oid = body.variables[k];
          if (oid === "8".repeat(40)) {
            repoOut[`b${idx}`] = { isBinary: true, text: null };
          } else {
            repoOut[`b${idx}`] = { isBinary: false, text: `body:${oid}` };
          }
        }
        return jsonResponse({ data: { repository: repoOut } });
      }
      return jsonResponse({ message: "Not Found" }, { status: 404 });
    };

    const client = new GitHubClient({
      clientId: "cid",
      clientSecret: "csec",
      fetchImpl: fetchMock,
    });

    const snap = await client.loadMemorySnapshot("ghu_tok", {
      owner: "kaaloo",
      repo: "agent-memory",
    });

    expect(snap.isEmpty).toBe(false);
    expect(snap.headOid).toBe(HEAD_OID);
    expect(snap.branch).toBe("main");
    // 55 text files + 1 __proto__ + 1 binary = 57 selected -> batches of 50 + 7
    expect(gqlBatchSizes).toEqual([50, 7]);
    expect(snap.skippedOversizedPaths).toEqual(["skills/huge.md"]);
    expect(snap.skippedBinaryPaths).toEqual(["skills/logo.png"]);
    expect(Object.hasOwn(snap.tree, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(snap.tree, "__proto__")?.value).toBe(
      `body:${"7".repeat(40)}`,
    );
    expect(Object.keys(snap.tree)).toHaveLength(blobCount + 1);
  });

  it("handles empty repositories and REST prefix-matched branch arrays cleanly", async () => {
    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/repos/kaaloo/brand-new/git/ref/heads/main")) {
        // GitHub returns 409 on truly empty repos
        return jsonResponse(
          { message: "Git Repository is empty." },
          { status: 409 },
        );
      }
      if (url.endsWith("/repos/kaaloo/brand-new")) {
        return jsonResponse({
          id: 9,
          full_name: "kaaloo/brand-new",
          name: "brand-new",
          owner: { login: "kaaloo" },
          private: true,
          default_branch: "main",
          permissions: { push: true },
        });
      }
      if (url.endsWith("/repos/kaaloo/prefix-only/git/ref/heads/main")) {
        // GitHub prefix-match quirk: returns array of matching refs instead of 404
        return jsonResponse([
          {
            ref: "refs/heads/main-backup",
            object: { type: "commit", sha: HEAD_OID },
          },
        ]);
      }
      if (url.endsWith("/repos/kaaloo/prefix-only")) {
        return jsonResponse({
          id: 10,
          full_name: "kaaloo/prefix-only",
          name: "prefix-only",
          owner: { login: "kaaloo" },
          private: true,
          default_branch: "main",
          permissions: { push: true },
        });
      }
      return jsonResponse({ message: "Not Found" }, { status: 404 });
    };

    const client = new GitHubClient({
      clientId: "cid",
      clientSecret: "csec",
      fetchImpl: fetchMock,
    });

    const emptySnap = await client.loadMemorySnapshot("ghu_tok", {
      owner: "kaaloo",
      repo: "brand-new",
      branch: "main",
    });
    expect(emptySnap.isEmpty).toBe(true);
    expect(emptySnap.headOid).toBeNull();
    expect(Object.keys(emptySnap.tree)).toEqual([]);

    const prefixSnap = await client.loadMemorySnapshot("ghu_tok", {
      owner: "kaaloo",
      repo: "prefix-only",
      branch: "main",
    });
    expect(prefixSnap.isEmpty).toBe(true);
    expect(prefixSnap.headOid).toBeNull();

    await expect(
      client.loadMemorySnapshot("ghu_tok", {
        owner: "kaaloo",
        repo: "does-not-exist",
        branch: "main",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
  });
});

describe("GitHubClient writes (createSignedCommit, initializeEmptyRepo, createBackupTag) and rate limits", () => {
  it("publishes signed commits via GraphQL createCommitOnBranch and maps expectedHeadOid mismatches to CONFLICT", async () => {
    let lastInput: Record<string, unknown> | null = null;
    const fetchMock: FetchLike = async (_input, init) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        variables: { input: Record<string, unknown> };
      };
      lastInput = payload.variables.input;
      if (lastInput.expectedHeadOid === NEW_OID) {
        return jsonResponse({
          errors: [
            {
              type: "UNPROCESSABLE",
              message: `Expected branch to point to "${NEW_OID}" but was "${HEAD_OID}"`,
            },
          ],
        });
      }
      return jsonResponse({
        data: {
          createCommitOnBranch: {
            commit: {
              oid: NEW_OID,
              url: `https://github.com/kaaloo/agent-memory/commit/${NEW_OID}`,
              committedDate: "2026-12-01T12:00:00Z",
              signature: { isValid: true, state: "VALID" },
            },
          },
        },
      });
    };

    const client = new GitHubClient({
      clientId: "cid",
      clientSecret: "csec",
      fetchImpl: fetchMock,
    });

    const result = await client.createSignedCommit("ghu_tok", {
      owner: "kaaloo",
      repo: "agent-memory",
      branch: "main",
      expectedHeadOid: HEAD_OID,
      headline: "memory(self): record café preference",
      body: "Sources:\n- conv-1",
      additions: [{ path: "human.md", content: "Prefers café crème.\n" }],
      deletions: ["projects/old.md"],
    });

    expect(result).toEqual({
      oid: NEW_OID,
      url: `https://github.com/kaaloo/agent-memory/commit/${NEW_OID}`,
      committedDate: "2026-12-01T12:00:00Z",
      verified: true,
      signatureState: "VALID",
    });

    const fc = (
      lastInput as {
        fileChanges?: { additions?: Array<{ path: string; contents: string }> };
      } | null
    )?.fileChanges;
    expect(base64ToUtf8(fc?.additions?.[0]?.contents ?? "")).toBe(
      "Prefers café crème.\n",
    );

    // Optimistic concurrency mismatch maps to CONFLICT (409)
    await expect(
      client.createSignedCommit("ghu_tok", {
        owner: "kaaloo",
        repo: "agent-memory",
        branch: "main",
        expectedHeadOid: NEW_OID,
        headline: "memory(self): stale head",
        additions: [{ path: "human.md", content: "x\n" }],
        deletions: [],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", status: 409 });

    // Security guards block forbidden workflow and nested .git writes before any network call
    for (const forbidden of [
      ".github/workflows/ci.yml",
      "skills/x/.git/config",
      "../escape.md",
    ]) {
      await expect(
        client.createSignedCommit("ghu_tok", {
          owner: "kaaloo",
          repo: "agent-memory",
          branch: "main",
          expectedHeadOid: HEAD_OID,
          headline: "memory(self): blocked",
          additions: [{ path: forbidden, content: "nope" }],
          deletions: [],
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
  });

  it("initializes empty repos, creates backup tags, validates ref names, and classifies rate limits", async () => {
    const nowMs = 1_700_000_000_000;
    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/contents/.memfs.config.json")) {
        expect(init?.method).toBe("PUT");
        return jsonResponse(
          {
            commit: {
              sha: HEAD_OID,
              html_url: `https://github.com/kaaloo/mem/commit/${HEAD_OID}`,
            },
          },
          { status: 201 },
        );
      }
      if (url.endsWith("/git/refs")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { ref: string };
        if (body.ref === "refs/tags/backup/dup") {
          return jsonResponse(
            { message: "Reference already exists" },
            { status: 422 },
          );
        }
        return jsonResponse({ ref: body.ref }, { status: 201 });
      }
      return jsonResponse(
        { message: "API rate limit exceeded" },
        {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(nowMs / 1000) + 120),
          },
        },
      );
    };

    const client = new GitHubClient({
      clientId: "cid",
      clientSecret: "csec",
      fetchImpl: fetchMock,
      now: () => nowMs,
    });

    const initRes = await client.initializeEmptyRepo("ghu_tok", {
      owner: "kaaloo",
      repo: "mem",
      branch: "main",
      path: ".memfs.config.json",
      content: '{"version":1}\n',
      message: "memory(init): bootstrap config",
    });
    expect(initRes.oid).toBe(HEAD_OID);

    const tagRes = await client.createBackupTag("ghu_tok", {
      owner: "kaaloo",
      repo: "mem",
      tagName: "backup/defrag-20261201",
      targetOid: HEAD_OID,
    });
    expect(tagRes).toEqual({
      ref: "refs/tags/backup/defrag-20261201",
      tagName: "backup/defrag-20261201",
      targetOid: HEAD_OID,
    });

    await expect(
      client.createBackupTag("ghu_tok", {
        owner: "kaaloo",
        repo: "mem",
        tagName: "backup/dup",
        targetOid: HEAD_OID,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", status: 409 });

    expect(isValidGitRefName("backup/defrag-20261201")).toBe(true);
    for (const badRef of [
      "",
      "../bad",
      "bad..tag",
      "bad.lock",
      "bad tag",
      "bad@{0}",
      "/leading",
    ]) {
      expect(isValidGitRefName(badRef)).toBe(false);
    }

    try {
      await client.getAuthenticatedUser("ghu_tok");
      expect.unreachable("Expected RATE_LIMITED");
    } catch (err) {
      expect(err).toBeInstanceOf(GitHubApiError);
      const apiErr = err as GitHubApiError;
      expect(apiErr.code).toBe("RATE_LIMITED");
      expect(apiErr.retryable).toBe(true);
      expect(apiErr.rateLimitResetAt).toBe(nowMs + 120_000);
    }
  });
});
