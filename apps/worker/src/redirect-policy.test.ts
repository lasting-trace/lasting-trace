import { describe, expect, it } from "bun:test";
import {
  ANTIGRAVITY_CIMD_CLIENT_ID,
  ANTIGRAVITY_CLOUD_CALLBACK,
  ANTIGRAVITY_DESKTOP_CALLBACK,
  isAllowedAuthRedirectUri,
  isAllowedDcrRedirectUri,
  isCimdClientId,
  isLoopbackHostname,
  isLoopbackRedirectUri,
  validateDcrRegistration,
} from "./redirect-policy.ts";

describe("redirect-policy", () => {
  it("validates RFC 8252 loopback hostnames and redirect URIs strictly", () => {
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("LOCALHOST")).toBe(true);
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("127.255.0.42")).toBe(true);
    expect(isLoopbackHostname("[::1]")).toBe(true);
    expect(isLoopbackHostname("::1")).toBe(true);

    expect(isLoopbackHostname("localhost.evil.example")).toBe(false);
    expect(isLoopbackHostname("127.0.0.256")).toBe(false);
    expect(isLoopbackHostname("128.0.0.1")).toBe(false);
    expect(isLoopbackHostname("0.0.0.0")).toBe(false);

    expect(isLoopbackRedirectUri("http://localhost:8787/oauth/callback")).toBe(
      true,
    );
    expect(isLoopbackRedirectUri("http://127.0.0.1:43123/cb?mode=cli")).toBe(
      true,
    );
    expect(isLoopbackRedirectUri("http://[::1]:9000/callback")).toBe(true);
    expect(isLoopbackRedirectUri("http://127.0.0.1/callback")).toBe(true);

    // Reject non-http, credentials, fragments, backslashes, dot segments, remote hosts
    expect(isLoopbackRedirectUri("https://localhost:8787/callback")).toBe(
      false,
    );
    expect(isLoopbackRedirectUri("http://example.com/callback")).toBe(false);
    expect(isLoopbackRedirectUri("http://user:pass@127.0.0.1:8080/cb")).toBe(
      false,
    );
    expect(isLoopbackRedirectUri("http://127.0.0.1:8080/cb#frag")).toBe(false);
    expect(isLoopbackRedirectUri("http://127.0.0.1:8080/a/../cb")).toBe(false);
    expect(isLoopbackRedirectUri("http://127.0.0.1:8080\\cb")).toBe(false);
    expect(isLoopbackRedirectUri("javascript:alert(1)")).toBe(false);
  });

  it("identifies valid CIMD client IDs and rejects malformed URLs", () => {
    expect(isCimdClientId(ANTIGRAVITY_CIMD_CLIENT_ID)).toBe(true);
    expect(isCimdClientId("https://client.example/oauth/metadata.json")).toBe(
      true,
    );

    expect(isCimdClientId("https://antigravity.google/")).toBe(false);
    expect(isCimdClientId("https://antigravity.google")).toBe(false);
    expect(isCimdClientId("http://antigravity.google/client.json")).toBe(false);
    expect(
      isCimdClientId("https://user@antigravity.google/oauth/client.json"),
    ).toBe(false);
    expect(
      isCimdClientId("https://antigravity.google/oauth/../client.json"),
    ).toBe(false);
    expect(
      isCimdClientId("https://antigravity.google/oauth/client.json#x"),
    ).toBe(false);
    expect(isCimdClientId("dcr-client-123")).toBe(false);
  });

  it("enforces the DCR redirect URI allowlist for Antigravity callbacks and loopback only", () => {
    expect(isAllowedDcrRedirectUri(ANTIGRAVITY_CLOUD_CALLBACK)).toBe(true);
    expect(isAllowedDcrRedirectUri(ANTIGRAVITY_DESKTOP_CALLBACK)).toBe(true);
    expect(isAllowedDcrRedirectUri("http://127.0.0.1:51234/callback")).toBe(
      true,
    );

    // Reject spoofed hosts, extra paths, explicit default port, arbitrary remote domains
    expect(
      isAllowedDcrRedirectUri(
        "https://antigravity.google.com:443/oauth/callback",
      ),
    ).toBe(false);
    expect(
      isAllowedDcrRedirectUri("https://antigravity.google.com/oauth/callback2"),
    ).toBe(false);
    expect(
      isAllowedDcrRedirectUri("https://antigravity.google.com.evil.com/cb"),
    ).toBe(false);
    expect(isAllowedDcrRedirectUri("https://attacker.example/callback")).toBe(
      false,
    );

    expect(
      validateDcrRegistration({
        redirect_uris: [
          ANTIGRAVITY_CLOUD_CALLBACK,
          ANTIGRAVITY_DESKTOP_CALLBACK,
          "http://localhost:4321/callback",
        ],
      }),
    ).toBeUndefined();

    const rejected = validateDcrRegistration({
      redirect_uris: [
        ANTIGRAVITY_CLOUD_CALLBACK,
        "https://evil.example/steal-code",
      ],
    });
    expect(rejected?.code).toBe("invalid_redirect_uri");
    expect(rejected?.status).toBe(400);

    expect(validateDcrRegistration({ redirect_uris: [] })?.code).toBe(
      "invalid_redirect_uri",
    );
    expect(
      validateDcrRegistration({
        redirect_uris: Array.from(
          { length: 21 },
          (_, i) => `http://127.0.0.1:${40000 + i}/cb`,
        ),
      })?.code,
    ).toBe("invalid_redirect_uri");
  });

  it("applies CIMD vs DCR rules in isAllowedAuthRedirectUri", () => {
    // CIMD clients can use their verified HTTPS or loopback redirect URIs
    expect(
      isAllowedAuthRedirectUri(
        ANTIGRAVITY_CIMD_CLIENT_ID,
        ANTIGRAVITY_CLOUD_CALLBACK,
      ),
    ).toBe(true);
    expect(
      isAllowedAuthRedirectUri(
        "https://mcp-client.example/oauth/metadata.json",
        "https://mcp-client.example/callback",
      ),
    ).toBe(true);
    expect(
      isAllowedAuthRedirectUri(
        "https://mcp-client.example/oauth/metadata.json",
        "http://127.0.0.1:9999/cb",
      ),
    ).toBe(true);
    expect(
      isAllowedAuthRedirectUri(
        "https://mcp-client.example/oauth/metadata.json",
        "http://remote-insecure.example/cb",
      ),
    ).toBe(false);

    // Non-CIMD (DCR) clients are restricted to the DCR allowlist
    expect(
      isAllowedAuthRedirectUri("dcr_client_1", ANTIGRAVITY_DESKTOP_CALLBACK),
    ).toBe(true);
    expect(
      isAllowedAuthRedirectUri("dcr_client_1", "https://evil.example/callback"),
    ).toBe(false);
  });
});
