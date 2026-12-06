import {
  type FileWrite,
  hasGitMetadataSegment,
  isForbiddenWritePath,
  type MemoryTree,
  normalizeRelPath,
  utf8ByteLength,
} from "@lasting-trace/memfs";
import { utf8ToBase64 } from "./crypto.ts";
import {
  DEFAULT_GITHUB_API_ORIGIN,
  DEFAULT_GITHUB_ORIGIN,
  resolveOrigin,
  WORKER_SERVICE_NAME,
  WORKER_VERSION,
} from "./env.ts";
import type { GitHubTokenBundle } from "./token-store.ts";

const GITHUB_API_VERSION = "2022-11-28" as const;
const DEFAULT_USER_AGENT = `${WORKER_SERVICE_NAME}/${WORKER_VERSION}`;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BLOB_BYTES = 512 * 1024; // 512 KiB per text blob
const DEFAULT_MAX_TOTAL_BYTES = 6 * 1024 * 1024; // 6 MiB total snapshot cap
const BLOB_BATCH_SIZE = 50;
const MAX_INSTALLATION_PAGES = 5;
const MAX_INSTALLATIONS_SCAN = 20;
const MAX_REPO_PAGES_PER_INSTALLATION = 5;

const OWNER_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const GIT_OID_RE = /^[0-9a-f]{40}$/i;

export type GitHubErrorCode =
  | "INVALID_INPUT"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "UNPROCESSABLE"
  | "RATE_LIMITED"
  | "NETWORK"
  | "UPSTREAM";

export interface GitHubApiErrorOptions {
  readonly status: number;
  readonly code: GitHubErrorCode;
  readonly message: string;
  readonly retryable?: boolean;
  readonly rateLimitResetAt?: number | null;
  readonly requestId?: string | null;
}

export class GitHubApiError extends Error {
  readonly status: number;
  readonly code: GitHubErrorCode;
  readonly retryable: boolean;
  readonly rateLimitResetAt: number | null;
  readonly requestId: string | null;

  constructor(options: GitHubApiErrorOptions) {
    super(options.message);
    this.name = "GitHubApiError";
    this.status = options.status;
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.rateLimitResetAt = options.rateLimitResetAt ?? null;
    this.requestId = options.requestId ?? null;
  }
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface GitHubClientOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly apiOrigin?: string;
  readonly webOrigin?: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly userAgent?: string;
  readonly now?: () => number;
}

export interface GitHubUser {
  readonly id: number;
  readonly login: string;
  readonly name: string | null;
  readonly avatarUrl: string | null;
}

export interface AccessibleRepo {
  readonly id: number;
  readonly fullName: string;
  readonly owner: string;
  readonly name: string;
  readonly private: boolean;
  readonly defaultBranch: string;
  readonly installationId: number;
  readonly canWrite: boolean;
}

export interface AccessibleReposResult {
  readonly repositories: readonly AccessibleRepo[];
  readonly truncated: boolean;
}

export interface RepoInfo {
  readonly id: number;
  readonly fullName: string;
  readonly owner: string;
  readonly name: string;
  readonly private: boolean;
  readonly defaultBranch: string;
  readonly canWrite: boolean;
}

export interface ReadFileResult {
  readonly headOid: string | null;
  readonly exists: boolean;
  readonly kind: "blob" | "tree" | "missing";
  readonly oid: string | null;
  readonly byteSize: number;
  readonly isBinary: boolean;
  readonly content: string | null;
}

export interface LoadMemorySnapshotOptions {
  readonly owner: string;
  readonly repo: string;
  readonly branch?: string;
  readonly pathFilter?: (relPath: string) => boolean;
  readonly maxBlobBytes?: number;
  readonly maxTotalBytes?: number;
}

export interface MemorySnapshot {
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  readonly isEmpty: boolean;
  readonly headOid: string | null;
  readonly tree: MemoryTree;
  readonly skippedBinaryPaths: readonly string[];
  readonly skippedOversizedPaths: readonly string[];
  readonly truncated: boolean;
}

export interface CreateSignedCommitInput {
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  readonly expectedHeadOid: string;
  readonly headline: string;
  readonly body?: string;
  readonly additions: readonly FileWrite[];
  readonly deletions: readonly string[];
}

export interface SignedCommitResult {
  readonly oid: string;
  readonly url: string;
  readonly committedDate: string;
  readonly verified: boolean;
  readonly signatureState: string;
}

export interface InitializeEmptyRepoInput {
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  readonly path: string;
  readonly content: string;
  readonly message: string;
}

export interface InitializeEmptyRepoResult {
  readonly oid: string;
  readonly url: string | null;
}

export interface CreateBackupTagInput {
  readonly owner: string;
  readonly repo: string;
  readonly tagName: string;
  readonly targetOid: string;
}

export interface BackupTagResult {
  readonly ref: string;
  readonly tagName: string;
  readonly targetOid: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertValidOwnerOrRepo(value: string, label: string): void {
  if (!OWNER_REPO_RE.test(value) || value === "." || value === "..") {
    throw new GitHubApiError({
      status: 400,
      code: "INVALID_INPUT",
      message: `Invalid GitHub ${label}: ${JSON.stringify(value)}`,
    });
  }
}

function assertValidOid(oid: string, label: string): void {
  if (!GIT_OID_RE.test(oid)) {
    throw new GitHubApiError({
      status: 400,
      code: "INVALID_INPUT",
      message: `Invalid Git commit OID for ${label}.`,
    });
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Validate a Git branch or tag ref name against `git check-ref-format` safety rules.
 */
export function isValidGitRefName(refName: string): boolean {
  if (refName.length === 0 || refName.length > 128 || hasControlChar(refName)) {
    return false;
  }
  if (
    refName.startsWith("/") ||
    refName.endsWith("/") ||
    refName.startsWith(".") ||
    refName.endsWith(".") ||
    refName.includes("..") ||
    refName.includes("//") ||
    refName.includes("@{") ||
    /[ ~^:?*[\]\\]/.test(refName)
  ) {
    return false;
  }
  const segments = refName.split("/");
  for (const seg of segments) {
    if (
      seg.length === 0 ||
      seg.startsWith(".") ||
      seg.endsWith(".") ||
      seg.endsWith(".lock")
    ) {
      return false;
    }
  }
  return true;
}

function assertValidRefName(refName: string, label: string): void {
  if (!isValidGitRefName(refName)) {
    throw new GitHubApiError({
      status: 400,
      code: "INVALID_INPUT",
      message: `Invalid Git ${label}: ${JSON.stringify(refName)}`,
    });
  }
}

function encodePathSegments(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function parseRateLimitReset(headers: Headers, nowMs: number): number | null {
  const retryAfter = headers.get("retry-after")?.trim() ?? null;
  if (retryAfter !== null && retryAfter.length > 0) {
    if (/^\d+$/.test(retryAfter)) {
      return nowMs + Number.parseInt(retryAfter, 10) * 1000;
    }
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) {
      return parsedDate;
    }
  }
  const resetHeader = headers.get("x-ratelimit-reset")?.trim() ?? null;
  if (resetHeader !== null && /^\d+$/.test(resetHeader)) {
    const epochSeconds = Number.parseInt(resetHeader, 10);
    if (epochSeconds > 0) {
      return epochSeconds * 1000;
    }
  }
  return null;
}

function extractRestErrorMessage(body: unknown, fallback: string): string {
  if (isPlainRecord(body) && typeof body.message === "string") {
    return body.message;
  }
  return fallback;
}

function isHeadMismatchMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("expectedheadoid") ||
    lower.includes("expected branch to point") ||
    lower.includes("head branch was modified") ||
    /\bis at [0-9a-f]{7,40}\b/i.test(message) ||
    lower.includes("fast forward")
  );
}

interface GraphQlErrorEntry {
  readonly message: string;
  readonly type?: string;
}

interface GraphQlResponse<T> {
  readonly data?: T;
  readonly errors?: readonly GraphQlErrorEntry[];
}

/**
 * Pure `fetch` GitHub App GraphQL and REST client for Cloudflare Workers.
 * Uses user-to-server tokens so `createCommitOnBranch` produces human-authored,
 * GitHub-verified signed commits without cloning repositories on the server.
 */
export class GitHubClient {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly apiOrigin: string;
  private readonly webOrigin: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly userAgent: string;
  private readonly now: () => number;

  constructor(options: GitHubClientOptions) {
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.apiOrigin = resolveOrigin(
      options.apiOrigin,
      DEFAULT_GITHUB_API_ORIGIN,
    );
    this.webOrigin = resolveOrigin(options.webOrigin, DEFAULT_GITHUB_ORIGIN);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.now = options.now ?? (() => Date.now());
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    const signal =
      init.signal ??
      (typeof AbortSignal !== "undefined" &&
      typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(this.timeoutMs)
        : undefined);
    try {
      return await this.fetchImpl(url, signal ? { ...init, signal } : init);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new GitHubApiError({
        status: 0,
        code: "NETWORK",
        message: `GitHub request failed: ${msg}`,
        retryable: true,
      });
    }
  }

  private async parseJsonBody(response: Response): Promise<unknown> {
    const raw = await response.text();
    if (raw.length === 0) {
      return null;
    }
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  private classifyHttpError(
    response: Response,
    body: unknown,
    context: string,
  ): GitHubApiError {
    const requestId = response.headers.get("x-github-request-id");
    const status = response.status;
    const message = extractRestErrorMessage(
      body,
      `${context} failed with HTTP ${status}`,
    );
    const remaining = response.headers.get("x-ratelimit-remaining");
    const retryAfter = response.headers.get("retry-after");
    const rateLimitResetAt = parseRateLimitReset(response.headers, this.now());

    if (
      status === 429 ||
      (status === 403 && (remaining === "0" || retryAfter !== null))
    ) {
      return new GitHubApiError({
        status,
        code: "RATE_LIMITED",
        message,
        retryable: true,
        rateLimitResetAt,
        requestId,
      });
    }
    if (status === 401) {
      return new GitHubApiError({
        status,
        code: "UNAUTHORIZED",
        message,
        retryable: false,
        requestId,
      });
    }
    if (status === 403) {
      return new GitHubApiError({
        status,
        code: "FORBIDDEN",
        message,
        retryable: false,
        requestId,
      });
    }
    if (status === 404) {
      return new GitHubApiError({
        status,
        code: "NOT_FOUND",
        message,
        retryable: false,
        requestId,
      });
    }
    if (status === 409) {
      return new GitHubApiError({
        status,
        code: "CONFLICT",
        message,
        retryable: false,
        requestId,
      });
    }
    if (status === 422) {
      return new GitHubApiError({
        status,
        code: "UNPROCESSABLE",
        message,
        retryable: false,
        requestId,
      });
    }
    return new GitHubApiError({
      status,
      code: "UPSTREAM",
      message,
      retryable: status >= 500,
      requestId,
    });
  }

  private async restJson<T>(
    accessToken: string,
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${accessToken}`,
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      "User-Agent": this.userAgent,
    };
    let serializedBody: string | undefined;
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(init.body);
    }

    const requestInit: RequestInit = {
      method: init.method ?? "GET",
      headers,
    };
    if (serializedBody !== undefined) {
      requestInit.body = serializedBody;
    }

    const response = await this.fetchWithTimeout(
      `${this.apiOrigin}${path}`,
      requestInit,
    );
    const body = await this.parseJsonBody(response);
    if (!response.ok) {
      throw this.classifyHttpError(response, body, `GitHub REST ${path}`);
    }
    return body as T;
  }

  private async graphql<T>(
    accessToken: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    const response = await this.fetchWithTimeout(`${this.apiOrigin}/graphql`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
        "User-Agent": this.userAgent,
      },
      body: JSON.stringify({ query, variables }),
    });

    const body = await this.parseJsonBody(response);
    if (!response.ok) {
      throw this.classifyHttpError(response, body, "GitHub GraphQL");
    }
    if (!isPlainRecord(body)) {
      throw new GitHubApiError({
        status: response.status,
        code: "UPSTREAM",
        message: "GitHub GraphQL returned a non-JSON response.",
        retryable: true,
        requestId: response.headers.get("x-github-request-id"),
      });
    }

    const parsed = body as GraphQlResponse<T>;
    const firstError = parsed.errors?.[0];
    if (firstError !== undefined) {
      const requestId = response.headers.get("x-github-request-id");
      const errType = firstError.type ?? "";
      const message = firstError.message;

      if (errType === "NOT_FOUND") {
        throw new GitHubApiError({
          status: 404,
          code: "NOT_FOUND",
          message,
          requestId,
        });
      }
      if (errType === "FORBIDDEN") {
        throw new GitHubApiError({
          status: 403,
          code: "FORBIDDEN",
          message,
          requestId,
        });
      }
      if (errType === "RATE_LIMITED") {
        throw new GitHubApiError({
          status: 429,
          code: "RATE_LIMITED",
          message,
          retryable: true,
          rateLimitResetAt: parseRateLimitReset(response.headers, this.now()),
          requestId,
        });
      }
      if (isHeadMismatchMessage(message)) {
        throw new GitHubApiError({
          status: 409,
          code: "CONFLICT",
          message,
          requestId,
        });
      }
      if (errType === "UNPROCESSABLE") {
        throw new GitHubApiError({
          status: 422,
          code: "UNPROCESSABLE",
          message,
          requestId,
        });
      }
      throw new GitHubApiError({
        status: 502,
        code: "UPSTREAM",
        message,
        requestId,
      });
    }

    if (parsed.data === undefined) {
      throw new GitHubApiError({
        status: 502,
        code: "UPSTREAM",
        message: "GitHub GraphQL response missing data field.",
        requestId: response.headers.get("x-github-request-id"),
      });
    }

    return parsed.data;
  }

  private parseOAuthTokenResponse(
    response: Response,
    body: unknown,
    context: string,
  ): GitHubTokenBundle {
    if (!response.ok) {
      throw this.classifyHttpError(response, body, context);
    }
    if (!isPlainRecord(body)) {
      throw new GitHubApiError({
        status: 502,
        code: "UPSTREAM",
        message: `${context} returned a non-JSON payload.`,
        retryable: true,
      });
    }

    if (typeof body.error === "string") {
      const desc =
        typeof body.error_description === "string"
          ? body.error_description
          : body.error;
      const isAuthFailure =
        body.error === "bad_verification_code" ||
        body.error === "bad_refresh_token" ||
        body.error === "incorrect_client_credentials" ||
        body.error === "access_denied" ||
        body.error === "expired_token";
      throw new GitHubApiError({
        status: isAuthFailure ? 401 : 400,
        code: isAuthFailure ? "UNAUTHORIZED" : "UPSTREAM",
        message: `${context} rejected by GitHub: ${desc}`,
      });
    }

    const accessToken =
      typeof body.access_token === "string" ? body.access_token : "";
    if (accessToken.length === 0) {
      throw new GitHubApiError({
        status: 502,
        code: "UPSTREAM",
        message: `${context} did not include access_token.`,
      });
    }

    const nowMs = this.now();
    const expiresInSec =
      typeof body.expires_in === "number" &&
      Number.isFinite(body.expires_in) &&
      body.expires_in > 0
        ? body.expires_in
        : 8 * 60 * 60;
    const refreshToken =
      typeof body.refresh_token === "string" && body.refresh_token.length > 0
        ? body.refresh_token
        : null;
    const refreshExpiresInSec =
      typeof body.refresh_token_expires_in === "number" &&
      Number.isFinite(body.refresh_token_expires_in) &&
      body.refresh_token_expires_in > 0
        ? body.refresh_token_expires_in
        : 180 * 24 * 60 * 60;

    return {
      accessToken,
      accessTokenExpiresAt: nowMs + expiresInSec * 1000,
      refreshToken,
      refreshTokenExpiresAt:
        refreshToken !== null ? nowMs + refreshExpiresInSec * 1000 : null,
    };
  }

  /**
   * Exchange a GitHub App OAuth authorization code for expiring user-to-server tokens.
   */
  async exchangeOAuthCode(params: {
    readonly code: string;
    readonly redirectUri: string;
  }): Promise<GitHubTokenBundle> {
    if (params.code.trim().length === 0) {
      throw new GitHubApiError({
        status: 400,
        code: "INVALID_INPUT",
        message: "GitHub OAuth authorization code must be non-empty.",
      });
    }

    const response = await this.fetchWithTimeout(
      `${this.webOrigin}/login/oauth/access_token`,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": this.userAgent,
        },
        body: JSON.stringify({
          client_id: this.clientId,
          client_secret: this.clientSecret,
          code: params.code,
          redirect_uri: params.redirectUri,
        }),
      },
    );

    const body = await this.parseJsonBody(response);
    return this.parseOAuthTokenResponse(
      response,
      body,
      "GitHub OAuth exchange",
    );
  }

  /**
   * Refresh an expiring GitHub App user-to-server token.
   */
  async refreshUserToken(refreshToken: string): Promise<GitHubTokenBundle> {
    if (refreshToken.trim().length === 0) {
      throw new GitHubApiError({
        status: 400,
        code: "INVALID_INPUT",
        message: "GitHub refresh token must be non-empty.",
      });
    }

    const response = await this.fetchWithTimeout(
      `${this.webOrigin}/login/oauth/access_token`,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": this.userAgent,
        },
        body: JSON.stringify({
          client_id: this.clientId,
          client_secret: this.clientSecret,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
      },
    );

    const body = await this.parseJsonBody(response);
    return this.parseOAuthTokenResponse(response, body, "GitHub token refresh");
  }

  /**
   * Fetch the authenticated GitHub user's identity (`GET /user`).
   */
  async getAuthenticatedUser(accessToken: string): Promise<GitHubUser> {
    const raw = await this.restJson<unknown>(accessToken, "/user");
    if (
      !isPlainRecord(raw) ||
      typeof raw.id !== "number" ||
      typeof raw.login !== "string"
    ) {
      throw new GitHubApiError({
        status: 502,
        code: "UPSTREAM",
        message: "GitHub /user response missing id or login.",
      });
    }
    return {
      id: raw.id,
      login: raw.login,
      name: typeof raw.name === "string" ? raw.name : null,
      avatarUrl: typeof raw.avatar_url === "string" ? raw.avatar_url : null,
    };
  }

  /**
   * List repositories accessible to the user through installations of this GitHub App.
   */
  async listAccessibleRepositories(
    accessToken: string,
  ): Promise<AccessibleReposResult> {
    interface RawInstallation {
      readonly id: number;
      readonly permissions: Readonly<Record<string, string>> | undefined;
    }
    const installations: RawInstallation[] = [];
    let truncated = false;

    for (let page = 1; page <= MAX_INSTALLATION_PAGES; page += 1) {
      const payload = await this.restJson<unknown>(
        accessToken,
        `/user/installations?per_page=100&page=${page}`,
      );
      if (!isPlainRecord(payload) || !Array.isArray(payload.installations)) {
        break;
      }
      const batch = payload.installations;
      for (const item of batch) {
        if (isPlainRecord(item) && typeof item.id === "number") {
          installations.push({
            id: item.id,
            permissions: isPlainRecord(item.permissions)
              ? (item.permissions as Record<string, string>)
              : undefined,
          });
        }
        if (installations.length >= MAX_INSTALLATIONS_SCAN) {
          truncated = true;
          break;
        }
      }
      if (truncated || batch.length < 100) {
        break;
      }
      if (page === MAX_INSTALLATION_PAGES) {
        truncated = true;
      }
    }

    const byId = new Map<number, AccessibleRepo>();

    for (const inst of installations) {
      const instCanWrite = inst.permissions?.contents === "write";
      for (let page = 1; page <= MAX_REPO_PAGES_PER_INSTALLATION; page += 1) {
        const payload = await this.restJson<unknown>(
          accessToken,
          `/user/installations/${inst.id}/repositories?per_page=100&page=${page}`,
        );
        if (!isPlainRecord(payload) || !Array.isArray(payload.repositories)) {
          break;
        }
        const batch = payload.repositories;
        for (const repo of batch) {
          if (
            !isPlainRecord(repo) ||
            typeof repo.id !== "number" ||
            typeof repo.full_name !== "string" ||
            typeof repo.name !== "string" ||
            !isPlainRecord(repo.owner) ||
            typeof repo.owner.login !== "string"
          ) {
            continue;
          }
          const repoPerms = isPlainRecord(repo.permissions)
            ? repo.permissions
            : null;
          const canWrite =
            instCanWrite && (repoPerms === null || repoPerms.push === true);
          const candidate: AccessibleRepo = {
            id: repo.id,
            fullName: repo.full_name,
            owner: repo.owner.login,
            name: repo.name,
            private: repo.private === true,
            defaultBranch:
              typeof repo.default_branch === "string" &&
              repo.default_branch.length > 0
                ? repo.default_branch
                : "main",
            installationId: inst.id,
            canWrite,
          };
          const existing = byId.get(candidate.id);
          if (existing === undefined || (!existing.canWrite && canWrite)) {
            byId.set(candidate.id, candidate);
          }
        }
        if (batch.length < 100) {
          break;
        }
        if (page === MAX_REPO_PAGES_PER_INSTALLATION) {
          truncated = true;
        }
      }
    }

    const repositories = [...byId.values()].sort((a, b) =>
      a.fullName.localeCompare(b.fullName),
    );
    return { repositories, truncated };
  }

  /**
   * Fetch repository metadata (`GET /repos/{owner}/{repo}`).
   */
  async getRepositoryInfo(
    accessToken: string,
    params: { readonly owner: string; readonly repo: string },
  ): Promise<RepoInfo> {
    assertValidOwnerOrRepo(params.owner, "owner");
    assertValidOwnerOrRepo(params.repo, "repo");
    const raw = await this.restJson<unknown>(
      accessToken,
      `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`,
    );
    if (
      !isPlainRecord(raw) ||
      typeof raw.id !== "number" ||
      typeof raw.full_name !== "string" ||
      typeof raw.name !== "string" ||
      !isPlainRecord(raw.owner) ||
      typeof raw.owner.login !== "string"
    ) {
      throw new GitHubApiError({
        status: 502,
        code: "UPSTREAM",
        message: "GitHub repository metadata response is malformed.",
      });
    }
    const perms = isPlainRecord(raw.permissions) ? raw.permissions : null;
    return {
      id: raw.id,
      fullName: raw.full_name,
      owner: raw.owner.login,
      name: raw.name,
      private: raw.private === true,
      defaultBranch:
        typeof raw.default_branch === "string" && raw.default_branch.length > 0
          ? raw.default_branch
          : "main",
      canWrite: perms?.push === true,
    };
  }

  /**
   * Single-subrequest file reader for the eager MCP `read` tool.
   */
  async readFile(
    accessToken: string,
    params: {
      readonly owner: string;
      readonly repo: string;
      readonly branch: string;
      readonly path: string;
    },
  ): Promise<ReadFileResult> {
    assertValidOwnerOrRepo(params.owner, "owner");
    assertValidOwnerOrRepo(params.repo, "repo");
    assertValidRefName(params.branch, "branch");

    const normalized = normalizeRelPath(params.path);
    if (normalized === null || hasGitMetadataSegment(normalized)) {
      throw new GitHubApiError({
        status: 400,
        code: "INVALID_INPUT",
        message: `Invalid or forbidden repository file path: ${JSON.stringify(params.path)}`,
      });
    }

    interface ReadFileGqlData {
      readonly repository: {
        readonly ref: {
          readonly target: { readonly oid?: string } | null;
        } | null;
        readonly object: {
          readonly __typename: string;
          readonly oid?: string;
          readonly byteSize?: number;
          readonly isBinary?: boolean;
          readonly text?: string | null;
        } | null;
      } | null;
    }

    const query = `
      query ReadMemoryFile(
        $owner: String!
        $name: String!
        $qualifiedRef: String!
        $expression: String!
      ) {
        repository(owner: $owner, name: $name) {
          ref(qualifiedName: $qualifiedRef) {
            target {
              ... on Commit {
                oid
              }
            }
          }
          object(expression: $expression) {
            __typename
            ... on Blob {
              oid
              byteSize
              isBinary
              text
            }
          }
        }
      }
    `;

    const data = await this.graphql<ReadFileGqlData>(accessToken, query, {
      owner: params.owner,
      name: params.repo,
      qualifiedRef: `refs/heads/${params.branch}`,
      expression: `refs/heads/${params.branch}:${normalized}`,
    });

    if (data.repository === null) {
      throw new GitHubApiError({
        status: 404,
        code: "NOT_FOUND",
        message: `Repository ${params.owner}/${params.repo} not found.`,
      });
    }

    const headOid =
      typeof data.repository.ref?.target?.oid === "string"
        ? data.repository.ref.target.oid
        : null;
    const obj = data.repository.object;

    if (obj === null) {
      return {
        headOid,
        exists: false,
        kind: "missing",
        oid: null,
        byteSize: 0,
        isBinary: false,
        content: null,
      };
    }

    if (obj.__typename === "Tree") {
      return {
        headOid,
        exists: true,
        kind: "tree",
        oid: typeof obj.oid === "string" ? obj.oid : null,
        byteSize: 0,
        isBinary: false,
        content: null,
      };
    }

    const isBinary = obj.isBinary === true;
    return {
      headOid,
      exists: true,
      kind: "blob",
      oid: typeof obj.oid === "string" ? obj.oid : null,
      byteSize: typeof obj.byteSize === "number" ? obj.byteSize : 0,
      isBinary,
      content: !isBinary && typeof obj.text === "string" ? obj.text : null,
    };
  }

  /**
   * Load a full (or filtered) virtual `MemoryTree` snapshot in O(ceil(files / 50) + 2) subrequests
   * using REST recursive tree enumeration + batched GraphQL blob fetching.
   * Gracefully handles empty repositories (`isEmpty: true, headOid: null`).
   */
  async loadMemorySnapshot(
    accessToken: string,
    options: LoadMemorySnapshotOptions,
  ): Promise<MemorySnapshot> {
    assertValidOwnerOrRepo(options.owner, "owner");
    assertValidOwnerOrRepo(options.repo, "repo");

    const maxBlobBytes = options.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES;
    const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

    let branch = options.branch;
    if (branch !== undefined) {
      assertValidRefName(branch, "branch");
    } else {
      const repoInfo = await this.getRepositoryInfo(accessToken, {
        owner: options.owner,
        repo: options.repo,
      });
      branch = repoInfo.defaultBranch;
    }

    let headOid: string | null = null;
    try {
      const refPayload = await this.restJson<unknown>(
        accessToken,
        `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/git/ref/heads/${encodePathSegments(branch)}`,
      );
      const expectedRef = `refs/heads/${branch}`;
      if (Array.isArray(refPayload)) {
        const exact = refPayload.find(
          (item) =>
            isPlainRecord(item) &&
            item.ref === expectedRef &&
            isPlainRecord(item.object) &&
            typeof item.object.sha === "string",
        );
        if (exact !== undefined) {
          headOid = (exact as { object: { sha: string } }).object.sha;
        }
      } else if (isPlainRecord(refPayload)) {
        if (
          refPayload.ref === expectedRef &&
          isPlainRecord(refPayload.object) &&
          typeof refPayload.object.sha === "string"
        ) {
          headOid = refPayload.object.sha;
        } else if (
          typeof refPayload.ref !== "string" ||
          refPayload.ref === expectedRef
        ) {
          throw new GitHubApiError({
            status: 502,
            code: "UPSTREAM",
            message: `GitHub ref response for branch '${branch}' is malformed.`,
          });
        }
      } else {
        throw new GitHubApiError({
          status: 502,
          code: "UPSTREAM",
          message: `GitHub ref response for branch '${branch}' is malformed.`,
        });
      }
    } catch (err) {
      if (
        !(
          err instanceof GitHubApiError &&
          (err.code === "NOT_FOUND" || err.code === "CONFLICT")
        )
      ) {
        throw err;
      }
    }

    if (headOid === null) {
      // Distinguish an empty repository / missing initial branch from a missing repository
      await this.getRepositoryInfo(accessToken, {
        owner: options.owner,
        repo: options.repo,
      });
      return {
        owner: options.owner,
        repo: options.repo,
        branch,
        isEmpty: true,
        headOid: null,
        tree: Object.create(null) as MemoryTree,
        skippedBinaryPaths: [],
        skippedOversizedPaths: [],
        truncated: false,
      };
    }

    assertValidOid(headOid, "branch head");

    interface RawTreeEntry {
      readonly path?: unknown;
      readonly type?: unknown;
      readonly sha?: unknown;
      readonly size?: unknown;
    }
    const treePayload = await this.restJson<unknown>(
      accessToken,
      `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/git/trees/${headOid}?recursive=1`,
    );

    if (!isPlainRecord(treePayload) || !Array.isArray(treePayload.tree)) {
      throw new GitHubApiError({
        status: 502,
        code: "UPSTREAM",
        message: "GitHub recursive tree response is malformed.",
      });
    }

    const truncated = treePayload.truncated === true;
    const skippedBinaryPaths: string[] = [];
    const skippedOversizedPaths: string[] = [];

    interface SelectedBlob {
      readonly path: string;
      readonly sha: string;
      readonly size: number;
    }
    const candidates: SelectedBlob[] = [];

    for (const rawEntry of treePayload.tree as RawTreeEntry[]) {
      if (
        rawEntry.type !== "blob" ||
        typeof rawEntry.path !== "string" ||
        typeof rawEntry.sha !== "string" ||
        !GIT_OID_RE.test(rawEntry.sha)
      ) {
        continue;
      }
      const normalized = normalizeRelPath(rawEntry.path);
      if (normalized === null || hasGitMetadataSegment(normalized)) {
        continue;
      }
      if (options.pathFilter && !options.pathFilter(normalized)) {
        continue;
      }
      const size =
        typeof rawEntry.size === "number" && Number.isFinite(rawEntry.size)
          ? rawEntry.size
          : 0;
      candidates.push({ path: normalized, sha: rawEntry.sha, size });
    }

    candidates.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const selected: SelectedBlob[] = [];
    let plannedBytes = 0;
    for (const candidate of candidates) {
      if (
        candidate.size > maxBlobBytes ||
        plannedBytes + candidate.size > maxTotalBytes
      ) {
        skippedOversizedPaths.push(candidate.path);
        continue;
      }
      plannedBytes += candidate.size;
      selected.push(candidate);
    }

    const tree = Object.create(null) as Record<string, string>;
    let actualTotalBytes = 0;

    for (let offset = 0; offset < selected.length; offset += BLOB_BATCH_SIZE) {
      const batch = selected.slice(offset, offset + BLOB_BATCH_SIZE);
      const varDecls: string[] = ["$owner: String!", "$name: String!"];
      const fieldLines: string[] = [];
      const variables: Record<string, unknown> = {
        owner: options.owner,
        name: options.repo,
      };

      for (let i = 0; i < batch.length; i += 1) {
        const entry = batch[i];
        if (entry === undefined) {
          continue;
        }
        varDecls.push(`$oid${i}: GitObjectID!`);
        fieldLines.push(
          `b${i}: object(oid: $oid${i}) { ... on Blob { isBinary text } }`,
        );
        variables[`oid${i}`] = entry.sha;
      }

      const query = `
        query FetchMemoryBlobs(${varDecls.join(", ")}) {
          repository(owner: $owner, name: $name) {
            ${fieldLines.join("\n            ")}
          }
        }
      `;

      const data = await this.graphql<{
        readonly repository: Record<
          string,
          { readonly isBinary?: boolean; readonly text?: string | null } | null
        > | null;
      }>(accessToken, query, variables);

      if (data.repository === null) {
        throw new GitHubApiError({
          status: 404,
          code: "NOT_FOUND",
          message: `Repository ${options.owner}/${options.repo} not found.`,
        });
      }

      for (let i = 0; i < batch.length; i += 1) {
        const entry = batch[i];
        if (entry === undefined) {
          continue;
        }
        const blob = data.repository[`b${i}`];
        if (blob === null || blob === undefined) {
          continue;
        }
        if (blob.isBinary === true) {
          skippedBinaryPaths.push(entry.path);
          continue;
        }
        if (typeof blob.text === "string") {
          const byteLen = utf8ByteLength(blob.text);
          if (
            byteLen > maxBlobBytes ||
            actualTotalBytes + byteLen > maxTotalBytes
          ) {
            skippedOversizedPaths.push(entry.path);
            continue;
          }
          actualTotalBytes += byteLen;
          tree[entry.path] = blob.text;
        } else {
          skippedOversizedPaths.push(entry.path);
        }
      }
    }

    skippedBinaryPaths.sort();
    skippedOversizedPaths.sort();

    return {
      owner: options.owner,
      repo: options.repo,
      branch,
      isEmpty: false,
      headOid,
      tree,
      skippedBinaryPaths,
      skippedOversizedPaths,
      truncated,
    };
  }

  /**
   * Create an atomic, GitHub-verified signed commit on `branch` via GraphQL `createCommitOnBranch`.
   */
  async createSignedCommit(
    accessToken: string,
    input: CreateSignedCommitInput,
  ): Promise<SignedCommitResult> {
    assertValidOwnerOrRepo(input.owner, "owner");
    assertValidOwnerOrRepo(input.repo, "repo");
    assertValidRefName(input.branch, "branch");
    assertValidOid(input.expectedHeadOid, "expectedHeadOid");

    const headline = input.headline.trim();
    if (headline.length === 0 || headline.includes("\n")) {
      throw new GitHubApiError({
        status: 400,
        code: "INVALID_INPUT",
        message: "Commit message headline must be a single non-empty line.",
      });
    }

    const seenAdditions = new Set<string>();
    const encodedAdditions = input.additions.map((file) => {
      const normalized = normalizeRelPath(file.path);
      if (normalized === null || isForbiddenWritePath(normalized)) {
        throw new GitHubApiError({
          status: 400,
          code: "INVALID_INPUT",
          message: `Invalid or forbidden commit addition path: ${JSON.stringify(file.path)}`,
        });
      }
      if (seenAdditions.has(normalized)) {
        throw new GitHubApiError({
          status: 400,
          code: "INVALID_INPUT",
          message: `Duplicate commit addition path: ${JSON.stringify(normalized)}`,
        });
      }
      seenAdditions.add(normalized);
      return {
        path: normalized,
        contents: utf8ToBase64(file.content),
      };
    });

    const seenDeletions = new Set<string>();
    const encodedDeletions = input.deletions.map((rawPath) => {
      const normalized = normalizeRelPath(rawPath);
      if (normalized === null || isForbiddenWritePath(normalized)) {
        throw new GitHubApiError({
          status: 400,
          code: "INVALID_INPUT",
          message: `Invalid or forbidden commit deletion path: ${JSON.stringify(rawPath)}`,
        });
      }
      if (seenDeletions.has(normalized)) {
        throw new GitHubApiError({
          status: 400,
          code: "INVALID_INPUT",
          message: `Duplicate commit deletion path: ${JSON.stringify(normalized)}`,
        });
      }
      if (seenAdditions.has(normalized)) {
        throw new GitHubApiError({
          status: 400,
          code: "INVALID_INPUT",
          message: `Commit path cannot appear in both additions and deletions: ${JSON.stringify(normalized)}`,
        });
      }
      seenDeletions.add(normalized);
      return { path: normalized };
    });

    if (encodedAdditions.length === 0 && encodedDeletions.length === 0) {
      throw new GitHubApiError({
        status: 400,
        code: "INVALID_INPUT",
        message: "Refusing to create an empty commit with no file changes.",
      });
    }

    const fileChanges: Record<string, unknown> = {};
    if (encodedAdditions.length > 0) {
      fileChanges.additions = encodedAdditions;
    }
    if (encodedDeletions.length > 0) {
      fileChanges.deletions = encodedDeletions;
    }

    const message: { headline: string; body?: string } = { headline };
    if (input.body !== undefined && input.body.trim().length > 0) {
      message.body = input.body;
    }

    interface CreateCommitGqlData {
      readonly createCommitOnBranch: {
        readonly commit: {
          readonly oid: string;
          readonly url: string;
          readonly committedDate: string;
          readonly signature: {
            readonly isValid: boolean;
            readonly state: string;
          } | null;
        } | null;
      } | null;
    }

    const mutation = `
      mutation CreateSignedMemoryCommit($input: CreateCommitOnBranchInput!) {
        createCommitOnBranch(input: $input) {
          commit {
            oid
            url
            committedDate
            signature {
              isValid
              state
            }
          }
        }
      }
    `;

    const data = await this.graphql<CreateCommitGqlData>(
      accessToken,
      mutation,
      {
        input: {
          branch: {
            repositoryNameWithOwner: `${input.owner}/${input.repo}`,
            branchName: input.branch,
          },
          expectedHeadOid: input.expectedHeadOid,
          message,
          fileChanges,
        },
      },
    );

    const commit = data.createCommitOnBranch?.commit;
    if (commit === null || commit === undefined) {
      throw new GitHubApiError({
        status: 502,
        code: "UPSTREAM",
        message: "GitHub createCommitOnBranch returned no commit payload.",
      });
    }

    return {
      oid: commit.oid,
      url: commit.url,
      committedDate: commit.committedDate,
      verified: commit.signature?.isValid === true,
      signatureState: commit.signature?.state ?? "UNSIGNED",
    };
  }

  /**
   * Bootstrap the initial commit of an empty repository via REST Contents API
   * (`createCommitOnBranch` requires an existing `expectedHeadOid`).
   */
  async initializeEmptyRepo(
    accessToken: string,
    input: InitializeEmptyRepoInput,
  ): Promise<InitializeEmptyRepoResult> {
    assertValidOwnerOrRepo(input.owner, "owner");
    assertValidOwnerOrRepo(input.repo, "repo");
    assertValidRefName(input.branch, "branch");

    const normalized = normalizeRelPath(input.path);
    if (normalized === null || isForbiddenWritePath(normalized)) {
      throw new GitHubApiError({
        status: 400,
        code: "INVALID_INPUT",
        message: `Invalid or forbidden bootstrap path: ${JSON.stringify(input.path)}`,
      });
    }

    const msg = input.message.trim();
    if (msg.length === 0) {
      throw new GitHubApiError({
        status: 400,
        code: "INVALID_INPUT",
        message: "Commit message must be non-empty.",
      });
    }

    let raw: unknown;
    try {
      raw = await this.restJson<unknown>(
        accessToken,
        `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/contents/${encodePathSegments(normalized)}`,
        {
          method: "PUT",
          body: {
            message: msg,
            content: utf8ToBase64(input.content),
            branch: input.branch,
          },
        },
      );
    } catch (err) {
      if (err instanceof GitHubApiError && err.code === "UNPROCESSABLE") {
        throw new GitHubApiError({
          status: 409,
          code: "CONFLICT",
          message: err.message,
          requestId: err.requestId,
        });
      }
      throw err;
    }

    if (
      !isPlainRecord(raw) ||
      !isPlainRecord(raw.commit) ||
      typeof raw.commit.sha !== "string"
    ) {
      throw new GitHubApiError({
        status: 502,
        code: "UPSTREAM",
        message: "GitHub Contents API bootstrap response missing commit SHA.",
      });
    }

    return {
      oid: raw.commit.sha,
      url: typeof raw.commit.html_url === "string" ? raw.commit.html_url : null,
    };
  }

  /**
   * Create an annotated-free lightweight Git backup tag (`refs/tags/<tagName>`)
   * pointing to `targetOid` (used before defragmentation).
   */
  async createBackupTag(
    accessToken: string,
    input: CreateBackupTagInput,
  ): Promise<BackupTagResult> {
    assertValidOwnerOrRepo(input.owner, "owner");
    assertValidOwnerOrRepo(input.repo, "repo");
    assertValidRefName(input.tagName, "tagName");
    assertValidOid(input.targetOid, "targetOid");

    const ref = `refs/tags/${input.tagName}`;
    try {
      await this.restJson<unknown>(
        accessToken,
        `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/git/refs`,
        {
          method: "POST",
          body: {
            ref,
            sha: input.targetOid,
          },
        },
      );
    } catch (err) {
      if (
        err instanceof GitHubApiError &&
        err.code === "UNPROCESSABLE" &&
        err.message.toLowerCase().includes("already exists")
      ) {
        throw new GitHubApiError({
          status: 409,
          code: "CONFLICT",
          message: `Backup tag '${input.tagName}' already exists.`,
          requestId: err.requestId,
        });
      }
      throw err;
    }

    return {
      ref,
      tagName: input.tagName,
      targetOid: input.targetOid,
    };
  }
}
