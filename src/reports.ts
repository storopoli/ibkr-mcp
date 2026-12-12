import { D, baseRow, convert, currencies, sum, type Income, type Tax } from "./statements.ts";
import { FlexError, mismatch, type Range } from "./schema.ts";
import { halves, span, type Period } from "./periods.ts";
import type { Store } from "./cache.ts";

type Event = Income["events"][number];
const funding = new Set(["deposits & withdrawals", "deposits/withdrawals"]);
const received = ["broker interest received", "bond interest received"];
const paid = ["broker interest paid", "bond interest paid"];
const dividends = "dividends",
  substitute = "payment in lieu of dividends",
  withheld = "withholding tax";
const taxes = [withheld, "871(m) withholding"];
const payment = [...received, ...paid];
const known = new Set([
  ...payment,
  ...taxes,
  dividends,
  substitute,
  ...funding,
  "other fees",
  "commission adjustments",
]);
function baseAmount(e: Event, rates: Tax["rates"] = {}) {
  return convert(e.amount, e.rate ?? rates[e.date + ":" + e.currency] ?? null);
}

export function interest(i: Income, p: Period, warnings: Set<string>) {
  const events = i.events.filter((e) => [...payment, dividends, substitute, withheld].includes(e.type));
  const links = new Map<string, string[]>();
  const link = (e: Event) => e.currency + ":" + e.trade_id;
  for (const e of events)
    if (e.trade_id && e.type !== withheld) {
      const key = link(e);
      links.set(key, [...(links.get(key) ?? []), e.type]);
    }
  function line(currency: string, base = false) {
    const a = base ? baseRow(i.accruals, currency) : i.accruals.find((a) => a.currency === currency);
    const rows = base ? events : events.filter((e) => e.currency === currency);
    const amounts = (types: string[]) =>
      sum(rows.filter((e) => types.includes(e.type)).map((e) => (base ? baseAmount(e) : e.amount)));
    const income = amounts(received),
      debits = amounts(paid);
    const interestTax: string[] = [],
      unallocated: string[] = [];
    for (const e of rows)
      if (e.type === withheld) {
        const linked = links.get(link(e));
        const amount = base ? baseAmount(e) : e.amount;
        if (!e.trade_id || linked?.length !== 1) unallocated.push(amount);
        else if (payment.includes(linked[0])) interestTax.push(amount);
      }
    if (unallocated.length) warnings.add("WITHHOLDING_UNALLOCATED");
    return {
      currency,
      opening: a?.opening ?? null,
      accrued: a?.accrued ?? null,
      reversal: a?.reversal ?? null,
      closing: a?.closing ?? null,
      received: income,
      paid: debits,
      net_paid_interest: sum([income, debits]),
      withholding_tax: unallocated.length ? null : sum(interestTax),
      unallocated_withholding: sum(unallocated),
    };
  }
  return {
    ...p,
    currency: i.currency,
    base: line(i.currency, true),
    by_currency: currencies(
      i.accruals,
      events.filter((e) => payment.includes(e.type) || e.type === withheld),
    ).map((c) => line(c)),
  };
}

export function deposits(i: Income, p: Period, warnings: Set<string>) {
  const cash_flows = i.events
    .filter((e) => funding.has(e.type))
    .flatMap((e) => {
      const amount = new D(e.amount);
      if (amount.isZero()) {
        warnings.add("ZERO_CASH_FLOW");
        return [];
      }
      const { date, transaction_id, classification, currency } = e;
      return [
        {
          date,
          transaction_id,
          classification,
          currency,
          amount: e.amount,
          amount_base: baseAmount(e),
          kind: amount.gt(0) ? "deposit" : "withdrawal",
        },
      ];
    });
  const uncertain = cash_flows.some((f) => f.classification === "unknown");
  if (uncertain) warnings.add("CASH_FLOW_UNCLASSIFIED");
  const fx_conversions = i.fx.map((t) => {
    const pair = /^([A-Z]{3})\.([A-Z]{3})$/.exec(t.symbol);
    if (
      !pair ||
      pair[2] !== t.currency ||
      pair[1] === pair[2] ||
      !["BUY", "SELL"].includes(t.side) ||
      /cancel/i.test(t.transaction_type) ||
      new D(t.quantity).times(t.proceeds).gte(0) ||
      new D(t.price).lte(0) ||
      new D(t.quantity).gt(0) !== (t.side === "BUY")
    )
      mismatch("FX execution");
    return {
      date: t.trade_date,
      trade_id: t.trade_id,
      pair: t.symbol,
      first_currency: pair[1],
      first_amount: t.quantity,
      second_currency: pair[2],
      second_amount: t.proceeds,
      rate: t.price,
      commission: t.commission,
      commission_currency: t.commission_currency,
    };
  });
  return {
    ...p,
    currency: i.currency,
    cash_flows,
    fx_conversions,
    net_external_flow_base: uncertain
      ? null
      : sum(cash_flows.filter((f) => f.classification === "external").map((f) => f.amount_base)),
  };
}
function complete(values: (string | null)[]) {
  return values.some((v) => v === null) ? null : sum(values as string[]);
}
function summarize(t: Tax, i: Income, warnings: Set<string>) {
  if (t.currency !== i.currency) mismatch("base currency");
  if (i.events.some((e) => !known.has(e.type))) warnings.add("UNKNOWN_CASH_TYPE");
  const total = (types: string[]) =>
    sum(i.events.filter((e) => types.includes(e.type)).map((e) => baseAmount(e, t.rates)));
  return {
    currency: t.currency,
    realized: sum(t.pnl.map((r) => r.realized)),
    short: complete(t.pnl.map((r) => r.short)),
    long: complete(t.pnl.map((r) => r.long)),
    unrealized: complete(t.pnl.map((r) => r.unrealized)),
    dividends: total([dividends]),
    substitutes: total([substitute]),
    income: total(received),
    debits: total(paid),
    tax: total(taxes),
  };
}

export async function annual(store: Store, p: Period, year: number, force: boolean) {
  const parts: ReturnType<typeof summarize>[] = [];
  async function collect(r: Range): Promise<void> {
    if (span(r) <= 365 && !(await store.split(r))) {
      const before = store.sources.length;
      try {
        const t = await store.get("Tax", r, force);
        const i = await store.get("Income", r, force);
        parts.push(summarize(t, i, store.warnings));
        return;
      } catch (e) {
        if (!(e instanceof FlexError) || e.detail.code !== "REPORT_TOO_LARGE" || span(r) === 1) throw e;
        store.sources.length = before;
        await store.split(r, true);
      }
    }
    for (const half of halves(r)) await collect(half);
  }
  await collect({ from: p.from, to: p.to });
  const currency = parts[0].currency;
  if (parts.some((t) => t.currency !== currency)) mismatch("base currency");
  const realized_pnl = sum(parts.map((t) => t.realized));
  const realized_short_term = complete(parts.map((t) => t.short)),
    realized_long_term = complete(parts.map((t) => t.long));
  if (
    realized_short_term &&
    realized_long_term &&
    !new D(realized_pnl).eq(sum([realized_short_term, realized_long_term]))
  )
    store.warnings.add("REALIZED_BREAKDOWN_MISMATCH");
  const interest_received = sum(parts.map((t) => t.income)),
    interest_paid = sum(parts.map((t) => t.debits));
  return {
    ...p,
    year,
    currency,
    realized_pnl,
    realized_short_term,
    realized_long_term,
    unrealized_pnl_at_end: parts.at(-1)!.unrealized,
    dividends: sum(parts.map((t) => t.dividends)),
    payments_in_lieu: sum(parts.map((t) => t.substitutes)),
    interest_received,
    interest_paid,
    net_interest: sum([interest_received, interest_paid]),
    withholding_tax: sum(parts.map((t) => t.tax)),
  };
}
