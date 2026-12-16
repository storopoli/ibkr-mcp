import { z } from "zod";

export const kinds = ["Snapshot", "Income", "Tax"] as const;
export type Kind = (typeof kinds)[number];
const kind = z.enum(kinds);
const day = z.iso.date();
const range = { from: day, to: day };
export type Range = { from: string; to: string };
const refresh = {
  force_refresh: z.boolean().default(false).describe("Bypass the one-hour statement cache."),
};
const snapshot = z.strictObject(refresh);
const dated = z.strictObject({ ...range, ...refresh });
export const inputs = {
  get_nlv: snapshot,
  get_positions: snapshot,
  get_cash: snapshot,
  get_interest: z.strictObject({
    month: z
      .string()
      .regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/)
      .optional(),
    from: day.optional(),
    to: day.optional(),
    ...refresh,
  }),
  get_trades: dated,
  get_deposits: dated,
  get_tax_year: z.strictObject({ year: z.int().min(1000).max(9999), ...refresh }),
  get_status: z.strictObject({}),
};
export type Tool = keyof typeof inputs;
export const decimal = z.string().regex(/^-?\d+(?:\.\d+)?$/);
const d = decimal,
  opt = d.nullable(),
  str = z.string().min(1),
  ccy = z.string().regex(/^[A-Z]{3}$/);
const instant = z.iso.datetime(),
  count = z.int().nonnegative();
export const source = z.strictObject({
  query: kind,
  ...range,
  statement_date: day,
  statement_generated_at: str.nullable(),
  fetched_at: instant,
  cache_hit: z.boolean(),
  cache_age_s: count,
});
export type Source = z.infer<typeof source>;
export const errorSchema = z.strictObject({
  code: str,
  message: str,
  retryable: z.boolean(),
  ibkr_code: z.int().optional(),
  query: kind.optional(),
  retry_after_s: count.optional(),
  action: str.optional(),
  requested: z.strictObject(range).optional(),
  returned: z.strictObject(range).optional(),
});
export type Failure = z.infer<typeof errorSchema>;
export class FlexError extends Error {
  detail: Failure;
  constructor(code: string, message: string, details: Partial<Failure> = {}) {
    super(message);
    this.detail = { code, message, retryable: false, ...details };
  }
}
export function mismatch(field: string): never {
  throw new FlexError(
    "SCHEMA_MISMATCH",
    "Check the Flex query XML settings and required field or section: " + field,
  );
}
export function retryable(code: string, message: string, details: Partial<Failure> = {}): never {
  throw new FlexError(code, message, { retryable: true, retry_after_s: 30, ...details });
}

const period = { ...range, partial: z.boolean(), currency: ccy };
const asOf = { statement_date: day, currency: ccy };
const instrument = { symbol: str, asset_class: str, currency: ccy, quantity: d };
export const position = z.strictObject({
  ...instrument,
  conid: str,
  multiplier: opt,
  cost_basis: opt,
  cost_basis_price: opt,
  mark_price: opt,
  market_value: d,
  unrealized_pnl: opt,
  market_value_base: d,
  allocation_pct: opt,
});
const balance = z.strictObject({
  currency: ccy,
  cash: opt,
  settled: opt,
  unsettled: opt,
  accrued_interest: opt,
});
const interestLine = z.strictObject({
  currency: ccy,
  opening: opt,
  accrued: opt,
  reversal: opt,
  closing: opt,
  received: d,
  paid: d,
  net_paid_interest: d,
  withholding_tax: opt,
  unallocated_withholding: d,
});
const commission = { commission: opt, commission_currency: ccy.nullable() };
export const trade = z.strictObject({
  ...instrument,
  ...commission,
  trade_id: str,
  trade_date: day,
  transaction_type: str,
  original_trade_id: str.nullable(),
  conid: str.nullable(),
  side: str,
  price: d,
  multiplier: opt,
  proceeds: d,
  taxes: opt,
  net_cash: opt,
  cost_basis: opt,
  realized_pnl: opt,
  open_close: str.nullable(),
  fx_rate_to_base: opt,
});
export const classification = z.enum(["external", "internal", "unknown"]);
const flow = z.strictObject({
  date: day,
  transaction_id: str.nullable(),
  kind: z.enum(["deposit", "withdrawal"]),
  classification,
  amount: d,
  currency: ccy,
  amount_base: d,
});
const fx = z.strictObject({
  ...commission,
  date: day,
  trade_id: str,
  pair: str,
  first_currency: ccy,
  first_amount: d,
  second_currency: ccy,
  second_amount: d,
  rate: d,
});
export const lastError = z.strictObject({ at: instant, code: str, ibkr_code: z.int().nullable() });
const queryStatus = z.strictObject({
  last_success_at: instant.nullable(),
  statement_date: day.nullable(),
  window: z.strictObject(range).nullable(),
  cache_age_s: count.nullable(),
  cached: z.boolean(),
  last_error: lastError.nullable(),
});
export const outputs = {
  get_nlv: z.strictObject({
    ...asOf,
    nlv: d,
    cash: d,
    positions_value: d,
    interest_accruals: opt,
    dividend_accruals: opt,
  }),
  get_positions: z.strictObject({ ...asOf, positions: position.array() }),
  get_cash: z.strictObject({ statement_date: day, base: balance, by_currency: balance.array() }),
  get_interest: z.strictObject({ ...period, base: interestLine, by_currency: interestLine.array() }),
  get_trades: z.strictObject({ ...period, trades: trade.array() }),
  get_deposits: z.strictObject({
    ...period,
    cash_flows: flow.array(),
    fx_conversions: fx.array(),
    net_external_flow_base: opt,
  }),
  get_tax_year: z.strictObject({
    ...period,
    year: z.int(),
    realized_pnl: d,
    realized_short_term: opt,
    realized_long_term: opt,
    unrealized_pnl_at_end: opt,
    dividends: d,
    payments_in_lieu: d,
    interest_received: d,
    interest_paid: d,
    net_interest: d,
    withholding_tax: d,
  }),
  get_status: z.strictObject({
    queries: z.strictObject({ Snapshot: queryStatus, Income: queryStatus, Tax: queryStatus }),
    token_health: z.enum(["unknown", "last_ok", "expired", "invalid"]),
    token_checked_at: instant.nullable(),
    last_success_at: instant.nullable(),
  }),
};
export function envelope(data: z.ZodType) {
  return z
    .strictObject({
      ok: z.boolean(),
      data: data.optional(),
      sources: source.array().optional(),
      warnings: str.array().optional(),
      error: errorSchema.optional(),
    })
    .superRefine((r, ctx) => {
      const valid = r.ok
        ? r.data !== undefined && r.sources && r.warnings && !r.error
        : r.error && r.data === undefined && !r.sources && !r.warnings;
      if (!valid) ctx.addIssue({ code: "custom", message: "Invalid response envelope" });
    });
}
