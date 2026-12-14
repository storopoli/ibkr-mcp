import { z } from "zod";
import { environments } from "./config.ts";

const environment = z
  .enum(environments)
  .optional()
  .describe("Credential set: paper, live or testcons. Defaults to IBKR_WEB_DEFAULT_ENV, else paper.");
const conid = z.int().min(1).max(2147483647).describe("IBKR contract ID from ibkr_contract_search.");
const limits = { d: 1000, w: 156, m: 36, y: 3 } as const;
const period = z
  .string()
  .regex(/^[1-9]\d{0,3}[dwmy]$/)
  .refine((p) => {
    const n = Number(p.slice(0, -1));
    return n <= limits[p.at(-1) as keyof typeof limits] && p !== "1d";
  }, "Use 2-1000d, 1-156w, 1-36m or 1-3y.")
  .default("1y")
  .describe("Lookback such as 30d, 6m or 1y for daily bars.");
const price = z.number().positive().max(1e7);
export const orderTypes = ["MKT", "LMT", "STP", "STOP_LIMIT"] as const;

export const webInputs = {
  ibkr_web_status: z.strictObject({
    verify: z
      .boolean()
      .default(false)
      .describe("Obtain or reuse a live session token and ping IBKR. Without this, IBKR is not contacted."),
    environment,
  }),
  ibkr_account_summary: z.strictObject({ environment }),
  ibkr_live_positions: z.strictObject({ environment }),
  ibkr_cash_balances: z.strictObject({ environment }),
  ibkr_live_orders: z.strictObject({ environment }),
  ibkr_recent_trades: z.strictObject({
    days: z.int().min(1).max(7).default(1).describe("Executions from the last 1-7 days."),
    environment,
  }),
  ibkr_contract_search: z.strictObject({
    symbol: z
      .string()
      .regex(/^[A-Z]{1,8}(?:[ .][A-Z]{1,2})?$/)
      .describe("US stock or ETF ticker, for example VTI or BRK.B."),
    environment,
  }),
  ibkr_quote: z.strictObject({ conids: z.array(conid).min(1).max(20), environment }),
  ibkr_price_history: z.strictObject({
    conid,
    period,
    outside_rth: z.boolean().default(false).describe("Include pre- and post-market trading."),
    environment,
  }),
  ibkr_order_preview: z
    .strictObject({
      conid,
      side: z.enum(["BUY", "SELL"]),
      quantity: z
        .number()
        .positive()
        .max(1e6)
        .describe("Shares; fractions only if the account supports them."),
      order_type: z.enum(orderTypes).default("LMT"),
      limit_price: price.optional().describe("Required for LMT and STOP_LIMIT."),
      stop_price: price.optional().describe("Required for STP and STOP_LIMIT."),
      tif: z.enum(["DAY", "GTC"]).default("DAY"),
      outside_rth: z.boolean().default(false),
      environment,
    })
    .superRefine((o, ctx) => {
      const needsLimit = o.order_type === "LMT" || o.order_type === "STOP_LIMIT";
      const needsStop = o.order_type === "STP" || o.order_type === "STOP_LIMIT";
      if (needsLimit !== (o.limit_price !== undefined))
        ctx.addIssue({
          code: "custom",
          path: ["limit_price"],
          message: needsLimit ? "Required" : "Not allowed",
        });
      if (needsStop !== (o.stop_price !== undefined))
        ctx.addIssue({
          code: "custom",
          path: ["stop_price"],
          message: needsStop ? "Required" : "Not allowed",
        });
    }),
  ibkr_web_logout: z.strictObject({ environment }),
};
export type WebTool = keyof typeof webInputs;
export type WebArgs = { [K in WebTool]: z.infer<(typeof webInputs)[K]> };

const str = z.string().min(1);
const text = z.string().nullable();
const num = z.number().nullable();
const instant = z.iso.datetime().nullable();
const fieldState = z.enum(["ok", "missing", "invalid"]);
export const webError = z.strictObject({
  code: str,
  message: str,
  retryable: z.boolean(),
  http_status: z.int().optional(),
  retry_after_s: z.int().nonnegative().optional(),
  action: str.optional(),
});
const account = z.strictObject({
  id: str,
  currency: text,
  type: text,
  trading_type: text,
  title: text,
});
const presence = z.strictObject({ configured: z.boolean(), complete: z.boolean() });
const change = z.strictObject({ current: text, change: text, after: text }).nullable();
export const quote = z.strictObject({
  conid,
  symbol: text,
  last: num,
  last_is_prior_close: z.boolean(),
  bid: num,
  ask: num,
  bid_size: num,
  ask_size: num,
  open: num,
  high: num,
  low: num,
  prior_close: num,
  change: num,
  change_pct: num,
  volume: num,
  availability: text,
  updated_at: instant,
});
const ledger = z.strictObject({
  currency: str,
  cash_balance: num,
  settled_cash: num,
  net_liquidation: num,
  stock_market_value: num,
  unrealized_pnl: num,
  realized_pnl: num,
  interest: num,
  dividends: num,
  exchange_rate: num,
  as_of: instant,
});
export const proposedOrder = z.strictObject({
  acctId: str,
  conid,
  secType: str,
  orderType: z.enum(orderTypes),
  side: z.enum(["BUY", "SELL"]),
  quantity: z.number().positive(),
  tif: z.enum(["DAY", "GTC"]),
  outsideRTH: z.boolean(),
  price: z.number().positive().optional(),
  auxPrice: z.number().positive().optional(),
});

export const webOutputs = {
  ibkr_web_status: z.strictObject({
    environment: z.enum(environments),
    default_environment: z.enum(environments),
    environments: z.strictObject({ paper: presence, live: presence, testcons: presence }),
    config: z.strictObject({
      consumer_key: fieldState,
      access_token: fieldState,
      access_token_secret: fieldState,
      signature_key: fieldState,
      encryption_key: fieldState,
      dh_param: fieldState,
      account_pin: z.enum(["unset", "set", "invalid"]),
      realm: z.enum(["limited_poa", "test_realm"]).nullable(),
      problems: z.string().array(),
    }),
    consumer_key_activated: z.enum(["unknown", "no", "yes"]),
    live_session_token: z.strictObject({
      state: z.enum(["none", "valid", "expired"]),
      obtained_at: instant,
      expires_at: instant,
    }),
    brokerage_session: z.strictObject({
      authenticated: z.boolean(),
      checked_at: instant,
      inits_today: z.int().nonnegative(),
      keepalive_scheduled: z.boolean(),
    }),
    paused_until: instant,
    pause_reason: text,
    last_error: z
      .strictObject({ at: z.iso.datetime(), code: str, http_status: z.int().nullable() })
      .nullable(),
    last_success_at: instant,
    verification: z
      .strictObject({
        ok: z.boolean(),
        brokerage_authenticated: z.boolean().nullable(),
        error: webError.nullable(),
      })
      .nullable(),
    diagnosis: str,
  }),
  ibkr_account_summary: z.strictObject({
    account,
    values: z.record(z.string(), z.strictObject({ amount: num, currency: text, value: text })),
    as_of: instant,
  }),
  ibkr_live_positions: z.strictObject({
    account_id: str,
    positions: z
      .strictObject({
        conid,
        symbol: text,
        description: text,
        asset_class: text,
        currency: text,
        quantity: num,
        market_price: num,
        market_value: num,
        average_cost: num,
        average_price: num,
        unrealized_pnl: num,
        realized_pnl: num,
        listing_exchange: text,
      })
      .array(),
    truncated: z.boolean(),
  }),
  ibkr_cash_balances: z.strictObject({
    account_id: str,
    base: ledger.nullable(),
    by_currency: ledger.array(),
  }),
  ibkr_live_orders: z.strictObject({
    account_id: str,
    orders: z
      .strictObject({
        order_id: text,
        conid: conid.nullable(),
        symbol: text,
        side: text,
        order_type: text,
        status: text,
        time_in_force: text,
        total_quantity: num,
        filled_quantity: num,
        remaining_quantity: num,
        limit_price: num,
        stop_price: num,
        average_price: num,
        description: text,
        order_ref: text,
        last_execution_at: instant,
      })
      .array(),
  }),
  ibkr_recent_trades: z.strictObject({
    account_id: str,
    days: z.int(),
    trades: z
      .strictObject({
        execution_id: text,
        conid: conid.nullable(),
        symbol: text,
        side: text,
        quantity: num,
        price: num,
        commission: num,
        net_amount: num,
        exchange: text,
        sec_type: text,
        description: text,
        order_ref: text,
        traded_at: instant,
      })
      .array(),
  }),
  ibkr_contract_search: z.strictObject({
    symbol: str,
    matches: z.strictObject({ conid, name: text, asset_class: text, exchange: text }).array(),
  }),
  ibkr_quote: z.strictObject({ quotes: quote.array(), complete: z.boolean() }),
  ibkr_price_history: z.strictObject({
    conid,
    symbol: text,
    name: text,
    period: str,
    bar: z.literal("1d"),
    outside_rth: z.boolean(),
    market_data_availability: text,
    bars: z
      .strictObject({
        date: str,
        time: z.iso.datetime(),
        open: num,
        high: num,
        low: num,
        close: num,
        volume: num,
      })
      .array(),
  }),
  ibkr_order_preview: z.strictObject({
    submitted: z.literal(false),
    account_id: str,
    proposed_order: z.strictObject({
      method: z.literal("POST"),
      path: str,
      body: z.strictObject({ orders: proposedOrder.array().length(1) }),
      note: str,
    }),
    quote: quote.nullable(),
    preview: z
      .strictObject({
        amount: text,
        commission: text,
        total: text,
        equity: change,
        initial_margin: change,
        maintenance_margin: change,
        position: change,
        warning: text,
        error: text,
      })
      .nullable(),
    confirmation_messages: z.string().array(),
  }),
  ibkr_web_logout: z.strictObject({ logged_out: z.boolean() }),
};

export function webEnvelope(data: z.ZodType) {
  return z
    .strictObject({
      ok: z.boolean(),
      environment: z.enum(environments).optional(),
      data: data.optional(),
      warnings: z.string().array().optional(),
      error: webError.optional(),
    })
    .superRefine((r, ctx) => {
      const valid = r.ok
        ? r.data !== undefined && r.warnings !== undefined && !r.error
        : r.error && r.data === undefined && r.warnings === undefined;
      if (!valid) ctx.addIssue({ code: "custom", message: "Invalid response envelope" });
    });
}
export type WebResult =
  | { ok: true; environment: string; data: unknown; warnings: string[] }
  | { ok: false; environment?: string; error: z.infer<typeof webError> };
