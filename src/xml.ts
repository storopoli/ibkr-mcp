import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";
import { FlexError, mismatch, retryable, type Kind, type Range } from "./schema.ts";
import { D, baseRow, convert, currencies, statements, sum } from "./statements.ts";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  parseAttributeValue: false,
  parseTagValue: false,
  processEntities: true,
  htmlEntities: false,
});
export function parseXML(xml: string) {
  const text = xml.replace(/^\uFEFF/, "").trim();
  if (/<!\s*(DOCTYPE|ENTITY)/i.test(text) || XMLValidator.validate(text) !== true) mismatch("XML");
  try {
    return parser.parse(text);
  } catch {
    return mismatch("XML");
  }
}
type Row = Record<string, string>;
function val(r: Row, k: string) {
  const v = r["@" + k]?.trim();
  return v && v !== "--" ? v : null;
}
function need(r: Row, k: string) {
  return val(r, k) ?? mismatch(k);
}
function num(r: Row, k: string) {
  const v = val(r, k);
  if (!v) return null;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(v) || v.length > 80) mismatch(k);
  return new D(v.replace(/^\+/, "")).toFixed();
}
function unfinished(r: Row, k: string) {
  if (r["@" + k]?.trim() === "--")
    retryable("FLEX_INCOMPLETE", "IBKR has not finished calculating this statement. Retry.");
}
function amount(r: Row, k: string) {
  unfinished(r, k);
  return num(r, k) ?? mismatch(k);
}
function date(r: Row, k: string) {
  unfinished(r, k);
  const s = need(r, k);
  if (!/^\d{8}(?:;\d{6})?$/.test(s)) mismatch(k);
  const iso = s.slice(0, 4) + "-" + s.slice(4, 6) + "-" + s.slice(6, 8);
  return z.iso.date().safeParse(iso).success ? iso : mismatch(k);
}
function range(r: Row) {
  return { from: date(r, "fromDate"), to: date(r, "toDate") };
}
function coverage(expected: Range, actual: Range) {
  if (expected.from !== actual.from || expected.to !== actual.to)
    throw new FlexError("INCOMPLETE_RANGE", "IBKR returned different dates than requested.", {
      requested: { from: expected.from, to: expected.to },
      returned: actual,
      retryable: true,
    });
}
function detailDate(r: Row, key: string, period: Range) {
  const day = date(r, key);
  if (day < period.from || day > period.to) mismatch(key);
  return day;
}
function checkAccounts(root: unknown, statement: Row, expected: string) {
  // Only rows inside the parent statement can carry its Zero Hash account ID.
  const zeroHash = `${expected}-Z`;
  function visit(value: unknown, insideStatement: boolean) {
    if (!value || typeof value !== "object") return;
    if ("@accountId" in value) {
      const id = value["@accountId"];
      if (id !== expected && !(insideStatement && id === zeroHash))
        throw new FlexError("ACCOUNT_MISMATCH", "The report contains an unexpected account.");
    }
    for (const child of Object.values(value)) visit(child, insideStatement || value === statement);
  }
  need(statement, "accountId");
  visit(root, false);
}
type Sections = Record<string, Record<string, Row | Row[] | string> | string>;
function rows(s: Sections, container: string, name: string, optional = false): Row[] {
  const section = s[container];
  if (section == null || section === "") return section === "" || optional ? [] : mismatch(container);
  if (typeof section !== "object" || Array.isArray(section)) mismatch(container);
  const list = section[name];
  if (list == null || list === "") return optional ? [] : mismatch(name);
  const items = (Array.isArray(list) ? list : [list]).filter(
    (row): row is Row => !!row && typeof row === "object" && !Array.isArray(row),
  );
  return items.length || optional ? items : mismatch(name);
}
function currencyRows(s: Sections, section: string, period: Range, fields: string[], optional = false) {
  const kept = new Map<string, Row>();
  for (const row of rows(s, section, section + "Currency", optional)) {
    coverage(period, range(row));
    const key = need(row, "currency");
    const prev = kept.get(key);
    if (prev && fields.some((field) => val(prev, field) !== val(row, field))) mismatch(section);
    if (!prev) kept.set(key, row);
  }
  return [...kept.values()];
}
function accruals(s: Sections, period: Range) {
  return currencyRows(
    s,
    "InterestAccruals",
    period,
    ["startingAccrualBalance", "interestAccrued", "accrualReversal", "endingAccrualBalance"],
    true,
  ).map((r) => ({
    currency: need(r, "currency"),
    opening: num(r, "startingAccrualBalance"),
    accrued: num(r, "interestAccrued"),
    reversal: num(r, "accrualReversal"),
    closing: num(r, "endingAccrualBalance"),
  }));
}
function rate(r: Row, base: string) {
  if (need(r, "currency") === base) return "1";
  const value = num(r, "fxRateToBase");
  return value && new D(value).gt(0) ? value : null;
}
const navFields = ["total", "cash", "interestAccruals", "dividendAccruals"];
function sameMoney(a: Row, b: Row, fields: string[]) {
  return fields.every((field) => val(a, field) === val(b, field));
}
function navRow(s: Sections, day: string, base: string) {
  let nav = rows(s, "EquitySummaryInBase", "EquitySummaryByReportDateInBase").filter(
    (r) => date(r, "reportDate") === day,
  );
  const preferred = nav.filter((r) => {
    const code = val(r, "currency");
    return code === "BASE_SUMMARY" || code === base;
  });
  if (preferred.length) nav = preferred;
  if (nav.length > 1 && nav.every((r) => sameMoney(r, nav[0], navFields))) nav = [nav[0]];
  if (nav.length !== 1) mismatch("EquitySummaryInBase");
  return nav[0];
}
function snapshot(s: Sections, period: Range, currency: string, warnings: string[]) {
  const n = navRow(s, period.to, currency),
    total = amount(n, "total");
  const asOf = { statement_date: period.to, currency };
  if (new D(total).lte(0)) warnings.push("NONPOSITIVE_NLV");
  const positionRows = rows(s, "OpenPositions", "OpenPosition", true);
  const summary = positionRows.filter((r) => {
    if (val(r, "levelOfDetail") !== "SUMMARY") return false;
    return date(r, "reportDate") === period.to;
  });
  if (positionRows.length && !summary.length) mismatch("OpenPositions");
  if (summary.length !== positionRows.length) warnings.push("POSITION_DETAIL_IGNORED");
  const positions = summary
    .map((r) => {
      const market_value = amount(r, "positionValue"),
        market_value_base = convert(market_value, rate(r, currency));
      const allocation_pct = new D(total).gt(0)
        ? new D(market_value_base).times(100).div(total).toFixed(4)
        : null;
      const percent = num(r, "percentOfNAV");
      if (percent && allocation_pct && new D(percent).minus(allocation_pct).abs().gt("0.01"))
        warnings.push("ALLOCATION_MISMATCH");
      return {
        conid: need(r, "conid"),
        symbol: need(r, "symbol"),
        asset_class: need(r, "assetCategory"),
        currency: need(r, "currency"),
        quantity: amount(r, "position"),
        multiplier: num(r, "multiplier"),
        cost_basis: num(r, "costBasisMoney"),
        cost_basis_price: num(r, "costBasisPrice"),
        mark_price: num(r, "markPrice"),
        market_value,
        unrealized_pnl: num(r, "fifoPnlUnrealized"),
        market_value_base,
        allocation_pct,
      };
    })
    .sort(
      (a, b) =>
        new D(b.market_value_base).abs().cmp(new D(a.market_value_base).abs()) ||
        a.conid.localeCompare(b.conid),
    );
  const cash = currencyRows(s, "CashReport", period, ["endingCash", "endingSettledCash"]).map((r) => ({
    currency: need(r, "currency"),
    cash: amount(r, "endingCash"),
    settled: num(r, "endingSettledCash"),
  }));
  const interest = accruals(s, period);
  function balance(code: string, base = false) {
    const row = base ? baseRow(cash, code) : cash.find((c) => c.currency === code);
    if (base && !row) mismatch("CashReport");
    const accrued = base ? baseRow(interest, code) : interest.find((c) => c.currency === code);
    return {
      currency: code,
      cash: row?.cash ?? null,
      settled: row?.settled ?? null,
      unsettled: row?.settled ? new D(row.cash).minus(row.settled).toFixed() : null,
      accrued_interest: accrued?.closing ?? null,
    };
  }
  const by_currency = currencies(cash, interest).map((code) => balance(code));
  if (!by_currency.length) warnings.push("NO_CURRENCY_DETAIL");
  return {
    nlv: {
      ...asOf,
      nlv: total,
      cash: amount(n, "cash"),
      positions_value: sum(positions.map((p) => p.market_value_base)),
      interest_accruals: num(n, "interestAccruals"),
      dividend_accruals: num(n, "dividendAccruals"),
    },
    positions: { ...asOf, positions },
    cash: { statement_date: period.to, base: balance(currency, true), by_currency },
  };
}
function executions(s: Sections, p: Range, currency: string, onlyFX: boolean, warnings: string[]) {
  return rows(s, "Trades", "Trade")
    .filter((r) => !onlyFX || need(r, "assetCategory") === "CASH")
    .map((r) => {
      if (need(r, "levelOfDetail") !== "EXECUTION") mismatch("Trades");
      const transaction_type = need(r, "transactionType"),
        side = need(r, "buySell");
      if (/cancel|\(Ca\.\)/i.test(transaction_type + side)) warnings.push("TRADE_ADJUSTMENT");
      return {
        trade_id: need(r, "tradeID"),
        trade_date: detailDate(r, "tradeDate", p),
        transaction_type,
        original_trade_id: val(r, "origTradeID"),
        asset_class: need(r, "assetCategory"),
        conid: val(r, "conid"),
        symbol: need(r, "symbol"),
        side,
        quantity: amount(r, "quantity"),
        price: amount(r, "tradePrice"),
        multiplier: num(r, "multiplier"),
        currency: need(r, "currency"),
        proceeds: amount(r, "proceeds"),
        commission: num(r, "ibCommission"),
        commission_currency: val(r, "ibCommissionCurrency"),
        taxes: num(r, "taxes"),
        net_cash: num(r, "netCash"),
        cost_basis: num(r, "cost"),
        realized_pnl: num(r, "fifoPnlRealized"),
        open_close: val(r, "openCloseIndicator"),
        fx_rate_to_base: rate(r, currency),
      };
    })
    .sort((a, b) => a.trade_date.localeCompare(b.trade_date) || a.trade_id.localeCompare(b.trade_id));
}
function classify(description: string | null) {
  const text = description?.toUpperCase().replace(/\s+/g, " ") ?? "";
  if (/\bTRANSFER (TO|FROM) U\d+\b/.test(text)) return "internal";
  if (text === "CASH RECEIPTS / ELECTRONIC FUND TRANSFERS") return "external";
  if (/^(?:ACH|WIRE|ELECTRONIC FUND TRANSFER|BANK WIRE|CHECK) (?:DEPOSIT|WITHDRAWAL)\b/.test(text))
    return "external";
  return "unknown";
}
function income(s: Sections, p: Range, currency: string, warnings: string[]) {
  const events = rows(s, "CashTransactions", "CashTransaction")
    .map((r) => {
      if (val(r, "levelOfDetail") && val(r, "levelOfDetail") !== "DETAIL") mismatch("CashTransactions");
      return {
        date: detailDate(r, "dateTime", p),
        type: need(r, "type").toLowerCase(),
        amount: amount(r, "amount"),
        currency: need(r, "currency"),
        rate: rate(r, currency),
        classification: classify(val(r, "description")),
        transaction_id: val(r, "transactionID"),
        trade_id: val(r, "tradeID"),
      };
    })
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) || (a.transaction_id ?? "").localeCompare(b.transaction_id ?? ""),
    );
  return { currency, events, accruals: accruals(s, p), fx: executions(s, p, currency, true, warnings) };
}
function isPnlUnderlying(r: Row) {
  const total = /^total(?:\s|$)/i;
  const asset = val(r, "assetCategory") ?? "";
  const symbol = val(r, "symbol") ?? "";
  if (total.test(asset)) return false;
  // An identified security can itself have a name like "Total Market Fund".
  if (val(r, "conid")) return true;
  if (!asset && !symbol) return false;
  return !total.test(symbol) && !total.test(val(r, "description") ?? "");
}
function tax(s: Sections, p: Range, currency: string, warnings: string[]) {
  const rates: Record<string, string> = {};
  if (s.ConversionRates !== undefined)
    for (const r of rows(s, "ConversionRates", "ConversionRate")) {
      if (need(r, "toCurrency") !== currency) continue;
      const key = date(r, "reportDate") + ":" + need(r, "fromCurrency");
      const value = amount(r, "rate");
      if (rates[key] && rates[key] !== value) mismatch("ConversionRates");
      rates[key] = value;
    }
  const pnl = rows(s, "FIFOPerformanceSummaryInBase", "FIFOPerformanceSummaryUnderlying")
    .filter(isPnlUnderlying)
    .map((r) => {
      function term(key: string) {
        const profit = num(r, key + "Profit"),
          loss = num(r, key + "Loss");
        return profit && loss ? sum([profit, loss]) : null;
      }
      return {
        realized: amount(r, "totalRealizedPnl"),
        short: term("realizedST"),
        long: term("realizedLT"),
        unrealized: num(r, "totalUnrealizedPnl"),
      };
    });
  const trades = executions(s, p, currency, false, warnings);
  for (const t of trades) t.fx_rate_to_base ??= rates[t.trade_date + ":" + t.currency] ?? null;
  return { currency, pnl, rates, trades };
}
const adapters = { Snapshot: snapshot, Income: income, Tax: tax };
function headerReady(stmt: Row) {
  return !!val(stmt, "accountId") && !!val(stmt, "fromDate") && !!val(stmt, "toDate");
}
function sectionReady(stmt: Sections, name: string) {
  const section = stmt[name];
  return !!section && typeof section === "object" && !Array.isArray(section);
}
function snapshotReady(stmt: Sections) {
  if (!sectionReady(stmt, "EquitySummaryInBase") || !sectionReady(stmt, "CashReport")) return false;
  const rows = (stmt.EquitySummaryInBase as Record<string, Row | Row[]>).EquitySummaryByReportDateInBase;
  const list = (Array.isArray(rows) ? rows : rows ? [rows] : []) as unknown[];
  return list.some(
    (row) => !!row && typeof row === "object" && !!val(row as Row, "total") && !!val(row as Row, "cash"),
  );
}
function chooseStatement(list: (Row & Sections)[], kind: Kind, requested?: Range) {
  const ready = list.filter(headerReady);
  if (!ready.length) retryable("FLEX_INCOMPLETE", "IBKR returned a statement that is not ready. Retry.");
  let candidates = ready;
  if (ready.length > 1 && kind === "Snapshot") {
    const usable = ready.filter(snapshotReady);
    if (usable.length) candidates = usable;
  } else if (ready.length > 1) {
    if (!requested) mismatch("FlexStatement");
    candidates = ready.filter((item) => {
      const period = range(item);
      return period.from === requested.from && period.to === requested.to;
    });
    if (candidates.length !== 1) mismatch("FlexStatement");
  }
  if (candidates.length === 1) return candidates[0];
  const dated = candidates.map((item) => ({ item, period: range(item) }));
  const latest = dated.reduce((a, b) => (a.period.to > b.period.to ? a : b)).period.to;
  const chosen = dated.filter((item) => item.period.to === latest);
  if (chosen.length !== 1) mismatch("FlexStatement");
  return chosen[0].item;
}
export function parseStatement<K extends Kind>(root: unknown, kind: K, account: string, requested?: Range) {
  const wrapped = (root as { FlexStatements?: unknown })?.FlexStatements;
  if (wrapped == null || (typeof wrapped !== "object" && wrapped !== "")) mismatch("FlexStatement");
  const doc = (wrapped === "" ? {} : wrapped) as Record<string, unknown>;
  if (Array.isArray(doc)) mismatch("FlexStatement");
  const raw = doc.FlexStatement;
  const list = (Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : []) as (Row & Sections)[];
  const count = doc["@count"];
  if (typeof count === "string" && count !== String(list.length)) mismatch("FlexStatement");
  const stmt = chooseStatement(list, kind, requested);
  checkAccounts(root, stmt, account);
  const info = stmt.AccountInformation as unknown as Row;
  if (!info || Array.isArray(info)) mismatch("AccountInformation");
  need(info, "accountId");
  const currency = need(info, "currency");
  const period = range(stmt);
  if (period.to < period.from) mismatch("fromDate");
  if (requested) coverage(requested, period);
  const warnings: string[] = [];
  const data = adapters[kind](stmt, period, currency, warnings);
  const result = statements[kind].safeParse(data);
  if (!result.success) mismatch(kind);
  return {
    period,
    generated: val(stmt, "whenGenerated"),
    warnings: [...new Set(warnings)],
    data: result.data as z.infer<(typeof statements)[K]>,
  };
}
