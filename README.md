# IBKR Flex MCP

A read-only [Model Context Protocol](https://modelcontextprotocol.io/) server for Interactive Brokers, powered by the [IBKR Flex Web Service](https://www.interactivebrokers.com/docs/web-api/flex-web-service/introduction) and Cloudflare Workers.

Connect your AI assistant to your brokerage account to explore portfolio holdings, cash balances, investment income, trading activity, and tax-year summaries. Deploy it to your own Cloudflare account and keep your brokerage credentials out of your MCP client.

## Features

- **Read-only** — No trading, order placement, or money transfers.
- **Self-hosted** — One serverless Worker and one KV namespace per account.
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

## Available tools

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
    D -->|Structured JSON and text| A
```

The Worker uses TypeScript, the official MCP SDK, Zod, fast-xml-parser, and decimal.js-light. The server is stateless across HTTP requests. KV stores normalized reports and short-lived polling state.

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

The check generates Worker types, type-checks the code, runs Vitest in local workerd with synthetic reports and mocked requests, and builds the Worker in dry-run mode. No live credentials are needed. Before deployment, [check your own XML exports locally](docs/ibkr-setup.md#verify-private-exports).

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

Verify the printed origin matches `PUBLIC_ORIGIN`. The MCP endpoint is that origin plus `/mcp`. Keep the secret bundle secure and current. For code-only updates run `npx wrangler deploy`.

For an optional deployment check, provide `PUBLIC_ORIGIN` and `MCP_AUTH_TOKEN` through your local secret manager and run `npm run smoke`. This checks unauthorized access, discovery of all eight tools, and `get_status` on both MCP protocol versions without contacting IBKR. To check the actual brokerage connection, call `get_nlv` with `{"force_refresh":true}` and compare the result with your latest statement.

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

## Security and limitations

**Anyone holding your MCP bearer token can read your financial reports.** Rotate a compromised key with `npx wrangler secret put MCP_AUTH_TOKEN` and update authorized clients. Never give clients the Flex token.

Cloudflare processes your financial data. Normalized statements expire from KV after one hour. Diagnostic timestamps and error codes are retained for 30 days. The Worker avoids logging secrets, raw XML and amounts. Keep request tracing disabled because IBKR requires credentials in request URLs.

Your AI provider receives the tool results you request. Review its privacy and retention policies before connecting. Keep real exports outside this repository, including when opening issues.

Historical availability depends on IBKR retention. Unclassified transfers make the external-flow net unavailable. Unlinked withholding is displayed separately. Reconcile activity summaries with official brokerage statements and tax documents.

## License

[MIT](LICENSE)

## Disclaimer

This independent open-source project is not affiliated with or endorsed by Interactive Brokers. It provides information only and does not constitute financial, investment, or tax advice.
