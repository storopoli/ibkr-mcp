# IBKR Flex MCP

A [Model Context Protocol](https://modelcontextprotocol.io/) server for Interactive Brokers that cannot trade, powered by the [IBKR Flex Web Service](https://www.interactivebrokers.com/docs/web-api/flex-web-service/introduction), the optional [IBKR Web API](https://www.interactivebrokers.com/campus/ibkr-api-page/cpapi-v1/), and Cloudflare Workers.

Connect your AI assistant to your brokerage account to explore portfolio holdings, cash balances, investment income, trading activity, and tax-year summaries. With Web API credentials it can also read live positions and orders, quote US stocks and ETFs, and preview orders for you to submit yourself. Deploy it to your own Cloudflare account and keep your brokerage credentials out of your MCP client.

## Features

- **No order placement** — No trading, order changes, cancellations, or money transfers. Order previews return a draft that you review and submit yourself.
- **Self-hosted** — One serverless Worker, one KV namespace, and one Durable Object class per account.
- **Live data (optional)** — IBKR Web API with first-party OAuth 1.0a for live account reads, quotes, daily bars, and what-if previews.
- **Remote MCP** — Streamable HTTP for Cursor, Grok Bot, and clients supporting bearer authentication.
- **Multi-currency** — Local balances and valuations in your account's base currency.
- **Cached** — One-hour statement caching with optional manual refresh.
- **Private** — Bearer authentication and encrypted Worker secrets. No TWS or IB Gateway required.

## Example questions

- What was my net liquidation value at the last close?
- Which positions account for more than 10% of my portfolio?
- How much interest accrued last month, and how much was paid?
- Show me my settled and unsettled cash balances by currency.
- How much did I deposit and withdraw last quarter?
- What were my realized gains, dividends, and withholding taxes in 2025?
- What would buying 10 shares of VTI at the current ask cost in commission and margin?

## Available tools

### Flex reports

| Tool | Arguments | Returns |
|---|---|---|
| `get_nlv` | None required | Net liquidation value, cash, positions value, and accruals |
| `get_positions` | None required | Holdings, cost basis, mark prices, market value, unrealized P&L, and allocation |
| `get_cash` | None required | Cash balances by currency, settlement status, and accrued interest |
| `get_interest` | `month` or `from` and `to` | Accrued and posted interest, reversals, and withholding |
| `get_trades` | `from` and `to` | Executions, prices, commissions, and realized P&L |
| `get_deposits` | `from` and `to` | Cash flows, internal transfer classification, and FX conversions |
| `get_tax_year` | `year` as an integer | Annual realized gains, dividends, interest, and withholding |
| `get_status` | None | Cache age, last successful fetch and last observed token health |

Use `YYYY-MM` for months and `YYYY-MM-DD` for dates. Date ranges include both endpoints and can span 1–365 completed days. The current month and tax year run through yesterday in New York. A full leap year is split automatically.

All financial tools accept `force_refresh: true` to bypass completed cache entries. Results include statement dates, retrieval times, cache ages and warnings. Decimal values are strings to preserve precision. A missing amount is `null`. Negative amounts retain their broker-reported signs.

### Web API (optional)

These tools need the [Web API setup](#6-optional-ibkr-web-api). Each accepts `environment` (`paper`, `live` or `testcons`) and defaults to `paper` unless `IBKR_WEB_DEFAULT_ENV` says otherwise. Prices and amounts are numbers as reported by IBKR.

| Tool | Arguments | Returns |
|---|---|---|
| `ibkr_web_status` | `verify` (default `false`) | Secret checks, token and brokerage session state, pauses, last error, and a diagnosis such as "Consumer key not yet activated" |
| `ibkr_account_summary` | None | Net liquidation, cash, buying power, and margin values |
| `ibkr_live_positions` | None | Positions with market price, value, average cost, and P&L |
| `ibkr_cash_balances` | None | Cash ledger by currency and in base currency |
| `ibkr_live_orders` | None | Today's working and recently completed orders |
| `ibkr_recent_trades` | `days` from 1 to 7 | Recent executions |
| `ibkr_contract_search` | `symbol` | Conids of US-listed stocks and ETFs |
| `ibkr_quote` | `conids` (up to 20) | Last, bid, ask, sizes, prior close, volume, and data availability |
| `ibkr_price_history` | `conid`, `period` (default `1y`), `outside_rth` | Daily OHLCV bars |
| `ibkr_order_preview` | `conid`, `side`, `quantity`, `order_type`, prices, `tif` | What-if commission and margin impact plus an unsubmitted `proposed_order` |
| `ibkr_web_logout` | None | Closes the brokerage session and discards the token |

`ibkr_web_logout` is the only tool without a read-only hint. It does not affect orders.

## Architecture

```mermaid
flowchart TD
    A[MCP client] -->|HTTPS + bearer token| B[Cloudflare Worker]
    B --> C{Fresh statement in KV?}
    C -->|Yes| D[Build tool result]
    C -->|No| E[IBKR Flex Web Service v3]
    E --> F[Validate account and parse XML]
    F --> G[Cache normalized data in KV]
    G --> D
    B -->|Web API tools| H[IbkrSession Durable Object per environment]
    H --> I{Path on allowlist?}
    I -->|No| J[Rejected before signing]
    I -->|Yes| K[OAuth-signed request to api.ibkr.com]
    K --> D
    D -->|Structured JSON and text| A
```

The Worker uses TypeScript, the official MCP SDK, Zod, fast-xml-parser, and decimal.js-light. The server is stateless across HTTP requests. KV stores normalized reports and short-lived polling state. The `IbkrSession` Durable Object holds the Web API session, pacing state, and keepalive alarm.

## Getting started

You need an IBKR account with Flex Web Service access, a Cloudflare account, Node.js 24 or newer, and an MCP client that supports custom HTTP headers.

### 1. Configure Interactive Brokers

Follow the [Client Portal setup checklist](docs/ibkr-setup.md) for the exact XML fields and settings. Enable Flex Web Service, generate a one-year token, and leave the IP restriction blank for standard Workers egress.

Create three **Activity Flex Queries** for the same account.

| Query | Sections |
|---|---|
| Snapshot | Account Information, NAV in Base, Open Positions, Cash Report, Interest Accruals |
| Income | Account Information, Interest Accruals, Cash Transactions, Trades for FX executions |
| Tax | Account Information, Trades, Realized and Unrealized Performance Summary in Base, Currency Rates |

### 2. Install and verify

```sh
git clone https://github.com/storopoli/ibkr-mcp.git
cd ibkr-mcp
npm ci
npm run check
```

The check generates Worker types, type-checks the code, checks formatting with Prettier, runs Vitest in local workerd with synthetic reports, synthetic OAuth keys and mocked requests, and builds the Worker in dry-run mode. No live credentials are needed. Before deployment, [check your own XML exports locally](docs/ibkr-setup.md#verify-private-exports).

### 3. Configure Cloudflare

```sh
npx wrangler login
npx wrangler whoami
npx wrangler kv namespace create FLEX_CACHE
```

Confirm the intended Cloudflare account. In [wrangler.toml](wrangler.toml), replace the zero-filled namespace ID with the returned ID. Keep exactly one `FLEX_CACHE` binding. Set `PUBLIC_ORIGIN` to your Worker's HTTPS origin, for example `https://ibkr-flex-mcp.<subdomain>.workers.dev`, without a trailing slash or path. The Worker rejects requests on other hosts.

### 4. Configure secrets

| Worker secret | Value |
|---|---|
| `IBKR_ACCOUNT_ID` | Expected account ID in every report |
| `FLEX_TOKEN` | IBKR Flex Web Service access token |
| `QUERY_SNAPSHOT_ID` | Snapshot query ID |
| `QUERY_INCOME_ID` | Income query ID |
| `QUERY_TAX_ID` | Tax query ID |
| `MCP_AUTH_TOKEN` | Independent bearer token for your MCP clients |

Generate the bearer token in a password manager or use `openssl rand -hex 32`. Save all six values in your password manager. Prepare a private, ignored file for the first deployment.

```sh
(umask 077 && cp -n secrets.example.json .secrets.production.json)
git check-ignore .secrets.production.json
```

Fill in the file locally. Keep all values as JSON strings, including numeric IDs. Never commit your credentials, account identifiers, or statements.

### 5. Deploy and verify

```sh
npx wrangler deploy --secrets-file .secrets.production.json
```

Verify the printed origin matches `PUBLIC_ORIGIN`. The MCP endpoint is that origin plus `/mcp`. Keep the secret bundle secure and current. For code-only updates run `npx wrangler deploy`. The first deployment that includes the `IbkrSession` Durable Object applies its migration automatically.

For an optional deployment check, provide `PUBLIC_ORIGIN` and `MCP_AUTH_TOKEN` through your local secret manager and run `npm run smoke`. This checks unauthorized access, discovery of all tools, and `get_status` on both MCP protocol versions without contacting IBKR. To check the actual brokerage connection, call `get_nlv` with `{"force_refresh":true}` and compare the result with your latest statement.

### 6. Optional: IBKR Web API

The Web API tools need a separate set of OAuth credentials from IBKR's OAuth Self Service Portal. Follow the [Web API guide](docs/web-api.md) to create keys, store secrets, and verify the connection after IBKR activates the consumer key, which takes one to two business days.

| Worker secret | Value |
|---|---|
| `IBKR_CONSUMER_KEY` | Consumer key from the Self Service Portal |
| `IBKR_ACCESS_TOKEN` | Access token |
| `IBKR_ACCESS_TOKEN_SECRET` | Access token secret, base64 as issued |
| `IBKR_SIGNATURE_KEY` | Private signature key, PEM |
| `IBKR_ENCRYPTION_KEY` | Private encryption key, PEM |
| `IBKR_DH_PARAM` | Diffie-Hellman parameters, PEM |
| `IBKR_WEB_ACCOUNT_ID` | Optional account to use, for example a paper `DU…` account |

These names hold the **paper** set and are the default. A **live** set uses the same names with the `IBKR_LIVE_` prefix, such as `IBKR_LIVE_CONSUMER_KEY`, and is selected per call with `"environment": "live"`. Adding it does not overwrite the paper secrets. `IBKR_TESTCONS_*` holds IBKR's demo consumer. `IBKR_WEB_DEFAULT_ENV` changes the default environment. All of these are optional. Without them the Flex tools work unchanged.

Set each value with `npx wrangler secret put <NAME>`, reading PEM files from stdin. Keep the files outside this repository. The Worker never returns or logs secret values or the live session token.

## Connecting MCP clients

### Cursor

Merge this entry into your user-level `~/.cursor/mcp.json` configuration. Replace the subdomain, set `IBKR_MCP_BEARER` in Cursor's launch environment to the value of `MCP_AUTH_TOKEN`, then restart Cursor.

```json
{
  "mcpServers": {
    "ibkr-flex": {
      "url": "https://ibkr-flex-mcp.<subdomain>.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer ${env:IBKR_MCP_BEARER}"
      }
    }
  }
}
```

### Grok Bot

1. Open **Connect apps → Add a custom connector** in the desktop app.
2. Name it **IBKR Flex** and select **Remote HTTPS**.
3. Enter your deployed MCP URL including `/mcp`.
4. Add the HTTP header `Authorization` with value `Bearer <MCP_AUTH_TOKEN>`, substituting your actual bot token. Leave the OAuth fields empty.
5. Choose **Add plugin**, attach **@IBKR Flex** in a private conversation and call `get_status`.

## Data freshness and recovery

IBKR Activity Flex Queries provide end-of-day reporting. A forced refresh cannot produce intraday prices. The Worker allows 45 seconds per financial call and conservatively counts polls against IBKR's pacing budget. KV is eventually consistent, so concurrent calls may occasionally trigger duplicate requests.

- **Pending or rate limited** — Wait for `retry_after_s`, then repeat with `force_refresh:false`. The Worker can resume pending reports for up to ten minutes and reuse completed windows.
- **Expired or invalid Flex token** — Generate a replacement in Client Portal, run `npx wrangler secret put FLEX_TOKEN`, and verify with a forced Snapshot. Token health in `get_status` reflects the last observation, not a live check.
- **Schema mismatch** — Check the named section against the setup guide. The Worker rejects missing required sections, unexpected accounts, and incomplete date ranges.
- **Large reports** — Reduce the date range. Individual XML reports are limited to 4 MiB and tool results to 256 KiB. Annual queries subdivide oversized windows. Check your Workers CPU allowance with representative reports.

- **Web API errors** — Call `ibkr_web_status`. After `401 Invalid Consumer`, `429`, or a rejected token request the Worker pauses calls to IBKR for that environment and reports when it will retry. See [Session handling](docs/web-api.md#session-handling).

## Security and limitations

**Anyone holding your MCP bearer token can read your financial reports.** With Web API credentials they can also read live positions and orders, request quotes and previews, and close the Web API session. They cannot place, modify or cancel orders: the Worker can only sign the requests on its [allowlist](docs/web-api.md#no-order-placement), and tests check that order endpoints are unreachable. Rotate a compromised key with `npx wrangler secret put MCP_AUTH_TOKEN` and update authorized clients. Never give clients the Flex token or OAuth keys.

Cloudflare processes your financial data. Normalized statements expire from KV after one hour. Diagnostic timestamps and error codes are retained for 30 days. Durable Object storage holds the Web API live session token until it expires, at most 24 hours, plus pause and diagnostic state; Web API results are only cached in memory for seconds to minutes. The Worker avoids logging secrets, raw XML and amounts. Keep request tracing disabled because IBKR requires credentials in request URLs.

Your AI provider receives the tool results you request. Review its privacy and retention policies before connecting. Keep real exports outside this repository, including when opening issues.

Historical availability depends on IBKR retention. Unclassified transfers make the external-flow net unavailable. Unlinked withholding is displayed separately. Reconcile activity summaries with official brokerage statements and tax documents.

## License

[MIT](LICENSE)

## Disclaimer

This independent open-source project is not affiliated with or endorsed by Interactive Brokers. It provides information only and does not constitute financial, investment, or tax advice.
