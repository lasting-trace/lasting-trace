import {
  OAuthProvider,
  type OAuthResourceContext,
} from "@cloudflare/workers-oauth-provider";
import {
  DEFAULT_MCP_ORIGIN,
  DEFAULT_SITE_ORIGIN,
  LASTING_TRACE_OAUTH_SCOPES,
  LASTING_TRACE_REQUIRED_SCOPES,
  type OAuthGrantProps,
  resolveOrigin,
  type WorkerEnv,
} from "./env.ts";
import { createMcpHandler } from "./mcp.ts";
import {
  createDefaultHandler,
  createTokenExchangeCallback,
  createTokenStoreResolver,
  type GitHubClientFactory,
  handleStaticOrHealthRequest,
  type TokenStoreResolver,
} from "./oauth-flow.ts";
import { applySecurityHtmlHeaders, renderErrorPage } from "./pages.ts";
import { validateDcrRegistration } from "./redirect-policy.ts";

const ACCESS_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const REFRESH_TOKEN_IDLE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days sliding while active
const CLIENT_REGISTRATION_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days

export const PURGE_CURSOR_KV_KEY = "lasting-trace:purge_cursor:v1" as const;
const PURGE_CURSOR_TTL_SECONDS = 7 * 24 * 60 * 60; // 7-day safety TTL
const MAX_PURGE_BATCHES_PER_RUN = 5;

/**
 * Authenticated `/mcp` resource handler contract mounted inside `OAuthProvider`.
 */
export interface McpApiHandler {
  fetch(
    request: Request,
    env: WorkerEnv,
    ctx: OAuthResourceContext<OAuthGrantProps>,
  ): Response | Promise<Response>;
}

export interface CreateWorkerAppOptions {
  readonly mcpHandler?: McpApiHandler;
  readonly createGitHubClient?: GitHubClientFactory;
  readonly getTokenStore?: TokenStoreResolver;
  readonly now?: () => number;
}

function buildOAuthProvider(
  mcpOrigin: string,
  options: CreateWorkerAppOptions,
): OAuthProvider<WorkerEnv> {
  const now = options.now ?? (() => Date.now());
  const getTokenStore = options.getTokenStore ?? createTokenStoreResolver(now);
  const flowDeps = {
    ...(options.createGitHubClient !== undefined
      ? { createGitHubClient: options.createGitHubClient }
      : {}),
    getTokenStore,
    now,
  };

  const apiHandler = options.mcpHandler ?? createMcpHandler(flowDeps);

  return new OAuthProvider<WorkerEnv>({
    apiRoute: `${mcpOrigin}/mcp`,
    apiHandler: {
      fetch(
        request: Request,
        env: WorkerEnv,
        ctx: ExecutionContext,
      ): Response | Promise<Response> {
        return apiHandler.fetch(
          request,
          env,
          ctx as OAuthResourceContext<OAuthGrantProps>,
        );
      },
    },
    defaultHandler: createDefaultHandler(flowDeps),
    authorizeEndpoint: `${mcpOrigin}/authorize`,
    tokenEndpoint: `${mcpOrigin}/oauth/token`,
    clientRegistrationEndpoint: `${mcpOrigin}/oauth/register`,
    scopesSupported: [...LASTING_TRACE_OAUTH_SCOPES],
    requiredScopes: [...LASTING_TRACE_REQUIRED_SCOPES],
    accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTTL: REFRESH_TOKEN_TTL_SECONDS,
    refreshTokenIdleTTL: REFRESH_TOKEN_IDLE_TTL_SECONDS,
    clientRegistrationTTL: CLIENT_REGISTRATION_TTL_SECONDS,
    clientIdMetadataDocumentEnabled: true,
    clientRegistrationCallback: ({ clientMetadata }) =>
      validateDcrRegistration(clientMetadata),
    tokenExchangeCallback: createTokenExchangeCallback(flowDeps),
    resourceMetadata: {
      resource: `${mcpOrigin}/mcp`,
      authorization_servers: [mcpOrigin],
      bearer_methods_supported: ["header"],
      resource_name: "Lasting Trace MCP",
    },
  });
}

export interface LastingTraceWorkerApp {
  fetch(
    request: Request,
    env: WorkerEnv,
    ctx: ExecutionContext,
  ): Promise<Response>;
  scheduled(
    controller: ScheduledController,
    env: WorkerEnv,
    ctx: ExecutionContext,
  ): Promise<void>;
}

/**
 * Create the Cloudflare Worker entrypoint routing `lastingtrace.dev` static pages
 * strictly separately from `mcp.lastingtrace.dev` OAuth 2.1 + MCP endpoints.
 */
export function createWorkerApp(
  options: CreateWorkerAppOptions = {},
): LastingTraceWorkerApp {
  const providerCache = new Map<string, OAuthProvider<WorkerEnv>>();

  function getProvider(mcpOrigin: string): OAuthProvider<WorkerEnv> {
    let provider = providerCache.get(mcpOrigin);
    if (provider === undefined) {
      provider = buildOAuthProvider(mcpOrigin, options);
      providerCache.set(mcpOrigin, provider);
    }
    return provider;
  }

  return {
    async fetch(
      request: Request,
      env: WorkerEnv,
      ctx: ExecutionContext,
    ): Promise<Response> {
      const url = new URL(request.url);
      const mcpOrigin = resolveOrigin(env.MCP_ORIGIN, DEFAULT_MCP_ORIGIN);
      const siteOrigin = resolveOrigin(env.SITE_ORIGIN, DEFAULT_SITE_ORIGIN);

      // Strict host isolation: lastingtrace.dev serves only static pages and /healthz.
      if (url.origin === siteOrigin && siteOrigin !== mcpOrigin) {
        const staticResp = handleStaticOrHealthRequest(request, env);
        if (staticResp !== null) {
          return staticResp;
        }
        const headers = applySecurityHtmlHeaders(new Headers());
        return new Response(
          renderErrorPage({
            title: "Not Found",
            message: "The requested page does not exist on this host.",
            siteOrigin,
          }),
          { status: 404, headers },
        );
      }

      // Reject unknown Host origins rather than minting metadata for arbitrary hosts.
      if (url.origin !== mcpOrigin) {
        const headers = applySecurityHtmlHeaders(new Headers());
        return new Response(
          renderErrorPage({
            title: "Not Found",
            message: "Unknown service host.",
            siteOrigin,
          }),
          { status: 404, headers },
        );
      }

      const provider = getProvider(mcpOrigin);
      return await provider.fetch(request, env, ctx);
    },

    async scheduled(
      _controller: ScheduledController,
      env: WorkerEnv,
      _ctx: ExecutionContext,
    ): Promise<void> {
      const mcpOrigin = resolveOrigin(env.MCP_ORIGIN, DEFAULT_MCP_ORIGIN);
      const provider = getProvider(mcpOrigin);
      const savedCursor = await env.OAUTH_KV.get(PURGE_CURSOR_KV_KEY, "text");
      let cursor: string | undefined =
        savedCursor !== null && savedCursor.length > 0
          ? savedCursor
          : undefined;
      let completed = false;

      for (let batch = 0; batch < MAX_PURGE_BATCHES_PER_RUN; batch += 1) {
        const result = await provider.purgeExpiredData(
          env,
          cursor !== undefined ? { cursor } : undefined,
        );
        if (result.done || result.cursor === undefined) {
          completed = true;
          cursor = undefined;
          break;
        }
        cursor = result.cursor;
      }

      if (completed) {
        if (savedCursor !== null) {
          await env.OAUTH_KV.delete(PURGE_CURSOR_KV_KEY);
        }
      } else if (cursor !== undefined) {
        await env.OAUTH_KV.put(PURGE_CURSOR_KV_KEY, cursor, {
          expirationTtl: PURGE_CURSOR_TTL_SECONDS,
        });
      }
    },
  };
}

export default createWorkerApp();
