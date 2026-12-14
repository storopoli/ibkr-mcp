import {
  fromBase64,
  hmac,
  modPow,
  rsaSha256,
  signedBytes,
  toBase64,
  toHex,
  utf8,
  type DhGroup,
} from "./crypto.ts";

export const BASE_URL = "https://api.ibkr.com/v1/api";
export type Realm = "limited_poa" | "test_realm";
export type Signer = {
  consumerKey: string;
  accessToken: string;
  realm: Realm;
};

/** RFC 3986 percent-encoding, matching Python's quote_plus for the characters IBKR signs. */
export function percentEncode(text: string) {
  return encodeURIComponent(text).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}
export function realmFor(consumerKey: string): Realm {
  return consumerKey === "TESTCONS" ? "test_realm" : "limited_poa";
}
/**
 * IBKR signs METHOD&enc(url)&enc(sorted k=v pairs). The URL excludes the query string and query
 * parameters are not part of the parameter string. The live session token request prepends the
 * hex-encoded decrypted access token secret without a separator.
 */
export function baseString(method: string, url: string, params: Record<string, string>, prepend = "") {
  if (url.includes("?")) throw new Error("Sign the URL without its query string");
  const pairs = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("&");
  return `${prepend}${method}&${percentEncode(url)}&${percentEncode(pairs)}`;
}
export function authorizationHeader(params: Record<string, string>, signature: string, realm: Realm) {
  const all: Record<string, string> = { ...params, oauth_signature: percentEncode(signature), realm };
  return (
    "OAuth " +
    Object.keys(all)
      .sort()
      .map((k) => `${k}="${all[k]}"`)
      .join(", ")
  );
}
export function nonce(random: (n: number) => Uint8Array) {
  return toHex(random(16));
}
export function timestamp(now: number) {
  return String(Math.floor(now / 1000));
}
function oauthParams(signer: Signer, method: "RSA-SHA256" | "HMAC-SHA256", n: string, ts: string) {
  return {
    oauth_consumer_key: signer.consumerKey,
    oauth_nonce: n,
    oauth_signature_method: method,
    oauth_timestamp: ts,
    oauth_token: signer.accessToken,
  };
}

export function dhChallenge(random: bigint, group: DhGroup) {
  return modPow(group.generator, random, group.prime).toString(16);
}
export async function signLiveSessionTokenRequest(
  signer: Signer,
  signingKey: CryptoKey,
  prepend: Uint8Array,
  url: string,
  challenge: string,
  n: string,
  ts: string,
) {
  const params = { ...oauthParams(signer, "RSA-SHA256", n, ts), diffie_hellman_challenge: challenge };
  const base = baseString("POST", url, params, toHex(prepend));
  const signature = toBase64(await rsaSha256(signingKey, base));
  return { base, authorization: authorizationHeader(params, signature, signer.realm) };
}
export async function signRequest(
  signer: Signer,
  lst: string,
  method: string,
  url: string,
  n: string,
  ts: string,
) {
  const params = oauthParams(signer, "HMAC-SHA256", n, ts);
  const base = baseString(method, url, params);
  const signature = toBase64(await hmac("SHA-256", fromBase64(lst), utf8(base)));
  return { base, authorization: authorizationHeader(params, signature, signer.realm) };
}

/** K = B^a mod p; LST = base64(HMAC-SHA1(key = K as two's-complement bytes, message = decrypted secret)). */
export async function computeLiveSessionToken(
  random: bigint,
  dhResponse: string,
  group: DhGroup,
  prepend: Uint8Array,
) {
  if (!/^[0-9a-f]+$/i.test(dhResponse)) throw new Error("Malformed Diffie-Hellman response");
  const b = BigInt("0x" + dhResponse);
  if (b <= 1n || b >= group.prime - 1n) throw new Error("Diffie-Hellman response out of range");
  const k = modPow(b, random, group.prime);
  return toBase64(await hmac("SHA-1", signedBytes(k), prepend));
}
/** IBKR returns hex(HMAC-SHA1(key = LST, message = consumer key)) as live_session_token_signature. */
export async function validateLiveSessionToken(lst: string, consumerKey: string, signature: string) {
  return toHex(await hmac("SHA-1", fromBase64(lst), utf8(consumerKey))) === signature.toLowerCase();
}
