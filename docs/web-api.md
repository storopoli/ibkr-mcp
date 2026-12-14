# IBKR Web API (OAuth 1.0a)

The optional Web API tools read live account data, market data and order previews through IBKR's [Web API](https://www.interactivebrokers.com/campus/ibkr-api-page/cpapi-v1/) with [first-party OAuth 1.0a](https://www.interactivebrokers.com/campus/ibkr-api-page/oauth-1-0a-extended/). They run beside the Flex tools and do not change them. If no Web API secrets are set, the Flex tools work as before and the Web API tools return `NOT_CONFIGURED`.

## No order placement

This server cannot place, modify or cancel orders, answer order confirmation prompts, or change account settings. The account owner reviews and submits every order himself.

- [`src/web/allowlist.ts`](../src/web/allowlist.ts) lists every request the Worker can sign: OAuth and session upkeep, portfolio and order reads, market data, and `POST /iserver/account/{account}/orders/whatif`.
- [`src/web/client.ts`](../src/web/client.ts) is the only code that sends signed requests. It checks the allowlist before computing a signature. The session checks it again before obtaining a token.
- The check uses anchored patterns, rejects other HTTP methods, unexpected query keys and characters such as `.`, `%`, `?` and trailing slashes.
- [`test/allowlist.test.ts`](../test/allowlist.test.ts) shows that order placement, modification, cancellation, reply and settings requests are rejected before signing and are never sent. It also pins the full route list, so adding a route requires a reviewed test change.

`ibkr_order_preview` sends only the what-if request. It returns `submitted: false`, IBKR's commission and margin impact, a quote, and a `proposed_order` with the exact JSON body for `POST /v1/api/iserver/account/{account}/orders`. Review it and place the order yourself in TWS, Client Portal or IBKR Mobile. If IBKR returns confirmation prompts, they are listed in `confirmation_messages` and are not answered.

## Create OAuth credentials

New consumer keys take one to two business days to activate. Until then IBKR answers `401 Invalid Consumer`, and `ibkr_web_status` reports "Consumer key not yet activated".

1. Generate keys locally. Keep them out of this repository.

   ```sh
   openssl genrsa -out private_signature.pem 2048
   openssl rsa -in private_signature.pem -pubout -out public_signature.pem
   openssl genrsa -out private_encryption.pem 2048
   openssl rsa -in private_encryption.pem -pubout -out public_encryption.pem
   openssl dhparam -out dhparam.pem 2048
   ```

2. Sign in to IBKR's OAuth Self Service Portal as the paper trading user. Register the public signature key, public encryption key and DH parameters, choose a consumer key, and generate an access token and access token secret.
3. Store the six values as Worker secrets. PEM files keep their line breaks when read from stdin. Escaped `\n` sequences also work.

   ```sh
   npx wrangler secret put IBKR_CONSUMER_KEY
   npx wrangler secret put IBKR_ACCESS_TOKEN
   npx wrangler secret put IBKR_ACCESS_TOKEN_SECRET
   npx wrangler secret put IBKR_SIGNATURE_KEY < private_signature.pem
   npx wrangler secret put IBKR_ENCRYPTION_KEY < private_encryption.pem
   npx wrangler secret put IBKR_DH_PARAM < dhparam.pem
   ```

4. Optionally pin the account with `IBKR_WEB_ACCOUNT_ID`, for example a `DU…` paper account. Without it, the tools use the only account the credentials can access and refuse to guess when there are several. `IBKR_ACCOUNT_ID` belongs to the Flex reports and is not used here, because paper and live account IDs differ.

Unencrypted PKCS#1 (`BEGIN RSA PRIVATE KEY`) and PKCS#8 (`BEGIN PRIVATE KEY`) keys of at least 2048 bits are accepted. DH parameters may be PEM or a hex prime with generator 2. `ibkr_web_status` reports each secret as `ok`, `missing` or `invalid` with a reason. It never returns secret values.

## Secrets, paper and live

Each credential set has its own secret prefix, so adding a live set never overwrites the paper set.

| Environment | Secret prefix | Realm | Use |
|---|---|---|---|
| `paper` | `IBKR_` | `limited_poa` | Default. Paper trading account. |
| `live` | `IBKR_LIVE_` | `limited_poa` | Live account, added later. |
| `testcons` | `IBKR_TESTCONS_` | `test_realm` | IBKR's public `TESTCONS` demo consumer with a paper account. |

Each prefix takes `CONSUMER_KEY`, `ACCESS_TOKEN`, `ACCESS_TOKEN_SECRET`, `SIGNATURE_KEY`, `ENCRYPTION_KEY`, `DH_PARAM` and optionally `WEB_ACCOUNT_ID`. For example, live uses `IBKR_LIVE_CONSUMER_KEY` and `IBKR_LIVE_WEB_ACCOUNT_ID`.

Every Web API tool accepts `environment`. Without it the tools use `IBKR_WEB_DEFAULT_ENV`, or `paper` when that is unset. Set `IBKR_WEB_DEFAULT_ENV` with `npx wrangler secret put` only after the live set works and you intend live data to be the default. The realm is chosen from the consumer key: `test_realm` for `TESTCONS`, otherwise `limited_poa`.

These secrets are optional and are not listed in `[secrets] required`, so deployments without them keep working. Their types are declared in [`src/env.d.ts`](../src/env.d.ts).

## Session handling

A SQLite-backed Durable Object, `IbkrSession`, holds one session per environment (`idFromName("paper")`, …). A Durable Object fits better than KV because:

- Every Worker invocation shares one live session token and one brokerage session. Concurrent calls wait for a single token request or `ssodh/init` instead of racing.
- Storage is strongly consistent, so a pause after an IBKR error is seen by the next call.
- One instance serialises outbound calls, which makes IBKR's per-endpoint pacing enforceable.
- Its alarm sends `/tickle` while the session is in use without a cron trigger.

The flow follows IBKR's reference implementation:

1. `POST /oauth/live_session_token`, RSA-SHA256 signed, with a Diffie-Hellman challenge. The base string is the hex-encoded decrypted access token secret followed by `POST&{url}&{sorted params}`. The token is `base64(HMAC-SHA1(K, secret))`, where `K` is the shared DH secret encoded like Java `BigInteger.toByteArray()`. It is validated against `live_session_token_signature` before use and stored in Durable Object storage until shortly before IBKR's expiry, for at most 24 hours. It is never returned by a tool.
2. Later requests are signed with HMAC-SHA256 using the token. The signed URL excludes the query string, as IBKR documents.
3. Before `/iserver` calls, `/tickle` shows whether the brokerage session is authenticated. `POST /iserver/auth/ssodh/init` runs only when it is not, or when IBKR answers `no bridge`. The Worker waits 3 seconds, then calls `GET /iserver/accounts`. It initialises at most six times per New York day.
4. While `/iserver` tools are in use, the alarm sends `/tickle` every 60 seconds. It stops after ten idle minutes. `ibkr_web_logout` sends `POST /logout` and discards the token.

`ssodh/init` uses `compete: true`, like IBKR's examples. IBKR allows one brokerage session per username, so opening it can disconnect TWS, Client Portal or IBKR Mobile sessions of the same user. Paper and live use different usernames.

### Pacing and failures

Requests are spaced at least 125 ms apart. `/iserver/account/orders`, `/iserver/account/trades` and `/portfolio/accounts` wait 5.25 seconds between calls, and history 1.25 seconds. Account lists, contract searches and order lists are briefly cached. The Worker refuses a request locally rather than queue it for more than 6 seconds.

To avoid repeated failed requests, IBKR errors pause new requests for that environment:

| IBKR response | Error code | Pause |
|---|---|---|
| `401 Invalid Consumer` on the token request | `CONSUMER_NOT_ACTIVATED` | 15 minutes |
| `429 Too Many Requests` | `RATE_LIMITED` | 15 minutes or `Retry-After` |
| Token signature mismatch | `LST_VALIDATION_FAILED` | 60 minutes |
| Other token request rejection | `OAUTH_REJECTED` | 30 minutes |
| `401` with a fresh token | `OAUTH_UNAUTHORIZED` | 5 minutes |

A `401` with a token older than one minute triggers one new token. `ibkr_web_status` shows the pause, the last error and a diagnosis.

Loading credentials takes roughly 10 ms of CPU once per Durable Object instance, because WebCrypto has no PKCS#1 v1.5 decryption and the access token secret is decrypted with BigInt arithmetic. Each new token adds a few milliseconds. This fits the Workers Paid CPU limit. On Workers Free the first call after an instance starts may exceed 10 ms.

## Verify after activation

Once the paper consumer key is active:

1. Call `ibkr_web_status` with `{"verify": true}`. Expect `consumer_key_activated: "yes"`, `live_session_token.state: "valid"` and `verification.ok: true`. If the diagnosis says the key is not yet activated, wait for the pause to end and retry later.
2. Call `ibkr_account_summary` and `ibkr_cash_balances`. These use `/portfolio` and do not open a brokerage session.
3. Call `ibkr_live_orders`. The first `/iserver` call opens the brokerage session. `ibkr_web_status` then shows `brokerage_session.authenticated: true`, a scheduled keepalive, and in `inits_today` whether `ssodh/init` was needed.
4. Call `ibkr_contract_search` with `{"symbol":"VTI"}`, then `ibkr_quote` and `ibkr_price_history` with the returned conid. Paper accounts may only have delayed data, shown in `availability`.
5. Call `ibkr_order_preview` with a small limit order. Check that `submitted` is `false` and that no order appears in Client Portal.
6. Call `ibkr_web_logout`.

## TESTCONS

IBKR's demo consumer `TESTCONS` works only with paper accounts and the `test_realm` realm. Its access token comes from IBKR's third-party flow (`/oauth/request_token`, browser authorisation as the paper user, `/oauth/access_token`). This Worker does not implement that flow, and those endpoints are not on its allowlist.

1. Download `OAuth/web.demo.zip` from IBKR's [Python-CPAPI-Library](https://github.com/awiseib/Python-CPAPI-Library). Its `keys` folder holds the TESTCONS signature and encryption keys. `OAuth/Third Party/testcons_workflow.py` holds the hex DH prime and the token flow.
2. Run the request token, authorisation and access token steps of that script locally, signing in as the paper user.
3. Store the results as `IBKR_TESTCONS_CONSUMER_KEY` (`TESTCONS`), `IBKR_TESTCONS_ACCESS_TOKEN`, `IBKR_TESTCONS_ACCESS_TOKEN_SECRET`, `IBKR_TESTCONS_SIGNATURE_KEY`, `IBKR_TESTCONS_ENCRYPTION_KEY` and `IBKR_TESTCONS_DH_PARAM` (the hex prime).
4. Call the tools with `{"environment": "testcons"}`.

IBKR may withdraw or rate-limit the demo consumer at any time.

## Test vectors

[`test/fixtures/oauth.json`](../test/fixtures/oauth.json) contains synthetic, test-only keys and tokens. [`scripts/oauth-vectors.py`](../scripts/oauth-vectors.py) fills in its expected values by running the unmodified `get_lst`, `compute_lst`, `validate_lst` and `tickle` functions from IBKR's first-party example against a simulated server. The cases cover a shared secret that needs a sign byte and one with an odd number of hex digits. [`test/oauth.test.ts`](../test/oauth.test.ts) checks that the Worker reproduces the reference `Authorization` headers byte for byte, including the RSA signature, and the same live session tokens.

```sh
git clone --depth 1 https://github.com/awiseib/Python-CPAPI-Library.git /tmp/cpapi
pip install pycryptodome cryptography
python3 scripts/oauth-vectors.py /tmp/cpapi --check
```
