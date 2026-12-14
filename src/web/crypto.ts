const encoder = new TextEncoder();
export const utf8 = (text: string) => encoder.encode(text);

export function toHex(bytes: Uint8Array) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
export function fromHex(text: string) {
  if (text.length % 2 || !/^[0-9a-f]*$/i.test(text)) throw new Error("Invalid hex");
  return Uint8Array.from(text.match(/../g) ?? [], (h) => parseInt(h, 16));
}
export function toBase64(bytes: Uint8Array) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}
export function fromBase64(text: string) {
  const clean = text.replace(/\s+/g, "");
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4) throw new Error("Invalid base64");
  return Uint8Array.from(atob(clean), (c) => c.charCodeAt(0));
}
export function bigFromBytes(bytes: Uint8Array) {
  return bytes.length ? BigInt("0x" + toHex(bytes)) : 0n;
}
export function bigToBytes(value: bigint, length?: number) {
  let hex = value.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const bytes = fromHex(hex);
  if (length === undefined || bytes.length === length) return bytes;
  if (bytes.length > length) throw new Error("Integer too large");
  const padded = new Uint8Array(length);
  padded.set(bytes, length - bytes.length);
  return padded;
}
/** Big-endian two's-complement bytes of a non-negative integer, like Java's BigInteger.toByteArray(). */
export function signedBytes(value: bigint) {
  const bytes = bigToBytes(value);
  if (value === 0n || !(bytes[0]! & 0x80)) return bytes;
  const out = new Uint8Array(bytes.length + 1);
  out.set(bytes, 1);
  return out;
}
export function bitLength(value: bigint) {
  return value === 0n ? 0 : value.toString(2).length;
}
export function modPow(base: bigint, exponent: bigint, modulus: bigint) {
  if (modulus <= 0n || exponent < 0n) throw new Error("Invalid modular exponentiation");
  if (modulus === 1n) return 0n;
  const b = ((base % modulus) + modulus) % modulus;
  const table = [1n, b];
  for (let i = 2; i < 16; i++) table.push((table[i - 1]! * b) % modulus);
  let result = 1n;
  for (const digit of exponent.toString(16)) {
    result = (result * result) % modulus;
    result = (result * result) % modulus;
    result = (result * result) % modulus;
    result = (result * result) % modulus;
    const w = parseInt(digit, 16);
    if (w) result = (result * table[w]!) % modulus;
  }
  return result;
}
function modInverse(a: bigint, m: bigint) {
  let [r0, r1] = [((a % m) + m) % m, m];
  let [s0, s1] = [1n, 0n];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  if (r0 !== 1n) throw new Error("Not invertible");
  return ((s0 % m) + m) % m;
}
export function randomBig(bytes: number, random: (n: number) => Uint8Array) {
  return bigFromBytes(random(bytes));
}

type Node = { tag: number; start: number; end: number };
function readNode(der: Uint8Array, offset: number): Node {
  const tag = der[offset];
  let length = der[offset + 1];
  if (tag === undefined || length === undefined) throw new Error("Truncated DER");
  let start = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count < 1 || count > 4) throw new Error("Unsupported DER length");
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + der[start + i]!;
    start += count;
  }
  const end = start + length;
  if (end > der.length) throw new Error("Truncated DER");
  return { tag, start, end };
}
function children(der: Uint8Array, node: Node) {
  const out: Node[] = [];
  for (let at = node.start; at < node.end;) {
    const child = readNode(der, at);
    out.push(child);
    at = child.end;
  }
  return out;
}
function integer(der: Uint8Array, node: Node | undefined) {
  if (!node || node.tag !== 0x02) throw new Error("Expected INTEGER");
  return bigFromBytes(der.subarray(node.start, node.end));
}
function derLength(length: number) {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let n = length; n > 0; n = Math.floor(n / 256)) bytes.unshift(n % 256);
  return [0x80 | bytes.length, ...bytes];
}
function derNode(tag: number, content: Uint8Array) {
  return Uint8Array.from([tag, ...derLength(content.length), ...content]);
}
const RSA_ALGORITHM = Uint8Array.of(
  0x30,
  0x0d,
  0x06,
  0x09,
  0x2a,
  0x86,
  0x48,
  0x86,
  0xf7,
  0x0d,
  0x01,
  0x01,
  0x01,
  0x05,
  0x00,
);

export function pem(text: string) {
  const normalized = text.replace(/\\n/g, "\n").replace(/\r/g, "");
  const match = /-----BEGIN ([A-Z0-9 .]+)-----([\s\S]*?)-----END \1-----/.exec(normalized);
  if (!match) throw new Error("Missing PEM block");
  const [, label, body] = match;
  if (label!.includes("ENCRYPTED") || body!.includes("Proc-Type:"))
    throw new Error("Passphrase-protected keys are not supported");
  return { label: label!, der: fromBase64(body!) };
}

export type RsaPrivateKey = {
  n: bigint;
  e: bigint;
  d: bigint;
  p: bigint;
  q: bigint;
  dp: bigint;
  dq: bigint;
  qi: bigint;
  bytes: number;
  pkcs8: Uint8Array;
};
export function parseRsaPrivateKey(text: string): RsaPrivateKey {
  const { label, der } = pem(text);
  let pkcs1: Uint8Array;
  if (label === "RSA PRIVATE KEY") pkcs1 = der;
  else if (label === "PRIVATE KEY") {
    const [version, algorithm, key] = children(der, readNode(der, 0));
    if (integer(der, version) !== 0n || !algorithm || !key || key.tag !== 0x04)
      throw new Error("Unsupported PKCS#8 structure");
    const oid = readNode(der, algorithm.start);
    if (toHex(der.subarray(oid.start, oid.end)) !== "2a864886f70d010101") throw new Error("Not an RSA key");
    pkcs1 = der.slice(key.start, key.end);
  } else throw new Error("Unsupported PEM type " + label);
  const fields = children(pkcs1, readNode(pkcs1, 0));
  if (fields.length < 9 || integer(pkcs1, fields[0]) !== 0n) throw new Error("Unsupported RSA key");
  const [n, e, d, p, q, dp, dq, qi] = fields.slice(1, 9).map((f) => integer(pkcs1, f)) as [
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
  ];
  if (p * q !== n || bitLength(n) < 1024) throw new Error("Inconsistent or weak RSA key");
  const pkcs8 =
    label === "PRIVATE KEY"
      ? der
      : derNode(
          0x30,
          Uint8Array.from([...derNode(0x02, Uint8Array.of(0)), ...RSA_ALGORITHM, ...derNode(0x04, pkcs1)]),
        );
  return { n, e, d, p, q, dp, dq, qi, bytes: Math.ceil(bitLength(n) / 8), pkcs8 };
}

export type DhGroup = { prime: bigint; generator: bigint };
export function parseDhParam(text: string): DhGroup {
  const trimmed = text.trim();
  let prime: bigint, generator: bigint;
  if (/^(0x)?[0-9a-f]+$/i.test(trimmed)) {
    prime = BigInt(trimmed.startsWith("0x") ? trimmed : "0x" + trimmed);
    generator = 2n;
  } else {
    const { label, der } = pem(trimmed);
    if (label !== "DH PARAMETERS" && label !== "X9.42 DH PARAMETERS") throw new Error("Not DH parameters");
    const [p, g] = children(der, readNode(der, 0));
    prime = integer(der, p);
    generator = integer(der, g);
  }
  if (bitLength(prime) < 1024 || prime % 2n === 0n || generator < 2n || generator >= prime - 1n)
    throw new Error("Unusable DH parameters");
  return { prime, generator };
}

/** RSAES-PKCS1-v1_5 decryption with CRT and blinding (WebCrypto only offers RSA-OAEP). */
export function rsaDecryptPkcs1(
  key: RsaPrivateKey,
  ciphertext: Uint8Array,
  random: (n: number) => Uint8Array,
) {
  if (ciphertext.length !== key.bytes) throw new Error("Ciphertext length does not match key");
  const c = bigFromBytes(ciphertext);
  if (c >= key.n) throw new Error("Ciphertext out of range");
  let r = 0n;
  while (r < 2n) r = randomBig(key.bytes, random) % key.n;
  const blinded = (c * modPow(r, key.e, key.n)) % key.n;
  const m1 = modPow(blinded % key.p, key.dp, key.p);
  const m2 = modPow(blinded % key.q, key.dq, key.q);
  const h = (((key.qi * (m1 - m2)) % key.p) + key.p) % key.p;
  const m = ((m2 + h * key.q) * modInverse(r, key.n)) % key.n;
  const em = bigToBytes(m, key.bytes);
  const separator = em.indexOf(0, 2);
  if (em[0] !== 0 || em[1] !== 2 || separator < 10) throw new Error("Decryption failed");
  return em.slice(separator + 1);
}

export async function importSigningKey(key: RsaPrivateKey) {
  return crypto.subtle.importKey("pkcs8", key.pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "sign",
  ]);
}
export async function rsaSha256(key: CryptoKey, message: string) {
  return new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, utf8(message)));
}
export async function hmac(hash: "SHA-1" | "SHA-256", key: Uint8Array, message: Uint8Array) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, message));
}
