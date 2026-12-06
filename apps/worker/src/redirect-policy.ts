import type { ClientRegistrationCallbackResult } from "@cloudflare/workers-oauth-provider";

export const ANTIGRAVITY_CIMD_CLIENT_ID =
  "https://antigravity.google/oauth/client-metadata.json" as const;

export const ANTIGRAVITY_CLOUD_CALLBACK =
  "https://antigravity.google.com/oauth/callback" as const;

export const ANTIGRAVITY_DESKTOP_CALLBACK =
  "https://antigravity.google/oauth-callback" as const;

export const ALLOWED_HTTPS_REDIRECT_URIS: ReadonlySet<string> = new Set([
  ANTIGRAVITY_CLOUD_CALLBACK,
  ANTIGRAVITY_DESKTOP_CALLBACK,
]);

const MAX_DCR_REDIRECT_URIS = 20;

const LOOPBACK_IPV4_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

function hasUnsafeUriCharacters(value: string): boolean {
  if (value.length === 0 || value !== value.trim()) {
    return true;
  }
  if (value.includes("\\") || value.includes("#")) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function hasRawDotPathSegments(rawUri: string): boolean {
  const schemeEnd = rawUri.indexOf("://");
  if (schemeEnd === -1) {
    return true;
  }
  const authorityStart = schemeEnd + 3;
  const pathStartRel = rawUri.slice(authorityStart).search(/[/?#]/);
  if (pathStartRel === -1) {
    return false;
  }
  const pathStart = authorityStart + pathStartRel;
  if (rawUri[pathStart] !== "/") {
    return false;
  }
  const pathEndRel = rawUri.slice(pathStart).search(/[?#]/);
  const rawPath =
    pathEndRel === -1
      ? rawUri.slice(pathStart)
      : rawUri.slice(pathStart, pathStart + pathEndRel);
  const segments = rawPath.split("/");
  return segments.some((seg) => seg === "." || seg === "..");
}

/**
 * Check whether a hostname is a strict RFC 8252 loopback address
 * (`localhost`, `127.0.0.0/8`, or `[::1]`).
 */
export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "[::1]" ||
    lower === "::1" ||
    LOOPBACK_IPV4_RE.test(lower)
  );
}

/**
 * Validate a strict RFC 8252 loopback redirect URI (`http:` on `localhost`,
 * `127.0.0.0/8`, or `[::1]`, with no embedded credentials or fragment).
 */
export function isLoopbackRedirectUri(rawUri: string): boolean {
  if (hasUnsafeUriCharacters(rawUri) || hasRawDotPathSegments(rawUri)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }
  if (parsed.hash !== "") {
    return false;
  }
  return isLoopbackHostname(parsed.hostname);
}

/**
 * Check whether a client ID is a Client ID Metadata Document (CIMD) HTTPS URL
 * per draft-ietf-oauth-client-id-metadata-document-00.
 */
export function isCimdClientId(clientId: string): boolean {
  if (hasUnsafeUriCharacters(clientId) || hasRawDotPathSegments(clientId)) {
    return false;
  }
  if (!/^https:\/\//i.test(clientId)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(clientId);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }
  if (parsed.hash !== "") {
    return false;
  }
  return parsed.pathname !== "/" && parsed.pathname !== "";
}

/**
 * Check whether a redirect URI is permitted for Dynamic Client Registration (DCR):
 * either one of the explicit Antigravity HTTPS callbacks or an RFC 8252 loopback URI.
 */
export function isAllowedDcrRedirectUri(rawUri: string): boolean {
  if (hasUnsafeUriCharacters(rawUri) || hasRawDotPathSegments(rawUri)) {
    return false;
  }
  if (ALLOWED_HTTPS_REDIRECT_URIS.has(rawUri)) {
    let parsed: URL;
    try {
      parsed = new URL(rawUri);
    } catch {
      return false;
    }
    return (
      parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.hash === "" &&
      parsed.href === rawUri
    );
  }
  return isLoopbackRedirectUri(rawUri);
}

/**
 * Policy callback for RFC 7591 Dynamic Client Registration (`clientRegistrationCallback`).
 * Rejects any registration whose `redirect_uris` contains an unapproved remote domain.
 */
export function validateDcrRegistration(
  clientMetadata: Record<string, unknown>,
): ClientRegistrationCallbackResult | undefined {
  const redirectUris = clientMetadata.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
    return {
      code: "invalid_redirect_uri",
      description:
        "redirect_uris must be a non-empty array of allowed redirect URIs.",
      status: 400,
    };
  }
  if (redirectUris.length > MAX_DCR_REDIRECT_URIS) {
    return {
      code: "invalid_redirect_uri",
      description: `At most ${MAX_DCR_REDIRECT_URIS} redirect_uris may be registered.`,
      status: 400,
    };
  }
  for (const uri of redirectUris) {
    if (typeof uri !== "string" || !isAllowedDcrRedirectUri(uri)) {
      return {
        code: "invalid_redirect_uri",
        description:
          "Dynamic client registration only permits Antigravity callbacks or RFC 8252 loopback redirect URIs.",
        status: 400,
      };
    }
  }
  return undefined;
}

/**
 * Defense-in-depth redirect URI validation during `GET /authorize`.
 * - CIMD clients have their `redirect_uris` verified from their HTTPS metadata document;
 *   confirm the URI is a safe `https:` or loopback `http:` callback.
 * - Dynamically registered / pre-registered clients must match the DCR allowlist.
 */
export function isAllowedAuthRedirectUri(
  clientId: string,
  redirectUri: string,
): boolean {
  if (
    hasUnsafeUriCharacters(redirectUri) ||
    hasRawDotPathSegments(redirectUri)
  ) {
    return false;
  }
  if (!isCimdClientId(clientId)) {
    return isAllowedDcrRedirectUri(redirectUri);
  }
  if (isLoopbackRedirectUri(redirectUri)) {
    return true;
  }
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.hash === ""
  );
}
