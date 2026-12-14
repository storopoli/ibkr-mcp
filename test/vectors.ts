import raw from "./fixtures/oauth.json?raw";

/** Synthetic test-only keys and expected values from IBKR's reference code; see scripts/oauth-vectors.py. */
export type Case = {
  name: string;
  dh_random: string;
  server_random: string;
  nonce: string;
  timestamp: string;
  tickle_nonce: string;
  lst_expiration: number;
  expected: {
    lst_authorization: string;
    dh_response: string;
    live_session_token_signature: string;
    live_session_token: string;
    tickle: { method: string; url: string; authorization: string };
  };
};
export const vectors = JSON.parse(raw) as {
  consumer_key: string;
  access_token: string;
  access_token_secret: string;
  decrypted_secret_hex: string;
  realm: string;
  signature_key: string;
  encryption_key: string;
  dh_param: string;
  cases: Case[];
};
export const secrets = {
  IBKR_CONSUMER_KEY: vectors.consumer_key,
  IBKR_ACCESS_TOKEN: vectors.access_token,
  IBKR_ACCESS_TOKEN_SECRET: vectors.access_token_secret,
  IBKR_SIGNATURE_KEY: vectors.signature_key,
  IBKR_ENCRYPTION_KEY: vectors.encryption_key,
  IBKR_DH_PARAM: vectors.dh_param,
};
