import { z } from "zod";
import {
  defaultEnvironment,
  environments,
  fields,
  secretName,
  secretValue,
  type SecretSource,
} from "./config.ts";
import { WebError } from "./errors.ts";
import {
  webInputs,
  webOutputs,
  type proposedOrder,
  type WebArgs,
  type WebResult,
  type WebTool,
} from "./schema.ts";
import type { Session } from "./session.ts";

export const webDescriptions: Record<WebTool, string> = {
  ibkr_web_status:
    "IBKR Web API OAuth diagnostics: which secrets are configured and valid, live session token and brokerage session state, pauses after IBKR errors (including 'consumer key not yet activated'). Set verify=true to test the token against IBKR.",
  ibkr_account_summary:
    "Live account summary from the IBKR Web API: net liquidation, cash, buying power, margin values.",
  ibkr_live_positions:
    "Live positions with market price, market value, average cost and P&L from the IBKR Web API.",
  ibkr_cash_balances: "Live cash ledger by currency and in base currency from the IBKR Web API.",
  ibkr_live_orders: "Today's live and recently completed orders from the IBKR Web API. Read-only.",
  ibkr_recent_trades: "Executions from the last 1-7 days from the IBKR Web API.",
  ibkr_contract_search: "Find IBKR contract IDs (conids) for a US-listed stock or ETF ticker.",
  ibkr_quote:
    "Market data snapshot (last, bid, ask, volume, prior close) for up to 20 US stock or ETF conids.",
  ibkr_price_history: "Daily OHLCV bars for one US stock or ETF conid.",
  ibkr_order_preview:
    "What-if preview of a stock or ETF order: commission, margin and equity impact. Never submits. Returns a proposed order payload for the account owner to review and submit manually.",
  ibkr_web_logout:
    "Close the IBKR Web API brokerage session and discard the cached live session token. Does not affect orders.",
};

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const text = (v: unknown) =>
  typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null;
export function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v
    .replace(/,/g, "")
    .replace(/^[CH](?=-?\d)/, "")
    .trim();
  return /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s) ? Number(s) : null;
}
const int = (v: unknown) => {
  const n = num(v);
  return n !== null && Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
};
const iso = (ms: unknown) => (typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : null);
const nyDate = (ms: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(ms);

type Account = z.infer<(typeof webOutputs)["ibkr_account_summary"]>["account"];
function pick(ids: string[], pinned: string | null, kind: string) {
  if (pinned) {
    if (ids.includes(pinned)) return pinned;
    throw new WebError(
      "ACCOUNT_NOT_FOUND",
      `The pinned account is not available to these ${kind} credentials.`,
      {
        action: "Check the *_WEB_ACCOUNT_ID secret for this environment.",
      },
    );
  }
  if (ids.length === 1) return ids[0]!;
  throw new WebError(
    ids.length ? "ACCOUNT_AMBIGUOUS" : "ACCOUNT_NOT_FOUND",
    ids.length ? `These credentials can access ${ids.length} accounts.` : "IBKR returned no accounts.",
    { action: "Set IBKR_WEB_ACCOUNT_ID (or IBKR_LIVE_WEB_ACCOUNT_ID) to the account to use." },
  );
}
async function portfolioAccount(session: Session): Promise<Account> {
  const creds = await session.credentials();
  const list = await session.request({ method: "GET", path: "/portfolio/accounts" }, { memoMs: 15 * 60_000 });
  const accounts = (Array.isArray(list) ? list : []).map(record).filter((a) => typeof a.id === "string");
  const id = pick(
    accounts.map((a) => a.id as string),
    creds.accountId,
    "portfolio",
  );
  const a = accounts.find((x) => x.id === id)!;
  return {
    id,
    currency: text(a.currency),
    type: text(a.type),
    trading_type: text(a.tradingType),
    title: text(a.accountTitle) ?? text(a.desc),
  };
}
async function brokerageAccount(session: Session) {
  const creds = await session.credentials();
  await session.brokerage();
  await session.touch(true);
  return pick(await session.accounts(), creds.accountId, "brokerage");
}

const SNAPSHOT_FIELDS = [
  "31",
  "55",
  "70",
  "71",
  "82",
  "83",
  "84",
  "85",
  "86",
  "88",
  "6509",
  "7295",
  "7741",
  "7762",
];
async function quotes(session: Session, conids: number[]) {
  const query = { conids: conids.join(","), fields: SNAPSHOT_FIELDS.join(",") };
  const load = async () => {
    const rows = await session.request({ method: "GET", path: "/iserver/marketdata/snapshot", query });
    return new Map((Array.isArray(rows) ? rows : []).map(record).map((r) => [int(r.conid), r] as const));
  };
  const ready = (r?: Record<string, unknown>) => !!r && ("31" in r || "84" in r || "86" in r || "7741" in r);
  let rows = await load();
  // The first snapshot for a contract is a pre-flight that usually returns no fields.
  if (!conids.every((c) => ready(rows.get(c)))) {
    await session.wait(1500);
    rows = await load();
  }
  const list = conids.map((conid) => {
    const r = rows.get(conid) ?? {};
    const last = typeof r["31"] === "string" ? r["31"] : null;
    return {
      conid,
      symbol: text(r["55"]),
      last: num(r["31"]),
      last_is_prior_close: !!last && last.startsWith("C"),
      bid: num(r["84"]),
      ask: num(r["86"]),
      bid_size: num(r["88"]),
      ask_size: num(r["85"]),
      open: num(r["7295"]),
      high: num(r["70"]),
      low: num(r["71"]),
      prior_close: num(r["7741"]),
      change: num(r["82"]),
      change_pct: num(r["83"]),
      volume: num(r["7762"]),
      availability: text(r["6509"]),
      updated_at: iso(r._updated),
    };
  });
  return { quotes: list, complete: conids.every((c) => ready(rows.get(c))) };
}
function previewChange(v: unknown) {
  const r = record(v);
  return Object.keys(r).length
    ? { current: text(r.current), change: text(r.change), after: text(r.after) }
    : null;
}

async function project<K extends WebTool>(session: Session, tool: K, args: WebArgs[K], env: SecretSource) {
  const a = args as Record<string, unknown>;
  switch (tool) {
    case "ibkr_web_status": {
      const status = await session.status(a.verify === true);
      return {
        ...status,
        default_environment: defaultEnvironment(env),
        environments: Object.fromEntries(
          environments.map((e) => {
            const present = fields.filter((f) => secretValue(env, secretName(e, f)) !== null);
            return [e, { configured: present.length > 0, complete: present.length === fields.length }];
          }),
        ),
      };
    }
    case "ibkr_account_summary": {
      const account = await portfolioAccount(session);
      const raw = record(await session.request({ method: "GET", path: `/portfolio/${account.id}/summary` }));
      const values: Record<string, { amount: number | null; currency: string | null; value: string | null }> =
        {};
      let latest = 0;
      for (const [key, v] of Object.entries(raw)) {
        const r = record(v);
        if (r.isNull === true) continue;
        values[key] = { amount: num(r.amount), currency: text(r.currency), value: text(r.value) };
        if (typeof r.timestamp === "number") latest = Math.max(latest, r.timestamp);
      }
      return { account, values, as_of: iso(latest) };
    }
    case "ibkr_live_positions": {
      const account = await portfolioAccount(session);
      const positions = [];
      let truncated = true;
      for (let page = 0; page < 10; page++) {
        const rows = await session.request({
          method: "GET",
          path: `/portfolio/${account.id}/positions/${page}`,
        });
        const list = (Array.isArray(rows) ? rows : []).map(record);
        for (const p of list) {
          const conid = int(p.conid);
          if (!conid) continue;
          positions.push({
            conid,
            symbol: text(p.ticker) ?? text(p.contractDesc),
            description: text(p.contractDesc),
            asset_class: text(p.assetClass),
            currency: text(p.currency),
            quantity: num(p.position),
            market_price: num(p.mktPrice),
            market_value: num(p.mktValue),
            average_cost: num(p.avgCost),
            average_price: num(p.avgPrice),
            unrealized_pnl: num(p.unrealizedPnl),
            realized_pnl: num(p.realizedPnl),
            listing_exchange: text(p.listingExchange),
          });
        }
        if (list.length < 100) {
          truncated = false;
          break;
        }
      }
      return { account_id: account.id, positions, truncated };
    }
    case "ibkr_cash_balances": {
      const account = await portfolioAccount(session);
      const raw = record(await session.request({ method: "GET", path: `/portfolio/${account.id}/ledger` }));
      const lines = Object.entries(raw).map(([key, v]) => {
        const r = record(v);
        return {
          currency: key,
          cash_balance: num(r.cashbalance),
          settled_cash: num(r.settledcash),
          net_liquidation: num(r.netliquidationvalue),
          stock_market_value: num(r.stockmarketvalue),
          unrealized_pnl: num(r.unrealizedpnl),
          realized_pnl: num(r.realizedpnl),
          interest: num(r.interest),
          dividends: num(r.dividends),
          exchange_rate: num(r.exchangerate),
          as_of: typeof r.timestamp === "number" ? iso(r.timestamp * (r.timestamp < 1e12 ? 1000 : 1)) : null,
        };
      });
      return {
        account_id: account.id,
        base: lines.find((l) => l.currency === "BASE") ?? null,
        by_currency: lines.filter((l) => l.currency !== "BASE"),
      };
    }
    case "ibkr_live_orders": {
      const account = await brokerageAccount(session);
      const raw = record(
        await session.request({ method: "GET", path: "/iserver/account/orders" }, { memoMs: 5000 }),
      );
      const orders = (Array.isArray(raw.orders) ? raw.orders : [])
        .map(record)
        .filter((o) => (o.acct ?? o.account) === account)
        .map((o) => ({
          order_id: text(o.orderId),
          conid: int(o.conid),
          symbol: text(o.ticker),
          side: text(o.side),
          order_type: text(o.orderType),
          status: text(o.status),
          time_in_force: text(o.timeInForce),
          total_quantity: num(o.totalSize),
          filled_quantity: num(o.filledQuantity),
          remaining_quantity: num(o.remainingQuantity),
          limit_price: num(o.price),
          stop_price: num(o.auxPrice),
          average_price: num(o.avgPrice),
          description: text(o.orderDesc),
          order_ref: text(o.order_ref),
          last_execution_at: iso(o.lastExecutionTime_r),
        }));
      return { account_id: account, orders };
    }
    case "ibkr_recent_trades": {
      const account = await brokerageAccount(session);
      const days = (a.days as number) ?? 1;
      const rows = await session.request(
        { method: "GET", path: "/iserver/account/trades", query: { days: String(days) } },
        { memoMs: 5000 },
      );
      const trades = (Array.isArray(rows) ? rows : [])
        .map(record)
        .filter((t) => (t.account ?? t.accountCode) === account)
        .map((t) => ({
          execution_id: text(t.execution_id),
          conid: int(t.conid),
          symbol: text(t.symbol),
          side: text(t.side),
          quantity: num(t.size),
          price: num(t.price),
          commission: num(t.commission),
          net_amount: num(t.net_amount),
          exchange: text(t.exchange),
          sec_type: text(t.sec_type),
          description: text(t.order_description),
          order_ref: text(t.order_ref),
          traded_at: iso(t.trade_time_r),
        }));
      return { account_id: account, days, trades };
    }
    case "ibkr_contract_search": {
      const symbol = (a.symbol as string).replace(".", " ");
      const raw = record(
        await session.request(
          { method: "GET", path: "/trsrv/stocks", query: { symbols: symbol } },
          { memoMs: 3600_000 },
        ),
      );
      const matches = [];
      for (const entry of (Array.isArray(raw[symbol]) ? raw[symbol] : []).map(record)) {
        if (entry.assetClass !== "STK") continue;
        for (const c of (Array.isArray(entry.contracts) ? entry.contracts : []).map(record)) {
          const conid = int(c.conid);
          if (c.isUS === true && conid)
            matches.push({
              conid,
              name: text(entry.name),
              asset_class: text(entry.assetClass),
              exchange: text(c.exchange),
            });
        }
      }
      return { symbol: a.symbol as string, matches };
    }
    case "ibkr_quote": {
      await brokerageAccount(session);
      return quotes(session, a.conids as number[]);
    }
    case "ibkr_price_history": {
      await brokerageAccount(session);
      const conid = a.conid as number;
      const raw = record(
        await session.request({
          method: "GET",
          path: "/iserver/marketdata/history",
          query: {
            conid: String(conid),
            period: a.period as string,
            bar: "1d",
            outsideRth: String(a.outside_rth),
          },
        }),
      );
      const bars = (Array.isArray(raw.data) ? raw.data : [])
        .map(record)
        .filter((b) => typeof b.t === "number")
        .map((b) => ({
          date: nyDate(b.t as number),
          time: new Date(b.t as number).toISOString(),
          open: num(b.o),
          high: num(b.h),
          low: num(b.l),
          close: num(b.c),
          volume: num(b.v),
        }));
      return {
        conid,
        symbol: text(raw.symbol),
        name: text(raw.text),
        period: a.period as string,
        bar: "1d" as const,
        outside_rth: a.outside_rth as boolean,
        market_data_availability: text(raw.mdAvailability),
        bars,
      };
    }
    case "ibkr_order_preview": {
      const account = await brokerageAccount(session);
      const o = args as WebArgs["ibkr_order_preview"];
      const order: z.infer<typeof proposedOrder> = {
        acctId: account,
        conid: o.conid,
        secType: `${o.conid}:STK`,
        orderType: o.order_type,
        side: o.side,
        quantity: o.quantity,
        tif: o.tif,
        outsideRTH: o.outside_rth,
      };
      if (o.order_type === "LMT" || o.order_type === "STOP_LIMIT") order.price = o.limit_price;
      if (o.order_type === "STP") order.price = o.stop_price;
      if (o.order_type === "STOP_LIMIT") order.auxPrice = o.stop_price;
      const quote = (await quotes(session, [o.conid])).quotes[0] ?? null;
      const raw = await session.request({
        method: "POST",
        path: `/iserver/account/${account}/orders/whatif`,
        body: { orders: [order] },
      });
      const messages = (Array.isArray(raw) ? raw : [])
        .map(record)
        .flatMap((m) => (Array.isArray(m.message) ? m.message : [m.message]))
        .filter((m): m is string => typeof m === "string");
      const r = record(raw);
      const amount = record(r.amount);
      return {
        submitted: false as const,
        account_id: account,
        proposed_order: {
          method: "POST" as const,
          path: `/v1/api/iserver/account/${account}/orders`,
          body: { orders: [order] },
          note: "Not submitted. This server cannot place, modify or cancel orders. Review the preview and place the order yourself in TWS, Client Portal or IBKR Mobile.",
        },
        quote,
        preview: Array.isArray(raw)
          ? null
          : {
              amount: text(amount.amount),
              commission: text(amount.commission),
              total: text(amount.total),
              equity: previewChange(r.equity),
              initial_margin: previewChange(r.initial),
              maintenance_margin: previewChange(r.maintenance),
              position: previewChange(r.position),
              warning: text(r.warn),
              error: text(r.error),
            },
        confirmation_messages: messages,
      };
    }
    case "ibkr_web_logout":
      return session.logout();
  }
  throw new WebError("UNKNOWN_TOOL", "Unknown tool.");
}

/** Runs one tool inside the session's Durable Object and returns a schema-checked envelope. */
export async function executeWeb(
  session: Session,
  tool: WebTool,
  args: unknown,
  env: SecretSource,
): Promise<WebResult> {
  try {
    const parsed = webInputs[tool].safeParse(args ?? {});
    if (!parsed.success) throw new WebError("INVALID_ARGUMENTS", "Invalid tool arguments.");
    const data = webOutputs[tool].parse(await project(session, tool, parsed.data as WebArgs[WebTool], env));
    const warnings: string[] = [];
    if (tool === "ibkr_quote" && !(data as { complete: boolean }).complete)
      warnings.push(
        "Some quotes are incomplete; IBKR may still be warming up the market data stream. Retry shortly.",
      );
    if (tool === "ibkr_live_positions" && (data as { truncated: boolean }).truncated)
      warnings.push("More than 1000 positions; the list is truncated.");
    return { ok: true, environment: session.environment, data, warnings };
  } catch (e) {
    return {
      ok: false,
      environment: session.environment,
      error:
        e instanceof WebError
          ? e.detail
          : {
              code: "INTERNAL_ERROR",
              message: "The IBKR Web API result could not be processed.",
              retryable: false,
            },
    };
  }
}
