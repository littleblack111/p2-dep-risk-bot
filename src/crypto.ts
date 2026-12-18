const textEncoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64Decode(base64: string): Uint8Array {
  const cleaned = base64.replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function encodeDerLength(len: number): Uint8Array {
  if (len < 0x80) {
    return new Uint8Array([len]);
  }
  if (len <= 0xff) {
    return new Uint8Array([0x81, len]);
  }
  if (len <= 0xffff) {
    return new Uint8Array([0x82, (len >> 8) & 0xff, len & 0xff]);
  }
  return new Uint8Array([0x83, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]);
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const arr of arrays) {
    total += arr.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

/**
 * Wraps a PKCS#1 RSAPrivateKey DER payload in a PKCS#8 PrivateKeyInfo ASN.1 envelope
 * so Web Crypto `importKey("pkcs8", ...)` works with both PKCS#8 and PKCS#1 GitHub App keys.
 */
function wrapPkcs1InPkcs8(pkcs1Der: Uint8Array): Uint8Array {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  // AlgorithmIdentifier: SEQUENCE { OID 1.2.840.113549.1.1.1 (rsaEncryption), NULL }
  const rsaAlgId = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00
  ]);
  const octetLen = encodeDerLength(pkcs1Der.length);
  const privateKeyOctet = concatBytes(new Uint8Array([0x04]), octetLen, pkcs1Der);
  const body = concatBytes(version, rsaAlgId, privateKeyOctet);
  return concatBytes(new Uint8Array([0x30]), encodeDerLength(body.length), body);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

function extractPkcs8Der(pemInput: string): Uint8Array {
  const normalized = pemInput.replace(/\\n/g, "\n").trim();
  const pkcs8Match = normalized.match(
    /-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/
  );
  if (pkcs8Match?.[1]) {
    return base64Decode(pkcs8Match[1]);
  }
  const pkcs1Match = normalized.match(
    /-----BEGIN RSA PRIVATE KEY-----([\s\S]+?)-----END RSA PRIVATE KEY-----/
  );
  if (pkcs1Match?.[1]) {
    return wrapPkcs1InPkcs8(base64Decode(pkcs1Match[1]));
  }
  throw new Error("Unsupported GitHub App private key PEM format (expected PKCS#8 or PKCS#1)");
}

/**
 * Computes the `sha256=<hex>` GitHub webhook signature for a raw request body string.
 */
export async function computeGitHubSignature(rawBody: string, secret: string): Promise<string> {
  if (!secret) {
    throw new Error("Missing webhook secret");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, textEncoder.encode(rawBody));
  return `sha256=${bytesToHex(new Uint8Array(signature))}`;
}

/**
 * Verifies GitHub `X-Hub-Signature-256` using Web Crypto in constant time over the exact raw body.
 */
export async function verifyGitHubSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  if (!secret || !signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const hexDigest = signatureHeader.slice("sha256=".length);
  if (hexDigest.length !== 64) {
    return false;
  }
  const providedBytes = hexToBytes(hexDigest);
  if (!providedBytes || providedBytes.length !== 32) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const expectedBuffer = await crypto.subtle.sign("HMAC", key, textEncoder.encode(rawBody));
  const expectedBytes = new Uint8Array(expectedBuffer);
  return constantTimeEqual(expectedBytes, providedBytes);
}

/**
 * Generates a short-lived RS256 JWT for GitHub App authentication using pure Web Crypto.
 */
export async function createGitHubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<string> {
  if (!appId || !privateKeyPem) {
    throw new Error("Missing GITHUB_APP_ID or GITHUB_PRIVATE_KEY");
  }
  const header = base64UrlEncode(textEncoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = base64UrlEncode(
    textEncoder.encode(
      JSON.stringify({
        iat: nowSeconds - 60,
        exp: nowSeconds + 480,
        iss: appId
      })
    )
  );
  const signingInput = `${header}.${payload}`;
  const pkcs8Der = extractPkcs8Der(privateKeyPem);

  const signingKey = await crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(pkcs8Der),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuffer = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signingKey,
    textEncoder.encode(signingInput)
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(sigBuffer))}`;
}
