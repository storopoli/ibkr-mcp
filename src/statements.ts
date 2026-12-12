import { z } from "zod";
import Decimal from "decimal.js-light";
import { classification, decimal, outputs, trade, FlexError } from "./schema.ts";

export const D = Decimal.clone({ precision: 34, rounding: Decimal.ROUND_HALF_UP });
export function sum(numbers: string[]) {
  return numbers.reduce((a, b) => a.plus(b), new D(0)).toFixed();
}
export function convert(amount: string, rate: string | null) {
  if (!rate || !new D(rate).gt(0))
    throw new FlexError("MISSING_FX_RATE", "No positive conversion rate for this currency and date.");
  return new D(amount).times(rate).toFixed();
}

const currency = z.string().regex(/^[A-Z]{3}$/);
const opt = decimal.nullable();
const accrual = z.strictObject({
  currency: z.union([currency, z.literal("BASE_SUMMARY")]),
  opening: opt,
  accrued: opt,
  reversal: opt,
  closing: opt,
});
const event = z.strictObject({
  date: z.iso.date(),
  type: z.string(),
  amount: decimal,
  currency,
  rate: opt,
  classification,
  transaction_id: z.string().nullable(),
  trade_id: z.string().nullable(),
});
const pnl = z.strictObject({ realized: decimal, short: opt, long: opt, unrealized: opt });
export const statements = {
  Snapshot: z.strictObject({
    nlv: outputs.get_nlv,
    positions: outputs.get_positions,
    cash: outputs.get_cash,
  }),
  Income: z.strictObject({ currency, accruals: accrual.array(), events: event.array(), fx: trade.array() }),
  Tax: z.strictObject({
    currency,
    trades: trade.array(),
    pnl: pnl.array(),
    rates: z.record(z.string(), decimal),
  }),
};
export type Income = z.infer<typeof statements.Income>;
export type Tax = z.infer<typeof statements.Tax>;
export type Snapshot = z.infer<typeof statements.Snapshot>;
export function baseRow<T extends { currency: string }>(rows: T[], currency: string) {
  return (
    rows.find((r) => r.currency === "BASE_SUMMARY") ??
    (rows.length === 1 && rows[0].currency === currency ? rows[0] : undefined)
  );
}
export function currencies(...groups: { currency: string }[][]) {
  return [...new Set(groups.flat().map((r) => r.currency))].filter((c) => c !== "BASE_SUMMARY").sort();
}
