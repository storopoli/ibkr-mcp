import {
  fromBase64,
  importSigningKey,
  parseDhParam,
  parseRsaPrivateKey,
  rsaDecryptPkcs1,
  type DhGroup,
  type RsaPrivateKey,
} from "./crypto.ts";
import { WebError } from "./errors.ts";
import { realmFor, type Realm, type Signer } from "./oauth.ts";

export const environments = ["paper", "live", "testcons"] as const;
export type Environment = (typeof environments)[number];
/** Each credential set lives under its own secret prefix so a live set never overwrites the paper set. */
export const prefixes: Record<Environment, string> = {
  paper: "IBKR_",
  live: "IBKR_LIVE_",
  testcons: "IBKR_TESTCONS_",
};
export const fields = [
  "CONSUMER_KEY",
  "ACCESS_TOKEN",
  "ACCESS_TOKEN_SECRET",
  "SIGNATURE_KEY",
  "ENCRYPTION_KEY",
  "DH_PARAM",
] as const;
type Field = (typeof fields)[number];
export type FieldState = "ok" | "missing" | "invalid";
export type ConfigReport = {
  configured: boolean;
  complete: boolean;
  fields: Record<Lowercase<Field>, FieldState>;
  account_pin: "unset" | "set" | "invalid";
  realm: Realm | null;
  problems: string[];
};
export type Credentials = Signer & {
  environment: Environment;
  signingKey: CryptoKey;
  encryptionKey: RsaPrivateKey;
  accessTokenSecret: Uint8Array;
  dh: DhGroup;
  accountId: string | null;
};
export type Loaded = { report: ConfigReport; credentials: Credentials | null; prepend: Uint8Array | null };
export type SecretSource = object;

export function secretName(environment: Environment, field: Field | "WEB_ACCOUNT_ID") {
  return prefixes[environment] + field;
}
export function secretValue(env: SecretSource, name: string) {
  const value = (env as Record<string, unknown>)[name];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
export function defaultEnvironment(env: SecretSource): Environment {
  const value = secretValue(env, "IBKR_WEB_DEFAULT_ENV");
  return environments.includes(value as Environment) ? (value as Environment) : "paper";
}

/** Parses and cross-checks one credential set locally. Never returns or logs secret values. */
export async function loadCredentials(
  env: SecretSource,
  environment: Environment,
  random: (n: number) => Uint8Array,
): Promise<Loaded> {
  const raw = Object.fromEntries(
    fields.map((f) => [f, secretValue(env, secretName(environment, f))]),
  ) as Record<Field, string | null>;
  const state = Object.fromEntries(fields.map((f) => [f, raw[f] ? "ok" : "missing"])) as Record<
    Field,
    FieldState
  >;
  const problems: string[] = [];
  const invalid = (field: Field, why: string) => {
    state[field] = "invalid";
    problems.push(`${secretName(environment, field)}: ${why}`);
  };
  const pin = secretValue(env, secretName(environment, "WEB_ACCOUNT_ID"));
  const accountPin = !pin ? "unset" : /^[A-Z0-9]{1,32}$/.test(pin) ? "set" : "invalid";
  if (accountPin === "invalid")
    problems.push(
      `${secretName(environment, "WEB_ACCOUNT_ID")}: expected an IBKR account ID such as DU1234567`,
    );

  if (raw.CONSUMER_KEY && !/^[A-Za-z0-9]{6,32}$/.test(raw.CONSUMER_KEY))
    invalid("CONSUMER_KEY", "expected the alphanumeric consumer key from the Self Service Portal");
  if (raw.ACCESS_TOKEN && !/^[A-Za-z0-9+/=._~-]{8,256}$/.test(raw.ACCESS_TOKEN))
    invalid("ACCESS_TOKEN", "unexpected characters");
  let secret: Uint8Array | null = null;
  if (raw.ACCESS_TOKEN_SECRET)
    try {
      secret = fromBase64(raw.ACCESS_TOKEN_SECRET);
    } catch {
      invalid("ACCESS_TOKEN_SECRET", "expected base64 ciphertext");
    }
  let encryptionKey: RsaPrivateKey | null = null;
  if (raw.ENCRYPTION_KEY)
    try {
      encryptionKey = parseRsaPrivateKey(raw.ENCRYPTION_KEY);
    } catch (e) {
      invalid("ENCRYPTION_KEY", describe(e, "expected an unencrypted PEM RSA private key"));
    }
  let signingKey: CryptoKey | null = null;
  if (raw.SIGNATURE_KEY)
    try {
      signingKey = await importSigningKey(parseRsaPrivateKey(raw.SIGNATURE_KEY));
    } catch (e) {
      invalid("SIGNATURE_KEY", describe(e, "expected an unencrypted PEM RSA private key"));
    }
  let dh: DhGroup | null = null;
  if (raw.DH_PARAM)
    try {
      dh = parseDhParam(raw.DH_PARAM);
    } catch (e) {
      invalid("DH_PARAM", describe(e, "expected PEM DH parameters or a hex prime"));
    }
  let prepend: Uint8Array | null = null;
  if (secret && encryptionKey)
    try {
      prepend = rsaDecryptPkcs1(encryptionKey, secret, random);
    } catch {
      invalid("ACCESS_TOKEN_SECRET", "cannot be decrypted with the configured encryption key");
    }

  const missing = fields.filter((f) => state[f] === "missing");
  if (missing.length && missing.length < fields.length)
    problems.push("Missing: " + missing.map((f) => secretName(environment, f)).join(", "));
  const report: ConfigReport = {
    configured: missing.length < fields.length,
    complete: fields.every((f) => state[f] === "ok") && accountPin !== "invalid",
    fields: Object.fromEntries(fields.map((f) => [f.toLowerCase(), state[f]])) as ConfigReport["fields"],
    account_pin: accountPin,
    realm: raw.CONSUMER_KEY && state.CONSUMER_KEY === "ok" ? realmFor(raw.CONSUMER_KEY) : null,
    problems,
  };
  if (!report.complete || !signingKey || !encryptionKey || !secret || !dh || !prepend)
    return { report, credentials: null, prepend: null };
  return {
    report,
    prepend,
    credentials: {
      environment,
      consumerKey: raw.CONSUMER_KEY!,
      accessToken: raw.ACCESS_TOKEN!,
      realm: report.realm!,
      signingKey,
      encryptionKey,
      accessTokenSecret: secret,
      dh,
      accountId: accountPin === "set" ? pin : null,
    },
  };
}
function describe(e: unknown, fallback: string) {
  const message = e instanceof Error ? e.message : "";
  return /^(Passphrase|Unsupported|Not |Inconsistent|Unusable|Missing PEM)/.test(message)
    ? message
    : fallback;
}
export function configError(environment: Environment, report: ConfigReport) {
  if (!report.configured)
    return new WebError(
      "NOT_CONFIGURED",
      `IBKR Web API credentials for the ${environment} environment are not configured.`,
      {
        action: `Set ${fields.map((f) => secretName(environment, f)).join(", ")} with npx wrangler secret put, then call ibkr_web_status.`,
      },
    );
  return new WebError(
    "CONFIG_INVALID",
    `IBKR Web API credentials for the ${environment} environment are incomplete or invalid.`,
    { action: report.problems.join("; ").slice(0, 900) || "Call ibkr_web_status for details." },
  );
}
