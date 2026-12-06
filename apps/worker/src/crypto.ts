const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const ENVELOPE_VERSION = "v1" as const;
const AES_GCM_KEY_BYTES = 32;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const KEY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function buildDecodeTable(alphabet: string): Int16Array {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < alphabet.length; i += 1) {
    table[alphabet.charCodeAt(i)] = i;
  }
  return table;
}

const BASE64_DECODE = buildDecodeTable(BASE64_ALPHABET);
const BASE64URL_DECODE = buildDecodeTable(BASE64URL_ALPHABET);

export type CryptoErrorCode =
  | "INVALID_CONFIG"
  | "INVALID_ENCODING"
  | "INVALID_ENVELOPE"
  | "UNKNOWN_KEY_ID"
  | "DECRYPTION_FAILED";

export class WorkerCryptoError extends Error {
  readonly code: CryptoErrorCode;

  constructor(code: CryptoErrorCode, message: string) {
    super(message);
    this.name = "WorkerCryptoError";
    this.code = code;
  }
}

function encodeBase64Alphabet(
  bytes: Uint8Array,
  alphabet: string,
  pad: boolean,
): string {
  const chunks: string[] = [];
  const len = bytes.length;
  let i = 0;

  while (i + 2 < len) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    chunks.push(
      `${alphabet[(triple >> 18) & 0x3f] ?? ""}${alphabet[(triple >> 12) & 0x3f] ?? ""}${alphabet[(triple >> 6) & 0x3f] ?? ""}${alphabet[triple & 0x3f] ?? ""}`,
    );
    i += 3;
  }

  const remaining = len - i;
  if (remaining === 1) {
    const b0 = bytes[i] ?? 0;
    const tail = `${alphabet[(b0 >> 2) & 0x3f] ?? ""}${alphabet[(b0 << 4) & 0x3f] ?? ""}`;
    chunks.push(pad ? `${tail}==` : tail);
  } else if (remaining === 2) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const tail = `${alphabet[(b0 >> 2) & 0x3f] ?? ""}${alphabet[((b0 << 4) | (b1 >> 4)) & 0x3f] ?? ""}${alphabet[(b1 << 2) & 0x3f] ?? ""}`;
    chunks.push(pad ? `${tail}=` : tail);
  }

  return chunks.join("");
}

function decodeBase64Alphabet(
  encoded: string,
  table: Int16Array,
  allowPadding: boolean,
): Uint8Array {
  let clean = encoded;
  if (allowPadding) {
    if (clean.length % 4 !== 0) {
      throw new WorkerCryptoError(
        "INVALID_ENCODING",
        "Invalid padded base64 length.",
      );
    }
    if (clean.endsWith("==")) {
      clean = clean.slice(0, -2);
    } else if (clean.endsWith("=")) {
      clean = clean.slice(0, -1);
    }
    if (clean.includes("=")) {
      throw new WorkerCryptoError(
        "INVALID_ENCODING",
        "Unexpected '=' padding character in base64 payload.",
      );
    }
  } else if (clean.includes("=")) {
    throw new WorkerCryptoError(
      "INVALID_ENCODING",
      "Base64url payload must not contain '=' padding.",
    );
  }

  const rem = clean.length % 4;
  if (rem === 1) {
    throw new WorkerCryptoError(
      "INVALID_ENCODING",
      "Invalid base64 payload length.",
    );
  }

  const fullGroups = Math.floor(clean.length / 4);
  const outLen = fullGroups * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  const out = new Uint8Array(outLen);

  const readSextet = (index: number): number => {
    const code = clean.charCodeAt(index);
    if (code >= 128) {
      throw new WorkerCryptoError(
        "INVALID_ENCODING",
        "Invalid non-ASCII character in base64 payload.",
      );
    }
    const val = table[code] ?? -1;
    if (val < 0) {
      throw new WorkerCryptoError(
        "INVALID_ENCODING",
        "Invalid character in base64 payload.",
      );
    }
    return val;
  };

  let inIdx = 0;
  let outIdx = 0;

  for (let g = 0; g < fullGroups; g += 1) {
    const s0 = readSextet(inIdx);
    const s1 = readSextet(inIdx + 1);
    const s2 = readSextet(inIdx + 2);
    const s3 = readSextet(inIdx + 3);
    inIdx += 4;
    const triple = (s0 << 18) | (s1 << 12) | (s2 << 6) | s3;
    out[outIdx] = (triple >> 16) & 0xff;
    out[outIdx + 1] = (triple >> 8) & 0xff;
    out[outIdx + 2] = triple & 0xff;
    outIdx += 3;
  }

  if (rem === 2) {
    const s0 = readSextet(inIdx);
    const s1 = readSextet(inIdx + 1);
    // Reject non-canonical trailing padding bits
    if ((s1 & 0x0f) !== 0) {
      throw new WorkerCryptoError(
        "INVALID_ENCODING",
        "Non-canonical trailing bits in base64 payload.",
      );
    }
    out[outIdx] = ((s0 << 2) | (s1 >> 4)) & 0xff;
  } else if (rem === 3) {
    const s0 = readSextet(inIdx);
    const s1 = readSextet(inIdx + 1);
    const s2 = readSextet(inIdx + 2);
    if ((s2 & 0x03) !== 0) {
      throw new WorkerCryptoError(
        "INVALID_ENCODING",
        "Non-canonical trailing bits in base64 payload.",
      );
    }
    out[outIdx] = ((s0 << 2) | (s1 >> 4)) & 0xff;
    out[outIdx + 1] = (((s1 & 0x0f) << 4) | (s2 >> 2)) & 0xff;
  }

  return out;
}

/**
 * Stack-safe RFC 4648 base64 encoding suitable for arbitrarily large UTF-8 blobs.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  return encodeBase64Alphabet(bytes, BASE64_ALPHABET, true);
}

/**
 * Strict RFC 4648 padded base64 decoding.
 */
export function base64ToBytes(encoded: string): Uint8Array {
  return decodeBase64Alphabet(encoded, BASE64_DECODE, true);
}

/**
 * Stack-safe RFC 4648 unpadded base64url encoding.
 */
export function bytesToBase64Url(bytes: Uint8Array): string {
  return encodeBase64Alphabet(bytes, BASE64URL_ALPHABET, false);
}

/**
 * Strict RFC 4648 unpadded base64url decoding.
 */
export function base64UrlToBytes(encoded: string): Uint8Array {
  return decodeBase64Alphabet(encoded, BASE64URL_DECODE, false);
}

export function utf8ToBase64(text: string): string {
  return bytesToBase64(textEncoder.encode(text));
}

export function base64ToUtf8(encoded: string): string {
  try {
    return textDecoder.decode(base64ToBytes(encoded));
  } catch (err) {
    if (err instanceof WorkerCryptoError) {
      throw err;
    }
    throw new WorkerCryptoError(
      "INVALID_ENCODING",
      "Base64 payload did not decode to valid UTF-8.",
    );
  }
}

function decodeKeyMaterial(rawMaterial: string): Uint8Array {
  const trimmed = rawMaterial.trim();
  if (trimmed.length === 0) {
    throw new WorkerCryptoError(
      "INVALID_CONFIG",
      "Encryption key material must be non-empty.",
    );
  }

  let bytes: Uint8Array;
  try {
    if (
      trimmed.includes("-") ||
      trimmed.includes("_") ||
      (!trimmed.includes("+") &&
        !trimmed.includes("/") &&
        !trimmed.includes("="))
    ) {
      try {
        bytes = base64UrlToBytes(trimmed);
      } catch {
        bytes = base64ToBytes(trimmed);
      }
    } else {
      bytes = base64ToBytes(trimmed);
    }
  } catch {
    throw new WorkerCryptoError(
      "INVALID_CONFIG",
      "Encryption key material is not valid base64 or base64url.",
    );
  }

  if (bytes.byteLength !== AES_GCM_KEY_BYTES) {
    throw new WorkerCryptoError(
      "INVALID_CONFIG",
      `AES-256-GCM key must decode to exactly ${AES_GCM_KEY_BYTES} bytes.`,
    );
  }
  return bytes;
}

export interface EncryptionKeyRing {
  readonly activeKeyId: string;
  readonly keys: ReadonlyMap<string, CryptoKey>;
}

/**
 * Parse a 256-bit AES-GCM master key or comma-separated rotation key ring.
 *
 * Supported formats:
 * - Single key: `<base64-or-base64url-32-bytes>` (assigned keyId `"k1"`)
 * - Rotation ring: `k2:<32-bytes>,k1:<32-bytes>` (first key encrypts; all keys decrypt)
 */
export async function parseEncryptionKeyRing(
  rawConfig: string,
): Promise<EncryptionKeyRing> {
  const entries = rawConfig
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (entries.length === 0) {
    throw new WorkerCryptoError(
      "INVALID_CONFIG",
      "TOKEN_ENCRYPTION_KEY is missing or empty.",
    );
  }

  const keys = new Map<string, CryptoKey>();
  let activeKeyId: string | null = null;

  for (const entry of entries) {
    const colonIdx = entry.indexOf(":");
    let keyId: string;
    let rawMaterial: string;

    if (colonIdx !== -1) {
      keyId = entry.slice(0, colonIdx).trim();
      rawMaterial = entry.slice(colonIdx + 1).trim();
    } else if (entries.length === 1) {
      keyId = "k1";
      rawMaterial = entry;
    } else {
      throw new WorkerCryptoError(
        "INVALID_CONFIG",
        "Multi-key TOKEN_ENCRYPTION_KEY entries must specify '<keyId>:<material>'.",
      );
    }

    if (!KEY_ID_RE.test(keyId)) {
      throw new WorkerCryptoError(
        "INVALID_CONFIG",
        "Encryption key ID must match /^[A-Za-z0-9_-]{1,32}$/.",
      );
    }
    if (keys.has(keyId)) {
      throw new WorkerCryptoError(
        "INVALID_CONFIG",
        `Duplicate encryption key ID '${keyId}'.`,
      );
    }

    const keyBytes = decodeKeyMaterial(rawMaterial);
    const keyBuf = new ArrayBuffer(keyBytes.byteLength);
    new Uint8Array(keyBuf).set(keyBytes);
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      keyBuf,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );

    if (activeKeyId === null) {
      activeKeyId = keyId;
    }
    keys.set(keyId, cryptoKey);
  }

  if (activeKeyId === null) {
    throw new WorkerCryptoError(
      "INVALID_CONFIG",
      "No valid encryption keys configured.",
    );
  }

  return { activeKeyId, keys };
}

/**
 * Encrypt UTF-8 `plaintext` with AES-256-GCM using a fresh 96-bit CSPRNG IV and
 * contextual Additional Authenticated Data (`aad`).
 * Output format: `v1.<keyId>.<base64url(iv)>.<base64url(ciphertext+tag)>`.
 */
export async function encryptSecret(
  ring: EncryptionKeyRing,
  plaintext: string,
  aad: string,
): Promise<string> {
  const key = ring.keys.get(ring.activeKeyId);
  if (key === undefined) {
    throw new WorkerCryptoError(
      "UNKNOWN_KEY_ID",
      `Active key '${ring.activeKeyId}' not present in key ring.`,
    );
  }

  const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
  const plainBytes = textEncoder.encode(plaintext);
  const aadBytes = textEncoder.encode(aad);

  const cipherBuffer = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: aadBytes,
      tagLength: AES_GCM_TAG_BYTES * 8,
    },
    key,
    plainBytes,
  );

  return `${ENVELOPE_VERSION}.${ring.activeKeyId}.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(cipherBuffer))}`;
}

/**
 * Authenticate and decrypt a versioned AES-256-GCM envelope against `expectedAad`.
 */
export async function decryptSecret(
  ring: EncryptionKeyRing,
  envelope: string,
  expectedAad: string,
): Promise<string> {
  const parts = envelope.split(".");
  if (parts.length !== 4) {
    throw new WorkerCryptoError(
      "INVALID_ENVELOPE",
      "Encrypted secret envelope has invalid segment count.",
    );
  }

  const [version, keyId, ivB64, cipherB64] = parts;
  if (
    version !== ENVELOPE_VERSION ||
    keyId === undefined ||
    ivB64 === undefined ||
    cipherB64 === undefined
  ) {
    throw new WorkerCryptoError(
      "INVALID_ENVELOPE",
      "Unsupported encrypted secret envelope version.",
    );
  }

  if (!KEY_ID_RE.test(keyId)) {
    throw new WorkerCryptoError(
      "INVALID_ENVELOPE",
      "Invalid key ID in encrypted secret envelope.",
    );
  }

  const key = ring.keys.get(keyId);
  if (key === undefined) {
    throw new WorkerCryptoError(
      "UNKNOWN_KEY_ID",
      `Unknown decryption key ID '${keyId}'.`,
    );
  }

  let iv: Uint8Array;
  let ciphertext: Uint8Array;
  try {
    iv = base64UrlToBytes(ivB64);
    ciphertext = base64UrlToBytes(cipherB64);
  } catch {
    throw new WorkerCryptoError(
      "INVALID_ENVELOPE",
      "Malformed base64url payload in encrypted secret envelope.",
    );
  }

  if (iv.byteLength !== AES_GCM_IV_BYTES) {
    throw new WorkerCryptoError(
      "INVALID_ENVELOPE",
      "Encrypted secret envelope has invalid IV length.",
    );
  }
  if (ciphertext.byteLength < AES_GCM_TAG_BYTES) {
    throw new WorkerCryptoError(
      "INVALID_ENVELOPE",
      "Encrypted secret envelope ciphertext is truncated.",
    );
  }

  const ivBuf = new ArrayBuffer(iv.byteLength);
  new Uint8Array(ivBuf).set(iv);
  const cipherBuf = new ArrayBuffer(ciphertext.byteLength);
  new Uint8Array(cipherBuf).set(ciphertext);
  const aadBytes = textEncoder.encode(expectedAad);

  let plainBuffer: ArrayBuffer;
  try {
    plainBuffer = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: ivBuf,
        additionalData: aadBytes,
        tagLength: AES_GCM_TAG_BYTES * 8,
      },
      key,
      cipherBuf,
    );
  } catch {
    throw new WorkerCryptoError(
      "DECRYPTION_FAILED",
      "Failed to authenticate or decrypt secret envelope.",
    );
  }

  try {
    return textDecoder.decode(plainBuffer);
  } catch {
    throw new WorkerCryptoError(
      "DECRYPTION_FAILED",
      "Decrypted secret payload is not valid UTF-8.",
    );
  }
}

export async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(input),
  );
  return bytesToBase64Url(new Uint8Array(digest));
}

export function randomBase64Url(byteLength: number): string {
  if (!Number.isInteger(byteLength) || byteLength < 1 || byteLength > 1024) {
    throw new RangeError("byteLength must be an integer between 1 and 1024.");
  }
  const buf = crypto.getRandomValues(new Uint8Array(byteLength));
  return bytesToBase64Url(buf);
}

/**
 * Constant-time, length-hiding string comparison using per-call ephemeral HMAC-SHA256.
 */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const [macA, macB] = await Promise.all([
    crypto.subtle.sign("HMAC", hmacKey, textEncoder.encode(a)),
    crypto.subtle.sign("HMAC", hmacKey, textEncoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(macA);
  const bytesB = new Uint8Array(macB);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}
