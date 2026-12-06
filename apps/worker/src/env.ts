import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export const WORKER_SERVICE_NAME = "lasting-trace-mcp-worker" as const;
export const WORKER_VERSION = "0.1.0" as const;

export const DEFAULT_MCP_ORIGIN = "https://mcp.lastingtrace.dev" as const;
export const DEFAULT_SITE_ORIGIN = "https://lastingtrace.dev" as const;
export const DEFAULT_GITHUB_API_ORIGIN = "https://api.github.com" as const;
export const DEFAULT_GITHUB_ORIGIN = "https://github.com" as const;

export const LASTING_TRACE_SCOPE_READ = "memory:read" as const;
export const LASTING_TRACE_SCOPE_WRITE = "memory:write" as const;
export const LASTING_TRACE_SCOPE_OFFLINE = "offline_access" as const;

export const LASTING_TRACE_OAUTH_SCOPES = [
  LASTING_TRACE_SCOPE_READ,
  LASTING_TRACE_SCOPE_WRITE,
  LASTING_TRACE_SCOPE_OFFLINE,
] as const;

export const LASTING_TRACE_REQUIRED_SCOPES = [
  LASTING_TRACE_SCOPE_READ,
  LASTING_TRACE_SCOPE_WRITE,
] as const;

export type LastingTraceOAuthScope =
  (typeof LASTING_TRACE_OAUTH_SCOPES)[number];

export interface KVNamespacePutOptions {
  readonly expiration?: number;
  readonly expirationTtl?: number;
  readonly metadata?: unknown;
}

export interface KVNamespaceListOptions {
  readonly prefix?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface KVNamespaceListKey {
  readonly name: string;
  readonly expiration?: number;
  readonly metadata?: unknown;
}

export interface KVNamespaceListResult {
  readonly keys: readonly KVNamespaceListKey[];
  readonly list_complete: boolean;
  readonly cursor?: string;
}

/**
 * Minimal structural contract matching Cloudflare Workers `KVNamespace`
 * so runtime modules stay zero-dependency and easy to unit-test.
 */
export interface KVNamespaceLike {
  get(key: string, type?: "text"): Promise<string | null>;
  get(key: string, options: { readonly type: "text" }): Promise<string | null>;
  get<T = unknown>(key: string, type: "json"): Promise<T | null>;
  get<T = unknown>(
    key: string,
    options: { readonly type: "json" },
  ): Promise<T | null>;
  put(
    key: string,
    value: string,
    options?: KVNamespacePutOptions,
  ): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: KVNamespaceListOptions): Promise<KVNamespaceListResult>;
}

export interface RateLimitOutcome {
  readonly success: boolean;
}

/**
 * Minimal structural contract matching Cloudflare Workers Rate Limiting binding.
 */
export interface RateLimitLike {
  limit(options: { readonly key: string }): Promise<RateLimitOutcome>;
}

export interface WorkerEnv {
  readonly OAUTH_KV: KVNamespaceLike;
  OAUTH_PROVIDER?: OAuthHelpers;
  readonly MCP_RATE_LIMITER?: RateLimitLike;
  readonly GITHUB_APP_CLIENT_ID: string;
  readonly GITHUB_APP_CLIENT_SECRET: string;
  readonly GITHUB_APP_SLUG: string;
  readonly TOKEN_ENCRYPTION_KEY: string;
  readonly COOKIE_ENCRYPTION_KEY: string;
  readonly MCP_ORIGIN?: string;
  readonly SITE_ORIGIN?: string;
  readonly GITHUB_API_ORIGIN?: string;
  readonly GITHUB_ORIGIN?: string;
}

/**
 * Non-secret OAuth grant properties attached to issued MCP tokens.
 * Plaintext GitHub tokens are NEVER stored here; only `tokenRecordId` references
 * the AES-256-GCM encrypted token bundle in `OAUTH_KV`.
 */
export interface OAuthGrantProps {
  readonly githubUserId: number;
  readonly githubLogin: string;
  readonly repoOwner: string;
  readonly repoName: string;
  readonly repoFullName: string;
  readonly defaultBranch: string;
  readonly installationId: number;
  readonly tokenRecordId: string;
}

/**
 * Validate and normalize an HTTP(S) origin string without trailing slash.
 */
export function resolveOrigin(
  raw: string | undefined,
  fallback: string,
): string {
  const candidate = (raw ?? "").trim();
  const value = candidate.length > 0 ? candidate : fallback;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid origin URL: ${JSON.stringify(value)}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Origin must use http(s): ${JSON.stringify(value)}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Origin URL must not embed credentials.");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error("Origin URL must not include query or hash components.");
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new Error("Origin URL must not include a path component.");
  }
  return parsed.origin;
}
