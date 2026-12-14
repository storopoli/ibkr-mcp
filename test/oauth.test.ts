import { describe, expect, it } from "vitest";
import { loadCredentials } from "../src/web/config.ts";
import {
  fromBase64,
  fromHex,
  importSigningKey,
  parseDhParam,
  parseRsaPrivateKey,
  rsaDecryptPkcs1,
  signedBytes,
  toHex,
} from "../src/web/crypto.ts";
import {
  baseString,
  computeLiveSessionToken,
  dhChallenge,
  percentEncode,
  realmFor,
  signLiveSessionTokenRequest,
  signRequest,
  validateLiveSessionToken,
  type Signer,
} from "../src/web/oauth.ts";
import { secrets, vectors } from "./vectors.ts";

const LST_URL = "https://api.ibkr.com/v1/api/oauth/live_session_token";
const signer: Signer = {
  consumerKey: vectors.consumer_key,
  accessToken: vectors.access_token,
  realm: "limited_poa",
};
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const group = parseDhParam(vectors.dh_param);
const prepend = fromHex(vectors.decrypted_secret_hex);

describe("signature base string", () => {
  it("prepends the secret, encodes the URL and the sorted parameter string", () => {
    const params = {
      oauth_token: "tok",
      diffie_hellman_challenge: "ab",
      oauth_consumer_key: "KEY",
      oauth_timestamp: "1700000000",
      oauth_nonce: "n1",
      oauth_signature_method: "RSA-SHA256",
    };
    expect(baseString("POST", LST_URL, params, "0a1b")).toBe(
      "0a1bPOST&https%3A%2F%2Fapi.ibkr.com%2Fv1%2Fapi%2Foauth%2Flive_session_token&" +
        "diffie_hellman_challenge%3Dab%26oauth_consumer_key%3DKEY%26oauth_nonce%3Dn1%26" +
        "oauth_signature_method%3DRSA-SHA256%26oauth_timestamp%3D1700000000%26oauth_token%3Dtok",
    );
  });

  it("signs standard requests without a prepend and refuses URLs with a query string", () => {
    expect(baseString("GET", "https://api.ibkr.com/v1/api/iserver/accounts", { b: "2", a: "1" })).toBe(
      "GET&https%3A%2F%2Fapi.ibkr.com%2Fv1%2Fapi%2Fiserver%2Faccounts&a%3D1%26b%3D2",
    );
    expect(() => baseString("GET", "https://api.ibkr.com/v1/api/trsrv/stocks?symbols=VTI", {})).toThrow(
      /query/,
    );
  });

  it("percent-encodes like Python's quote_plus for signed characters", () => {
    expect(percentEncode("a+b/c=d&e f!*'()~")).toBe("a%2Bb%2Fc%3Dd%26e%20f%21%2A%27%28%29~");
  });

  it("uses test_realm only for IBKR's TESTCONS key", () => {
    expect(realmFor("TESTCONS")).toBe("test_realm");
    expect(realmFor("ABCDEFGHI")).toBe("limited_poa");
  });
});

describe("key material", () => {
  it("decrypts the access token secret with a PKCS#1 encryption key", () => {
    const key = parseRsaPrivateKey(vectors.encryption_key);
    expect(vectors.encryption_key).toContain("BEGIN RSA PRIVATE KEY");
    expect(toHex(rsaDecryptPkcs1(key, fromBase64(vectors.access_token_secret), random))).toBe(
      vectors.decrypted_secret_hex,
    );
  });

  it("parses PKCS#8 keys, escaped newlines, PEM and hex DH parameters", async () => {
    expect(vectors.signature_key).toContain("BEGIN PRIVATE KEY");
    const key = parseRsaPrivateKey(vectors.signature_key.replace(/\n/g, "\\n"));
    expect(key.n > 0n).toBe(true);
    await expect(importSigningKey(parseRsaPrivateKey(vectors.encryption_key))).resolves.toBeDefined();
    expect(group.generator).toBe(2n);
    expect(parseDhParam(group.prime.toString(16))).toEqual(group);
    expect(() => parseDhParam("ff")).toThrow();
    expect(() =>
      parseRsaPrivateKey("-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----"),
    ).toThrow();
  });

  it("encodes K like Java BigInteger.toByteArray()", () => {
    expect(toHex(signedBytes(0x7fn))).toBe("7f");
    expect(toHex(signedBytes(0x80n))).toBe("0080");
    expect(toHex(signedBytes(0x123n))).toBe("0123");
    expect(toHex(signedBytes(0xffffn))).toBe("00ffff");
  });

  it("loads the configured credentials and reports no secret values", async () => {
    const loaded = await loadCredentials(secrets, "paper", random);
    expect(loaded.report.complete).toBe(true);
    expect(toHex(loaded.prepend!)).toBe(vectors.decrypted_secret_hex);
    const json = JSON.stringify(loaded.report);
    for (const value of Object.values(secrets)) expect(json).not.toContain(value.slice(40, 60) || value);
  });
});

describe.each(vectors.cases)("reference vector: $name", (c) => {
  const a = BigInt("0x" + c.dh_random);

  it("produces the reference live_session_token request header, byte for byte", async () => {
    const challenge = dhChallenge(a, group);
    expect(c.expected.lst_authorization).toContain(`diffie_hellman_challenge="${challenge}"`);
    const key = await importSigningKey(parseRsaPrivateKey(vectors.signature_key));
    const signed = await signLiveSessionTokenRequest(
      signer,
      key,
      prepend,
      LST_URL,
      challenge,
      c.nonce,
      c.timestamp,
    );
    expect(signed.base.startsWith(vectors.decrypted_secret_hex + "POST&")).toBe(true);
    expect(signed.authorization).toBe(c.expected.lst_authorization);
  });

  it("computes and validates the reference live session token", async () => {
    const lst = await computeLiveSessionToken(a, c.expected.dh_response, group, prepend);
    expect(lst).toBe(c.expected.live_session_token);
    expect(
      await validateLiveSessionToken(lst, vectors.consumer_key, c.expected.live_session_token_signature),
    ).toBe(true);
    expect(await validateLiveSessionToken(lst, "OTHERKEY1", c.expected.live_session_token_signature)).toBe(
      false,
    );
    const wrong = await computeLiveSessionToken(a + 1n, c.expected.dh_response, group, prepend);
    expect(
      await validateLiveSessionToken(wrong, vectors.consumer_key, c.expected.live_session_token_signature),
    ).toBe(false);
  });

  it("HMAC-signs a standard request exactly like the reference", async () => {
    const t = c.expected.tickle;
    const signed = await signRequest(
      signer,
      c.expected.live_session_token,
      t.method,
      t.url,
      c.tickle_nonce,
      c.timestamp,
    );
    expect(signed.authorization).toBe(t.authorization);
  });

  it("rejects out-of-range DH responses", async () => {
    await expect(computeLiveSessionToken(a, "1", group, prepend)).rejects.toThrow();
    await expect(
      computeLiveSessionToken(a, (group.prime - 1n).toString(16), group, prepend),
    ).rejects.toThrow();
    await expect(computeLiveSessionToken(a, "zz", group, prepend)).rejects.toThrow();
  });
});
