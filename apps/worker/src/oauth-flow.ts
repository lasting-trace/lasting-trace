import {
  AuthorizationError,
  type AuthRequest,
  authorizationErrorRedirect,
  CimdFetchError,
  GrantType,
  OAuthError,
  type OAuthHelpers,
  type TokenExchangeCallbackOptions,
  type TokenExchangeCallbackResult,
} from "@cloudflare/workers-oauth-provider";
import {
  decryptSecret,
  encryptSecret,
  parseEncryptionKeyRing,
  randomBase64Url,
  sha256Base64Url,
} from "./crypto.ts";
import {
  DEFAULT_GITHUB_API_ORIGIN,
  DEFAULT_GITHUB_ORIGIN,
  DEFAULT_MCP_ORIGIN,
  DEFAULT_SITE_ORIGIN,
  type KVNamespaceLike,
  LASTING_TRACE_OAUTH_SCOPES,
  LASTING_TRACE_REQUIRED_SCOPES,
  LASTING_TRACE_SCOPE_OFFLINE,
  LASTING_TRACE_SCOPE_READ,
  LASTING_TRACE_SCOPE_WRITE,
  type OAuthGrantProps,
  resolveOrigin,
  WORKER_SERVICE_NAME,
  WORKER_VERSION,
  type WorkerEnv,
} from "./env.ts";
import {
  type AccessibleRepo,
  GitHubApiError,
  GitHubClient,
  type GitHubUser,
} from "./github.ts";
import {
  applySecurityHtmlHeaders,
  renderConsentPage,
  renderErrorPage,
  renderLandingPage,
  renderPrivacyPage,
  renderRepoPickerPage,
  renderTermsPage,
} from "./pages.ts";
import { isAllowedAuthRedirectUri } from "./redirect-policy.ts";
import {
  EncryptedTokenStore,
  GitHubAuthExpiredError,
  type GitHubTokenBundle,
} from "./token-store.ts";

const PICKER_KV_PREFIX = "gh_pick:" as const;
const PICKER_COOKIE_PREFIX = "__Host-lasting-trace-picker-" as const;
const PICKER_TTL_SECONDS = 600;
const HANDLE_RE = /^[A-Za-z0-9_-]{16,128}$/;

const SUPPORTED_SCOPES_SET: ReadonlySet<string> = new Set(
  LASTING_TRACE_OAUTH_SCOPES,
);

export type GitHubClientFactory = (env: WorkerEnv) => GitHubClient;
export type TokenStoreResolver = (
  env: WorkerEnv,
) => Promise<EncryptedTokenStore>;

export interface OAuthFlowDependencies {
  readonly createGitHubClient?: GitHubClientFactory;
  readonly getTokenStore?: TokenStoreResolver;
  readonly now?: () => number;
}

/**
 * Create a per-KV, per-encryption-key memoized resolver for `EncryptedTokenStore`
 * so overlapping OAuth token refreshes and MCP tool calls share one `inFlightLookups`
 * map within the Worker isolate (avoiding concurrent single-use GitHub refresh races).
 */
export function createTokenStoreResolver(
  now: () => number = () => Date.now(),
): TokenStoreResolver {
  const cache = new WeakMap<
    KVNamespaceLike,
    {
      readonly rawKey: string;
      readonly promise: Promise<EncryptedTokenStore>;
    }
  >();

  return (env: WorkerEnv): Promise<EncryptedTokenStore> => {
    const existing = cache.get(env.OAUTH_KV);
    if (
      existing !== undefined &&
      existing.rawKey === env.TOKEN_ENCRYPTION_KEY
    ) {
      return existing.promise;
    }

    const rawKey = env.TOKEN_ENCRYPTION_KEY;
    const promise = parseEncryptionKeyRing(rawKey).then(
      (keyRing) =>
        new EncryptedTokenStore({
          kv: env.OAUTH_KV,
          keyRing,
          now,
        }),
    );
    const entry = { rawKey, promise };
    cache.set(env.OAUTH_KV, entry);
    promise.catch(() => {
      if (cache.get(env.OAUTH_KV) === entry) {
        cache.delete(env.OAUTH_KV);
      }
    });
    return promise;
  };
}

interface PickerSessionPayload {
  readonly authRequest: AuthRequest;
  readonly user: GitHubUser;
  readonly tokenBundle: GitHubTokenBundle;
  readonly writableRepos: readonly AccessibleRepo[];
  readonly readOnlyRepoCount: number;
  readonly truncated: boolean;
  readonly expiresAt: number;
}

class PickerSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PickerSessionError";
  }
}

export function defaultCreateGitHubClient(env: WorkerEnv): GitHubClient {
  return new GitHubClient({
    clientId: env.GITHUB_APP_CLIENT_ID,
    clientSecret: env.GITHUB_APP_CLIENT_SECRET,
    apiOrigin: resolveOrigin(env.GITHUB_API_ORIGIN, DEFAULT_GITHUB_API_ORIGIN),
    webOrigin: resolveOrigin(env.GITHUB_ORIGIN, DEFAULT_GITHUB_ORIGIN),
  });
}

function getOrigins(env: WorkerEnv): {
  readonly mcpOrigin: string;
  readonly siteOrigin: string;
  readonly githubOrigin: string;
} {
  return {
    mcpOrigin: resolveOrigin(env.MCP_ORIGIN, DEFAULT_MCP_ORIGIN),
    siteOrigin: resolveOrigin(env.SITE_ORIGIN, DEFAULT_SITE_ORIGIN),
    githubOrigin: resolveOrigin(env.GITHUB_ORIGIN, DEFAULT_GITHUB_ORIGIN),
  };
}

function htmlResponse(
  html: string,
  init: {
    readonly status?: number;
    readonly headers?: Headers;
    readonly cacheControl?: string;
    readonly allowFormRedirect?: boolean;
  } = {},
): Response {
  const headers = init.headers ?? new Headers();
  applySecurityHtmlHeaders(headers, {
    ...(init.cacheControl !== undefined
      ? { cacheControl: init.cacheControl }
      : {}),
    ...(init.allowFormRedirect !== undefined
      ? { allowFormRedirect: init.allowFormRedirect }
      : {}),
  });
  return new Response(html, {
    status: init.status ?? 200,
    headers,
  });
}

function headSafeResponse(request: Request, response: Response): Response {
  if (request.method !== "HEAD") {
    return response;
  }
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function handleStaticOrHealthRequest(
  request: Request,
  env: WorkerEnv,
): Response | null {
  const url = new URL(request.url);
  const { mcpOrigin, siteOrigin } = getOrigins(env);
  const staticOpts = {
    mcpOrigin,
    siteOrigin,
    githubAppSlug: env.GITHUB_APP_SLUG,
  };

  if (url.pathname === "/healthz") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    }
    const headers = new Headers({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    return headSafeResponse(
      request,
      new Response(
        JSON.stringify({
          status: "ok",
          service: WORKER_SERVICE_NAME,
          version: WORKER_VERSION,
        }),
        { status: 200, headers },
      ),
    );
  }

  if (
    url.pathname === "/" ||
    url.pathname === "/privacy" ||
    url.pathname === "/terms"
  ) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    }
    let html: string;
    if (url.pathname === "/") {
      html = renderLandingPage(staticOpts);
    } else if (url.pathname === "/privacy") {
      html = renderPrivacyPage(staticOpts);
    } else {
      html = renderTermsPage(staticOpts);
    }
    return headSafeResponse(
      request,
      htmlResponse(html, { status: 200, cacheControl: "public, max-age=300" }),
    );
  }

  return null;
}

function readCookie(request: Request, cookieName: string): string | null {
  const header = request.headers.get("Cookie");
  if (header === null || header.length === 0) {
    return null;
  }
  const pairs = header.split(";");
  for (const pair of pairs) {
    const eqIndex = pair.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const name = pair.slice(0, eqIndex).trim();
    if (name === cookieName) {
      return pair.slice(eqIndex + 1).trim();
    }
  }
  return null;
}

function pickerCookieName(handleHash: string): string {
  return `${PICKER_COOKIE_PREFIX}${handleHash.slice(0, 16)}`;
}

function formatPickerCookie(
  name: string,
  value: string,
  maxAgeSeconds: number,
): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function clearPickerCookie(name: string): string {
  return `${name}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
}

function buildPickerAad(handle: string, cookieToken: string): string {
  return `lasting-trace:picker:v1:${handle}:${cookieToken}`;
}

async function createPickerSession(
  env: WorkerEnv,
  payload: PickerSessionPayload,
  headers: Headers,
  now: () => number,
): Promise<{ readonly handle: string; readonly headers: Headers }> {
  const remainingSeconds = Math.ceil((payload.expiresAt - now()) / 1000);
  if (remainingSeconds <= 0) {
    throw new PickerSessionError(
      "This repository selection session expired. Please sign in again.",
    );
  }
  const kvTtlSeconds = Math.max(60, remainingSeconds);
  const handle = randomBase64Url(32);
  const cookieToken = randomBase64Url(32);
  const handleHash = await sha256Base64Url(handle);
  const cookieKeyRing = await parseEncryptionKeyRing(env.COOKIE_ENCRYPTION_KEY);
  const envelope = await encryptSecret(
    cookieKeyRing,
    JSON.stringify(payload),
    buildPickerAad(handle, cookieToken),
  );
  await env.OAUTH_KV.put(`${PICKER_KV_PREFIX}${handleHash}`, envelope, {
    expirationTtl: kvTtlSeconds,
  });
  headers.append(
    "Set-Cookie",
    formatPickerCookie(
      pickerCookieName(handleHash),
      cookieToken,
      remainingSeconds,
    ),
  );
  headers.set("Cache-Control", "no-store");
  return { handle, headers };
}

function isValidPickerPayload(value: unknown): value is PickerSessionPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (
    typeof rec.authRequest !== "object" ||
    rec.authRequest === null ||
    typeof rec.user !== "object" ||
    rec.user === null ||
    typeof rec.tokenBundle !== "object" ||
    rec.tokenBundle === null ||
    !Array.isArray(rec.writableRepos) ||
    typeof rec.readOnlyRepoCount !== "number" ||
    typeof rec.truncated !== "boolean" ||
    typeof rec.expiresAt !== "number" ||
    !Number.isFinite(rec.expiresAt)
  ) {
    return false;
  }
  return true;
}

async function openAndConsumePickerSession(
  request: Request,
  env: WorkerEnv,
  handle: string,
  now: () => number,
): Promise<{
  readonly payload: PickerSessionPayload;
  readonly clearHeaders: Headers;
}> {
  if (!HANDLE_RE.test(handle)) {
    throw new PickerSessionError(
      "Missing or invalid repository selection session.",
    );
  }
  const handleHash = await sha256Base64Url(handle);
  const cookieName = pickerCookieName(handleHash);
  const cookieToken = readCookie(request, cookieName);
  if (cookieToken === null || cookieToken.length === 0) {
    throw new PickerSessionError(
      "This repository selection session was not started in this browser.",
    );
  }
  const kvKey = `${PICKER_KV_PREFIX}${handleHash}`;
  const envelope = await env.OAUTH_KV.get(kvKey, "text");
  if (envelope === null) {
    throw new PickerSessionError(
      "This repository selection session expired or was already used.",
    );
  }

  let parsed: unknown;
  try {
    const cookieKeyRing = await parseEncryptionKeyRing(
      env.COOKIE_ENCRYPTION_KEY,
    );
    const plaintext = await decryptSecret(
      cookieKeyRing,
      envelope,
      buildPickerAad(handle, cookieToken),
    );
    parsed = JSON.parse(plaintext);
  } catch {
    throw new PickerSessionError(
      "This repository selection session could not be verified.",
    );
  }

  if (!isValidPickerPayload(parsed)) {
    throw new PickerSessionError(
      "This repository selection session is malformed.",
    );
  }

  await env.OAUTH_KV.delete(kvKey);
  if (now() >= parsed.expiresAt) {
    throw new PickerSessionError(
      "This repository selection session expired. Please sign in again.",
    );
  }

  const clearHeaders = new Headers({ "Cache-Control": "no-store" });
  clearHeaders.append("Set-Cookie", clearPickerCookie(cookieName));
  return { payload: parsed, clearHeaders };
}

async function readFormDataSafe(request: Request): Promise<FormData | null> {
  try {
    return await request.formData();
  } catch {
    return null;
  }
}

/**
 * Compute scopes offered on the OAuth consent page.
 * Always offers `offline_access` (opt-outable on the form) because RFC 9728
 * Protected Resource Metadata intentionally omits `offline_access`, so MCP
 * clients like Antigravity request only resource scopes (`memory:read`,
 * `memory:write`). Never escalates a read-only `memory:read` request to
 * `memory:write`.
 */
function computeOfferedScopes(requestedScopes: readonly string[]): string[] {
  if (requestedScopes.length === 0) {
    return [...LASTING_TRACE_OAUTH_SCOPES];
  }
  const requestedSet = new Set(requestedScopes);
  if (requestedSet.has(LASTING_TRACE_SCOPE_WRITE)) {
    requestedSet.add(LASTING_TRACE_SCOPE_READ);
  }
  const resourceScopes = LASTING_TRACE_REQUIRED_SCOPES.filter((scope) =>
    requestedSet.has(scope),
  );
  if (resourceScopes.length === 0) {
    return [...LASTING_TRACE_OAUTH_SCOPES];
  }
  return [...resourceScopes, LASTING_TRACE_SCOPE_OFFLINE];
}

function getOAuthHelpers(env: WorkerEnv): OAuthHelpers {
  if (env.OAUTH_PROVIDER === undefined) {
    throw new Error("OAUTH_PROVIDER binding is unavailable on WorkerEnv.");
  }
  return env.OAUTH_PROVIDER;
}

async function completeRepoAuthorization(params: {
  readonly env: WorkerEnv;
  readonly oauth: OAuthHelpers;
  readonly authRequest: AuthRequest;
  readonly user: GitHubUser;
  readonly repo: AccessibleRepo;
  readonly tokenBundle: GitHubTokenBundle;
  readonly headers: Headers;
  readonly getTokenStore: TokenStoreResolver;
}): Promise<Response> {
  const tokenRecordId = randomBase64Url(24);
  const tokenStore = await params.getTokenStore(params.env);

  await tokenStore.saveToken(
    tokenRecordId,
    {
      githubUserId: params.user.id,
      repoFullName: params.repo.fullName,
    },
    params.tokenBundle,
  );

  const props: OAuthGrantProps = {
    githubUserId: params.user.id,
    githubLogin: params.user.login,
    repoOwner: params.repo.owner,
    repoName: params.repo.name,
    repoFullName: params.repo.fullName,
    defaultBranch: params.repo.defaultBranch,
    installationId: params.repo.installationId,
    tokenRecordId,
  };

  let redirectTo: string;
  try {
    const completed = await params.oauth.completeAuthorization({
      request: params.authRequest,
      userId: String(params.user.id),
      metadata: {
        githubLogin: params.user.login,
        repoFullName: params.repo.fullName,
      },
      scope:
        params.authRequest.scope.length > 0
          ? params.authRequest.scope
          : [...LASTING_TRACE_REQUIRED_SCOPES],
      props,
    });
    redirectTo = completed.redirectTo;
  } catch (err) {
    await tokenStore.deleteToken(tokenRecordId).catch(() => undefined);
    throw err;
  }

  params.headers.set("Location", redirectTo);
  params.headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers: params.headers });
}

function handleAuthorizationErrors(
  error: unknown,
  siteOrigin: string,
): Response {
  if (error instanceof AuthorizationError && error.redirectTo !== undefined) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: error.redirectTo,
        "Cache-Control": "no-store",
      },
    });
  }
  if (error instanceof AuthorizationError) {
    return htmlResponse(
      renderErrorPage({
        title: "Authorization Failed",
        message: error.description,
        siteOrigin,
      }),
      { status: 400 },
    );
  }
  if (error instanceof CimdFetchError) {
    return htmlResponse(
      renderErrorPage({
        title: "Client Verification Failed",
        message:
          "The client's OAuth metadata document could not be fetched or validated.",
        siteOrigin,
      }),
      { status: 400 },
    );
  }
  if (error instanceof PickerSessionError) {
    return htmlResponse(
      renderErrorPage({
        title: "Session Expired",
        message: error.message,
        siteOrigin,
      }),
      { status: 400 },
    );
  }
  throw error;
}

/**
 * Create the `defaultHandler` for `@cloudflare/workers-oauth-provider`, owning:
 * - Static & health routes (`/`, `/privacy`, `/terms`, `/healthz`)
 * - Confused-deputy-safe OAuth consent (`GET /authorize`, `POST /authorize`)
 * - GitHub App OAuth callback + auto-select / single-repo picker (`GET /callback`, `POST /select-repo`)
 */
export function createDefaultHandler(
  deps: OAuthFlowDependencies = {},
): ExportedHandler<WorkerEnv> {
  const createGitHubClient =
    deps.createGitHubClient ?? defaultCreateGitHubClient;
  const now = deps.now ?? (() => Date.now());
  const getTokenStore = deps.getTokenStore ?? createTokenStoreResolver(now);

  return {
    async fetch(request: Request, env: WorkerEnv): Promise<Response> {
      const staticResp = handleStaticOrHealthRequest(request, env);
      if (staticResp !== null) {
        return staticResp;
      }

      const url = new URL(request.url);
      const { mcpOrigin, siteOrigin, githubOrigin } = getOrigins(env);

      try {
        if (url.pathname === "/authorize") {
          const oauth = getOAuthHelpers(env);

          if (request.method === "GET") {
            const authRequest = await oauth.parseAuthRequest(request);

            if (
              !isAllowedAuthRedirectUri(
                authRequest.clientId,
                authRequest.redirectUri,
              )
            ) {
              return htmlResponse(
                renderErrorPage({
                  title: "Redirect URI Not Permitted",
                  message:
                    "This client's redirect URI is not permitted by Lasting Trace's authorization policy.",
                  siteOrigin,
                }),
                { status: 400 },
              );
            }

            const unsupportedScope = authRequest.scope.find(
              (scope) => !SUPPORTED_SCOPES_SET.has(scope),
            );
            if (unsupportedScope !== undefined) {
              return new Response(null, {
                status: 302,
                headers: {
                  Location: authorizationErrorRedirect(
                    authRequest,
                    "invalid_scope",
                    `Unsupported scope requested: ${unsupportedScope}`,
                  ),
                  "Cache-Control": "no-store",
                },
              });
            }

            const details = await oauth.describeConsent(authRequest);
            const consent = await oauth.beginConsent(authRequest);
            const offeredScopes = computeOfferedScopes(authRequest.scope);

            const html = renderConsentPage({
              details,
              handle: consent.handle,
              offeredScopes,
              selectedScopes: offeredScopes,
              siteOrigin,
            });
            return htmlResponse(html, {
              status: 200,
              headers: consent.headers,
              allowFormRedirect: true,
            });
          }

          if (request.method === "POST") {
            const form = await readFormDataSafe(request);
            if (form === null) {
              return htmlResponse(
                renderErrorPage({
                  title: "Invalid Request",
                  message: "Expected form-encoded authorization submission.",
                  siteOrigin,
                }),
                { status: 400 },
              );
            }

            const handle = String(form.get("handle") ?? "").trim();
            const decision = String(form.get("decision") ?? "").trim();

            if (decision !== "approve") {
              const denied = await oauth.denyConsent(request, handle, {
                description: "The user declined authorization.",
              });
              return new Response(null, {
                status: 302,
                headers: denied.headers,
              });
            }

            const submittedScopes = [
              ...new Set(
                form
                  .getAll("scope")
                  .map((value) => String(value).trim())
                  .filter((value) => value.length > 0),
              ),
            ];

            if (
              submittedScopes.length === 0 ||
              !submittedScopes.includes(LASTING_TRACE_SCOPE_READ)
            ) {
              return htmlResponse(
                renderErrorPage({
                  title: "Permission Required",
                  message:
                    "At least read access (memory:read) must be granted to connect Lasting Trace. Click Back to adjust permissions or click Deny.",
                  siteOrigin,
                }),
                { status: 400 },
              );
            }

            const approved = await oauth.approveConsent(request, handle, {
              scope: submittedScopes,
            });
            const upstream = await oauth.beginUpstream(approved.request, {
              headers: approved.headers,
            });

            const githubAuthorizeUrl = new URL(
              "/login/oauth/authorize",
              githubOrigin,
            );
            githubAuthorizeUrl.searchParams.set(
              "client_id",
              env.GITHUB_APP_CLIENT_ID,
            );
            githubAuthorizeUrl.searchParams.set(
              "redirect_uri",
              `${mcpOrigin}/callback`,
            );
            githubAuthorizeUrl.searchParams.set("state", upstream.state);

            upstream.headers.set("Location", githubAuthorizeUrl.toString());
            return new Response(null, {
              status: 302,
              headers: upstream.headers,
            });
          }

          return new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: "GET, POST" },
          });
        }

        if (url.pathname === "/callback") {
          if (request.method !== "GET") {
            return new Response("Method Not Allowed", {
              status: 405,
              headers: { Allow: "GET" },
            });
          }

          const oauth = getOAuthHelpers(env);
          const resumed = await oauth.finishUpstream(request);
          const githubError = url.searchParams.get("error");
          if (githubError !== null && githubError.length > 0) {
            const redirectTo = authorizationErrorRedirect(
              resumed.request,
              "access_denied",
              "GitHub sign-in was canceled or denied.",
            );
            resumed.headers.set("Location", redirectTo);
            return new Response(null, {
              status: 302,
              headers: resumed.headers,
            });
          }

          const code = (url.searchParams.get("code") ?? "").trim();
          if (code.length === 0) {
            const redirectTo = authorizationErrorRedirect(
              resumed.request,
              "server_error",
              "GitHub did not return an authorization code.",
            );
            resumed.headers.set("Location", redirectTo);
            return new Response(null, {
              status: 302,
              headers: resumed.headers,
            });
          }

          const github = createGitHubClient(env);
          let tokenBundle: GitHubTokenBundle;
          let user: GitHubUser;
          let accessible: Awaited<
            ReturnType<GitHubClient["listAccessibleRepositories"]>
          >;

          try {
            tokenBundle = await github.exchangeOAuthCode({
              code,
              redirectUri: `${mcpOrigin}/callback`,
            });
            user = await github.getAuthenticatedUser(tokenBundle.accessToken);
            accessible = await github.listAccessibleRepositories(
              tokenBundle.accessToken,
            );
          } catch (err) {
            if (err instanceof GitHubApiError) {
              const oauthCode =
                err.retryable || err.code === "RATE_LIMITED"
                  ? "temporarily_unavailable"
                  : "server_error";
              const redirectTo = authorizationErrorRedirect(
                resumed.request,
                oauthCode,
                "Unable to complete GitHub sign-in; please try again.",
              );
              resumed.headers.set("Location", redirectTo);
              return new Response(null, {
                status: 302,
                headers: resumed.headers,
              });
            }
            throw err;
          }

          const writableRepos = accessible.repositories.filter(
            (repo) => repo.canWrite,
          );
          const readOnlyRepoCount =
            accessible.repositories.length - writableRepos.length;

          if (writableRepos.length === 1 && !accessible.truncated) {
            const singleRepo = writableRepos[0];
            if (singleRepo !== undefined) {
              return await completeRepoAuthorization({
                env,
                oauth,
                authRequest: resumed.request,
                user,
                repo: singleRepo,
                tokenBundle,
                headers: resumed.headers,
                getTokenStore,
              });
            }
          }

          const picker = await createPickerSession(
            env,
            {
              authRequest: resumed.request,
              user,
              tokenBundle,
              writableRepos,
              readOnlyRepoCount,
              truncated: accessible.truncated,
              expiresAt: now() + PICKER_TTL_SECONDS * 1000,
            },
            resumed.headers,
            now,
          );

          const html = renderRepoPickerPage({
            githubLogin: user.login,
            githubAppSlug: env.GITHUB_APP_SLUG,
            githubOrigin,
            siteOrigin,
            handle: picker.handle,
            repositories: writableRepos,
            readOnlyRepoCount,
            truncated: accessible.truncated,
          });

          return htmlResponse(html, {
            status: 200,
            headers: picker.headers,
            allowFormRedirect: true,
          });
        }

        if (url.pathname === "/select-repo") {
          if (request.method !== "POST") {
            return new Response("Method Not Allowed", {
              status: 405,
              headers: { Allow: "POST" },
            });
          }

          const oauth = getOAuthHelpers(env);
          const form = await readFormDataSafe(request);
          if (form === null) {
            return htmlResponse(
              renderErrorPage({
                title: "Invalid Request",
                message: "Expected form-encoded repository selection.",
                siteOrigin,
              }),
              { status: 400 },
            );
          }

          const handle = String(form.get("handle") ?? "").trim();
          const action = String(form.get("action") ?? "select").trim();

          const { payload, clearHeaders } = await openAndConsumePickerSession(
            request,
            env,
            handle,
            now,
          );

          if (action === "cancel") {
            const redirectTo = authorizationErrorRedirect(
              payload.authRequest,
              "access_denied",
              "Repository selection was canceled.",
            );
            clearHeaders.set("Location", redirectTo);
            return new Response(null, { status: 302, headers: clearHeaders });
          }

          if (action === "refresh") {
            const github = createGitHubClient(env);
            let accessible: Awaited<
              ReturnType<GitHubClient["listAccessibleRepositories"]>
            >;
            try {
              accessible = await github.listAccessibleRepositories(
                payload.tokenBundle.accessToken,
              );
            } catch (err) {
              if (err instanceof GitHubApiError) {
                if (err.code === "UNAUTHORIZED") {
                  return htmlResponse(
                    renderErrorPage({
                      title: "GitHub Session Expired",
                      message:
                        "Your GitHub sign-in expired while selecting a repository. Please restart authorization.",
                      siteOrigin,
                    }),
                    { status: 400, headers: clearHeaders },
                  );
                }
                const rotated = await createPickerSession(
                  env,
                  payload,
                  clearHeaders,
                  now,
                );
                return htmlResponse(
                  renderRepoPickerPage({
                    githubLogin: payload.user.login,
                    githubAppSlug: env.GITHUB_APP_SLUG,
                    githubOrigin,
                    siteOrigin,
                    handle: rotated.handle,
                    repositories: payload.writableRepos,
                    readOnlyRepoCount: payload.readOnlyRepoCount,
                    truncated: payload.truncated,
                    errorMessage:
                      "Could not reach GitHub right now. Please try refreshing again.",
                  }),
                  {
                    status: 503,
                    headers: rotated.headers,
                    allowFormRedirect: true,
                  },
                );
              }
              throw err;
            }

            const writableRepos = accessible.repositories.filter(
              (repo) => repo.canWrite,
            );
            const readOnlyRepoCount =
              accessible.repositories.length - writableRepos.length;

            if (writableRepos.length === 1 && !accessible.truncated) {
              const singleRepo = writableRepos[0];
              if (singleRepo !== undefined) {
                return await completeRepoAuthorization({
                  env,
                  oauth,
                  authRequest: payload.authRequest,
                  user: payload.user,
                  repo: singleRepo,
                  tokenBundle: payload.tokenBundle,
                  headers: clearHeaders,
                  getTokenStore,
                });
              }
            }

            const rotated = await createPickerSession(
              env,
              {
                ...payload,
                writableRepos,
                readOnlyRepoCount,
                truncated: accessible.truncated,
              },
              clearHeaders,
              now,
            );

            return htmlResponse(
              renderRepoPickerPage({
                githubLogin: payload.user.login,
                githubAppSlug: env.GITHUB_APP_SLUG,
                githubOrigin,
                siteOrigin,
                handle: rotated.handle,
                repositories: writableRepos,
                readOnlyRepoCount,
                truncated: accessible.truncated,
              }),
              {
                status: 200,
                headers: rotated.headers,
                allowFormRedirect: true,
              },
            );
          }

          if (action === "select") {
            const selectedFullName = String(form.get("repo") ?? "").trim();
            const selectedRepo = payload.writableRepos.find(
              (repo) => repo.fullName === selectedFullName,
            );

            if (selectedRepo === undefined) {
              if (
                selectedFullName.length === 0 &&
                payload.writableRepos.length > 0
              ) {
                const rotated = await createPickerSession(
                  env,
                  payload,
                  clearHeaders,
                  now,
                );
                return htmlResponse(
                  renderRepoPickerPage({
                    githubLogin: payload.user.login,
                    githubAppSlug: env.GITHUB_APP_SLUG,
                    githubOrigin,
                    siteOrigin,
                    handle: rotated.handle,
                    repositories: payload.writableRepos,
                    readOnlyRepoCount: payload.readOnlyRepoCount,
                    truncated: payload.truncated,
                    errorMessage: "Please select a repository to connect.",
                  }),
                  {
                    status: 400,
                    headers: rotated.headers,
                    allowFormRedirect: true,
                  },
                );
              }

              return htmlResponse(
                renderErrorPage({
                  title: "Repository Not Authorized",
                  message:
                    "The submitted repository is not in your authorized installation list.",
                  siteOrigin,
                }),
                { status: 400, headers: clearHeaders },
              );
            }

            return await completeRepoAuthorization({
              env,
              oauth,
              authRequest: payload.authRequest,
              user: payload.user,
              repo: selectedRepo,
              tokenBundle: payload.tokenBundle,
              headers: clearHeaders,
              getTokenStore,
            });
          }

          return htmlResponse(
            renderErrorPage({
              title: "Invalid Action",
              message: "Unsupported repository selection action.",
              siteOrigin,
            }),
            { status: 400, headers: clearHeaders },
          );
        }

        return htmlResponse(
          renderErrorPage({
            title: "Not Found",
            message: "The requested endpoint does not exist.",
            siteOrigin,
          }),
          { status: 404 },
        );
      } catch (error) {
        return handleAuthorizationErrors(error, siteOrigin);
      }
    },
  };
}

function isValidOAuthGrantProps(value: unknown): value is OAuthGrantProps {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.githubUserId === "number" &&
    Number.isSafeInteger(rec.githubUserId) &&
    rec.githubUserId > 0 &&
    typeof rec.githubLogin === "string" &&
    rec.githubLogin.length > 0 &&
    typeof rec.repoOwner === "string" &&
    rec.repoOwner.length > 0 &&
    typeof rec.repoName === "string" &&
    rec.repoName.length > 0 &&
    typeof rec.repoFullName === "string" &&
    rec.repoFullName.length > 0 &&
    typeof rec.defaultBranch === "string" &&
    rec.defaultBranch.length > 0 &&
    typeof rec.installationId === "number" &&
    Number.isSafeInteger(rec.installationId) &&
    rec.installationId >= 0 &&
    typeof rec.tokenRecordId === "string" &&
    rec.tokenRecordId.length > 0
  );
}

/**
 * Create the `tokenExchangeCallback` for `OAuthProvider`.
 *
 * - On `authorization_code` grants: honors `offline_access` consent by returning
 *   `refreshTokenTTL: 0` whenever `offline_access` was not granted.
 * - On `refresh_token` grants: verifies/refreshes the encrypted GitHub user token
 *   through a shared isolate-scoped `EncryptedTokenStore` so concurrent refreshes
 *   coalesce cleanly:
 *   - Permanent GitHub auth expiration/revocation throws `OAuthError("invalid_grant")`,
 *     causing `OAuthProvider` to revoke the stale MCP grant cleanly.
 *   - Transient GitHub rate limits or 5xx outages throw `OAuthError("temporarily_unavailable")`,
 *     preserving the grant so the MCP client can retry.
 */
export function createTokenExchangeCallback(
  deps: OAuthFlowDependencies = {},
): (
  options: TokenExchangeCallbackOptions<WorkerEnv>,
) => Promise<TokenExchangeCallbackResult | undefined> {
  const createGitHubClient =
    deps.createGitHubClient ?? defaultCreateGitHubClient;
  const now = deps.now ?? (() => Date.now());
  const getTokenStore = deps.getTokenStore ?? createTokenStoreResolver(now);

  return async (
    options: TokenExchangeCallbackOptions<WorkerEnv>,
  ): Promise<TokenExchangeCallbackResult | undefined> => {
    if (options.grantType === GrantType.AUTHORIZATION_CODE) {
      if (!options.scope.includes(LASTING_TRACE_SCOPE_OFFLINE)) {
        return { refreshTokenTTL: 0 };
      }
      return undefined;
    }

    if (options.grantType !== GrantType.REFRESH_TOKEN) {
      return undefined;
    }

    if (!isValidOAuthGrantProps(options.props)) {
      throw new OAuthError("invalid_grant", {
        description:
          "Grant properties are invalid or outdated; please reconnect Lasting Trace.",
      });
    }

    const props = options.props;
    const tokenStore = await getTokenStore(options.env);
    const github = createGitHubClient(options.env);

    try {
      await tokenStore.getValidAccessToken(
        props.tokenRecordId,
        {
          githubUserId: props.githubUserId,
          repoFullName: props.repoFullName,
        },
        (refreshToken) => github.refreshUserToken(refreshToken),
      );
    } catch (error) {
      if (error instanceof GitHubAuthExpiredError) {
        throw new OAuthError("invalid_grant", {
          description:
            "GitHub authorization expired or was revoked; please reconnect Lasting Trace.",
        });
      }
      if (error instanceof GitHubApiError) {
        if (error.code === "UNAUTHORIZED") {
          throw new OAuthError("invalid_grant", {
            description:
              "GitHub rejected the authorization; please reconnect Lasting Trace.",
          });
        }
        if (error.code === "RATE_LIMITED") {
          const retryAfterSeconds =
            error.rateLimitResetAt !== null
              ? Math.max(1, Math.ceil((error.rateLimitResetAt - now()) / 1000))
              : 60;
          throw new OAuthError("temporarily_unavailable", {
            description: "GitHub API rate limit reached; retry later.",
            statusCode: 429,
            headers: { "Retry-After": String(retryAfterSeconds) },
          });
        }
        throw new OAuthError("temporarily_unavailable", {
          description: "GitHub is temporarily unavailable; retry later.",
          statusCode: 503,
          headers: { "Retry-After": "30" },
        });
      }
      throw error;
    }

    return undefined;
  };
}
