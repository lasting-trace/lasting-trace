import { describe, expect, it } from "bun:test";
import {
  base64ToBytes,
  base64ToUtf8,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  decryptSecret,
  encryptSecret,
  parseEncryptionKeyRing,
  randomBase64Url,
  resolveOrigin,
  sha256Base64Url,
  timingSafeEqual,
  utf8ToBase64,
  WorkerCryptoError,
} from "./index.ts";

function makeKeyBase64(fillByte: number): string {
  const bytes = new Uint8Array(32).fill(fillByte);
  return bytesToBase64(bytes);
}

function makeKeyBase64Url(fillByte: number): string {
  const bytes = new Uint8Array(32).fill(fillByte);
  return bytesToBase64Url(bytes);
}

describe("strict base64 / base64url codecs", () => {
  it("round-trips empty, short, Unicode, and large (>100 KB) UTF-8 payloads without stack overflow", () => {
    for (const sample of [
      "",
      "a",
      "ab",
      "abc",
      "OAuth 2.1 + PKCE S256",
      "Français: été, naïve, cœur — 日本語 — 😀🚀",
      "x".repeat(120_000),
    ]) {
      const b64 = utf8ToBase64(sample);
      expect(base64ToUtf8(b64)).toBe(sample);

      const raw = new TextEncoder().encode(sample);
      const b64url = bytesToBase64Url(raw);
      expect(b64url).not.toContain("+");
      expect(b64url).not.toContain("/");
      expect(b64url).not.toContain("=");
      expect(base64UrlToBytes(b64url)).toEqual(raw);
    }
  });

  it("rejects malformed padding, invalid characters, and non-canonical trailing bits", () => {
    for (const badB64 of [
      "a",
      "AA",
      "====",
      "A===",
      "AA=",
      "A=AA",
      "AB==", // non-zero trailing bits for 1-byte output
      "AAB=", // non-zero trailing bits for 2-byte output
      "AAAA!",
    ]) {
      expect(() => base64ToBytes(badB64)).toThrow(WorkerCryptoError);
    }

    for (const badUrl of ["a", "AA==", "ab+c", "ab/c", "AB", "AAB"]) {
      expect(() => base64UrlToBytes(badUrl)).toThrow(WorkerCryptoError);
    }
  });
});

describe("AES-256-GCM encryption key ring and AAD envelopes", () => {
  it("encrypts with fresh IVs per call, authenticates AAD, and supports zero-downtime key rotation", async () => {
    const key1 = makeKeyBase64(0x11);
    const key2 = makeKeyBase64Url(0x22);

    const ringV1 = await parseEncryptionKeyRing(key1);
    expect(ringV1.activeKeyId).toBe("k1");

    const aad = "lasting-trace:github-token:v1:rec_123:42:kaaloo/agent-memory";
    const secret = JSON.stringify({ accessToken: "ghu_secret_token_123" });

    const env1 = await encryptSecret(ringV1, secret, aad);
    const env2 = await encryptSecret(ringV1, secret, aad);

    // Distinct CSPRNG IVs ensure semantic security and zero plaintext leakage
    expect(env1).not.toBe(env2);
    expect(env1.startsWith("v1.k1.")).toBe(true);
    expect(env1).not.toContain("ghu_secret_token_123");

    expect(await decryptSecret(ringV1, env1, aad)).toBe(secret);
    expect(await decryptSecret(ringV1, env2, aad)).toBe(secret);

    // Rotate to k2 while keeping k1 for decryption
    const ringV2 = await parseEncryptionKeyRing(`k2:${key2},k1:${key1}`);
    expect(ringV2.activeKeyId).toBe("k2");

    // Old k1 ciphertext decrypts under rotated ring
    expect(await decryptSecret(ringV2, env1, aad)).toBe(secret);

    // New encryptions use k2 and fail under k1-only ring with UNKNOWN_KEY_ID
    const envK2 = await encryptSecret(ringV2, secret, aad);
    expect(envK2.startsWith("v1.k2.")).toBe(true);
    expect(await decryptSecret(ringV2, envK2, aad)).toBe(secret);

    try {
      await decryptSecret(ringV1, envK2, aad);
      expect.unreachable("Expected UNKNOWN_KEY_ID");
    } catch (err) {
      expect(err).toBeInstanceOf(WorkerCryptoError);
      expect((err as WorkerCryptoError).code).toBe("UNKNOWN_KEY_ID");
    }
  });

  it("rejects wrong AAD, tampered ciphertext/IV, and malformed envelopes", async () => {
    const ring = await parseEncryptionKeyRing(makeKeyBase64(0x5a));
    const aad = "lasting-trace:github-token:v1:rec_a:1:alice/mem";
    const env = await encryptSecret(ring, "ghu_super_secret", aad);

    // Wrong AAD must fail authentication
    await expect(
      decryptSecret(ring, env, "lasting-trace:github-token:v1:rec_a:2:bob/mem"),
    ).rejects.toMatchObject({ code: "DECRYPTION_FAILED" });

    // Flip 1 bit in ciphertext
    const parts = env.split(".");
    const ctBytes = base64UrlToBytes(parts[3] ?? "");
    ctBytes[0] = (ctBytes[0] ?? 0) ^ 0x01;
    const tamperedCt = `${parts[0]}.${parts[1]}.${parts[2]}.${bytesToBase64Url(ctBytes)}`;
    await expect(decryptSecret(ring, tamperedCt, aad)).rejects.toMatchObject({
      code: "DECRYPTION_FAILED",
    });

    // Flip 1 bit in IV
    const ivBytes = base64UrlToBytes(parts[2] ?? "");
    ivBytes[0] = (ivBytes[0] ?? 0) ^ 0x80;
    const tamperedIv = `${parts[0]}.${parts[1]}.${bytesToBase64Url(ivBytes)}.${parts[3]}`;
    await expect(decryptSecret(ring, tamperedIv, aad)).rejects.toMatchObject({
      code: "DECRYPTION_FAILED",
    });

    // Malformed envelopes
    for (const bad of [
      "v2.k1.abc.def",
      "v1.k1.onlythree",
      `v1.k1.${bytesToBase64Url(new Uint8Array(8))}.${parts[3]}`,
      `v1.k1.${parts[2]}.${bytesToBase64Url(new Uint8Array(8))}`,
    ]) {
      await expect(decryptSecret(ring, bad, aad)).rejects.toMatchObject({
        code: "INVALID_ENVELOPE",
      });
    }
  });

  it("rejects invalid key ring configurations", async () => {
    for (const badCfg of [
      "",
      "   ",
      bytesToBase64(new Uint8Array(16)), // 128-bit instead of 256-bit
      "not-valid-base64!!!",
      `${makeKeyBase64(1)},${makeKeyBase64(2)}`, // missing labels
      `bad.id:${makeKeyBase64(1)}`,
      `k1:${makeKeyBase64(1)},k1:${makeKeyBase64(2)}`, // duplicate ID
    ]) {
      await expect(parseEncryptionKeyRing(badCfg)).rejects.toMatchObject({
        code: "INVALID_CONFIG",
      });
    }
  });
});

describe("PKCE SHA-256, randomBase64Url, timingSafeEqual, and resolveOrigin", () => {
  it("matches RFC 7636 PKCE S256 test vector and constant-time equality", async () => {
    // RFC 7636 Appendix B test vector
    const challenge = await sha256Base64Url(
      "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    );
    expect(challenge).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");

    const tok = randomBase64Url(24);
    expect(base64UrlToBytes(tok).byteLength).toBe(24);
    expect(() => randomBase64Url(0)).toThrow(RangeError);
    expect(() => randomBase64Url(2048)).toThrow(RangeError);

    expect(await timingSafeEqual("abc123", "abc123")).toBe(true);
    expect(await timingSafeEqual("abc123", "abc124")).toBe(false);
    expect(await timingSafeEqual("abc123", "abc1234")).toBe(false);
  });

  it("validates and normalizes HTTP(S) origins strictly", () => {
    expect(resolveOrigin(undefined, "https://mcp.lastingtrace.dev")).toBe(
      "https://mcp.lastingtrace.dev",
    );
    expect(
      resolveOrigin("https://lastingtrace.dev/", "https://fallback.test"),
    ).toBe("https://lastingtrace.dev");
    expect(resolveOrigin("http://localhost:8787/", "https://x.test")).toBe(
      "http://localhost:8787",
    );

    for (const bad of [
      "ftp://lastingtrace.dev",
      "https://user:pass@lastingtrace.dev",
      "https://lastingtrace.dev/path",
      "https://lastingtrace.dev?q=1",
      "not a url",
    ]) {
      expect(() => resolveOrigin(bad, "https://lastingtrace.dev")).toThrow();
    }
  });
});
