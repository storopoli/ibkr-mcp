import { describe, it, expect } from "vitest";
import { parseXML, parseStatement } from "../src/xml.ts";
import { deposits, interest, annual } from "../src/reports.ts";
import { cache } from "../src/cache.ts";
import { inputs } from "../src/schema.ts";
import { period, today, span, halves } from "../src/periods.ts";
import { mock, income, snapshot, tax, dates, success, failure } from "./fixtures.ts";

const p = { ...dates, partial: false };
const parse = (xml: string) => parseStatement(parseXML(xml).FlexQueryResponse, "Snapshot", "DEMO").data;
const events = (xml: string) => parseStatement(parseXML(xml).FlexQueryResponse, "Income", "DEMO", dates).data;
const cryptoTax = tax
  .replace(
    "<Trades>",
    `<Trades>
    <Trade accountId="DEMO-Z" tradeID="00004" tradeDate="20250308" assetCategory="CRYPTO"
      levelOfDetail="EXECUTION" currency="USD" symbol="BTC" quantity="-1" tradePrice="15"
      proceeds="15" buySell="SELL" transactionType="ExchTrade" fifoPnlRealized="5"/>`,
  )
  .replace(
    "<FIFOPerformanceSummaryInBase>",
    `<FIFOPerformanceSummaryInBase>
    <FIFOPerformanceSummaryUnderlying accountId="DEMO" assetCategory="CRYPTO" symbol="BTC"
      totalRealizedPnl="5" totalUnrealizedPnl="0"/>`,
  );

const parseTax = (xml: string) => parseStatement(parseXML(xml).FlexQueryResponse, "Tax", "DEMO", dates).data;

describe("statement validation", () => {
  it("keeps Zero Hash executions with their parent account's realized P&L", () => {
    const report = parseTax(cryptoTax);
    expect(report.trades).toContainEqual(
      expect.objectContaining({ asset_class: "CRYPTO", symbol: "BTC", realized_pnl: "5" }),
    );
    expect(report.pnl.map((row) => row.realized)).toEqual(["5", "20.9"]);
  });
  it.each([
    [
      "a Zero Hash envelope",
      cryptoTax.replace("<FlexQueryResponse ", '<FlexQueryResponse accountId="DEMO-Z" '),
    ],
    ["a Zero Hash statement header", cryptoTax.replace('accountId="DEMO"', 'accountId="DEMO-Z"')],
    ["a different sub-account", cryptoTax.replace("DEMO-Z", "DEMO-X")],
    ["another account's Zero Hash row", cryptoTax.replace("DEMO-Z", "OTHER-Z")],
  ])("rejects %s", (_, xml) => {
    expect(() => parseTax(xml)).toThrow(
      expect.objectContaining({ detail: expect.objectContaining({ code: "ACCOUNT_MISMATCH" }) }),
    );
  });
  it.each([
    "<not-xml>",
    "<!DOCTYPE x><x/>",
    "<html/>",
    snapshot.replace('accountId="DEMO"', 'accountId="WRONG"'),
    snapshot.replace('count="1"', 'count="2"'),
    snapshot.replace('total="1000"', 'total="NaN"'),
    snapshot.replace("SUMMARY", "LOT"),
    snapshot.replace("20250331", "20250229"),
    snapshot.replace(/<CashReport>[\s\S]*?<\/CashReport>/, ""),
  ])("rejects malformed or incomplete report %#", (xml) => {
    expect(() => parse(xml)).toThrow();
  });
  it("parses legitimate snapshot variants and leaves unfinished statements retryable", () => {
    const nav =
      '<EquitySummaryByReportDateInBase reportDate="20250331" cash="779" interestAccruals="1" dividendAccruals="0" total="1000"/>';
    const eur =
      '<CashReportCurrency currency="EUR" fromDate="20250331" toDate="20250331" endingCash="100" endingSettledCash="100"/>';
    const statement = snapshot.match(/<FlexStatement [\s\S]*<\/FlexStatement>/)![0];
    const older = statement.replaceAll("20250331", "20250330").replace('total="1000"', 'total="900"');
    expect(parse("\uFEFF" + snapshot).nlv.nlv).toBe("1000");
    expect(
      parse(snapshot.replace(/<OpenPositions>[\s\S]*?<\/OpenPositions>/, "")).positions.positions,
    ).toEqual([]);
    expect(parse(snapshot.replace(/<InterestAccruals>[\s\S]*?<\/InterestAccruals>/, "")).nlv).toMatchObject({
      nlv: "1000",
      interest_accruals: "1",
    });
    expect(
      parse(snapshot.replace("<EquitySummaryInBase>", '<EquitySummaryInBase><PriorDay total="1"/>')).nlv.nlv,
    ).toBe("1000");
    expect(parse(snapshot.replace(nav, nav + nav)).nlv.nlv).toBe("1000");
    expect(
      parse(
        snapshot.replace(
          nav,
          '<EquitySummaryByReportDateInBase reportDate="20250330" currency="BASE_SUMMARY" cash="1" interestAccruals="0" dividendAccruals="0" total="1"/>' +
            nav.replace(
              "<EquitySummaryByReportDateInBase ",
              '<EquitySummaryByReportDateInBase currency="USD" ',
            ),
        ),
      ).nlv.nlv,
    ).toBe("1000");
    const detailed = eur.replace("<CashReportCurrency ", '<CashReportCurrency levelOfDetail="Detail" ');
    expect(parse(snapshot.replace(eur, eur + detailed)).cash.by_currency).toHaveLength(2);
    const withLot = snapshot.replace(
      "<OpenPosition ",
      '<OpenPosition levelOfDetail="LOT" reportDate="20250331" assetCategory="STK" conid="00099" symbol="LOT" currency="EUR" fxRateToBase="1.10" position="1" multiplier="1" markPrice="1" positionValue="1" costBasisPrice="1" costBasisMoney="1" fifoPnlUnrealized="0" percentOfNAV="0"/><OpenPosition ',
    );
    expect(parse(withLot).positions.positions.map((row) => row.conid)).toEqual(["00042"]);
    const twoDays = snapshot.replace('count="1"', 'count="2"').replace(statement, older + statement);
    expect(parse(twoDays).nlv).toMatchObject({ statement_date: "2025-03-31", nlv: "1000" });
    const unfinished = snapshot
      .replace('count="1"', 'count="2"')
      .replace(
        statement,
        statement +
          statement
            .replaceAll("20250331", "20250401")
            .replace('total="1000"', 'total="--"')
            .replace('cash="779"', 'cash="--"'),
      );
    expect(parse(unfinished).nlv.nlv).toBe("1000");
    expect(() => parse(snapshot.replace('total="1000"', 'total="--"'))).toThrow(
      expect.objectContaining({
        detail: expect.objectContaining({ code: "FLEX_INCOMPLETE", retryable: true }),
      }),
    );
    expect(() =>
      parse(
        snapshot.replace(
          nav,
          nav + nav.replace('total="1000"', 'total="2"').replace('cash="779"', 'cash="1"'),
        ),
      ),
    ).toThrow(expect.objectContaining({ detail: expect.objectContaining({ code: "SCHEMA_MISMATCH" }) }));
    expect(() =>
      parse(
        snapshot.replace(
          '<FlexStatement accountId="DEMO" fromDate="20250331" toDate="20250331"',
          '<FlexStatement accountId="DEMO"',
        ),
      ),
    ).toThrow(
      expect.objectContaining({
        detail: expect.objectContaining({ code: "FLEX_INCOMPLETE", retryable: true }),
      }),
    );
    expect(() =>
      parse(snapshot.replace(eur, eur + eur.replace('endingCash="100"', 'endingCash="40"'))),
    ).toThrow(expect.objectContaining({ detail: expect.objectContaining({ code: "SCHEMA_MISMATCH" }) }));
  });
  it("checks account on nested rows and date coverage", () => {
    expect(() => parse(snapshot.replace("<OpenPosition ", '<OpenPosition accountId="OTHER" '))).toThrow(
      /account/,
    );
    expect(() => events(income.replaceAll("20250301", "20250302"))).toThrow(/dates/);
  });
  it("retains identifiers, local values, signed allocation and separate cash summaries", () => {
    const result = parse(snapshot);
    expect(result.nlv).toMatchObject({ nlv: "1000", positions_value: "220", cash: "779" });
    expect(result.positions.positions[0]).toMatchObject({
      conid: "00042",
      allocation_pct: "22.0000",
      market_value: "200",
      unrealized_pnl: "20",
    });
    expect(result.cash.base).toEqual({
      currency: "USD",
      cash: "779",
      settled: "800",
      unsettled: "-21",
      accrued_interest: "1",
    });
    expect(result.cash.by_currency.map((c) => c.cash)).toEqual(["100", "669"]);
    expect(
      parse(snapshot.replace('positionValue="200"', 'positionValue="-200"')).positions.positions[0]
        .allocation_pct,
    ).toBe("-22.0000");
    expect(
      parse(snapshot.replace('total="1000"', 'total="0"')).positions.positions[0].allocation_pct,
    ).toBeNull();
    expect(
      parse(snapshot.replace(/<OpenPositions>[\s\S]*?<\/OpenPositions>/, "<OpenPositions/>")).nlv
        .positions_value,
    ).toBe("0");
  });
  it("keeps funding separate from internal transfers and FX", () => {
    const d = deposits(events(income), p, new Set());
    expect(d.cash_flows.map((f) => f.classification)).toEqual(["external", "external", "internal"]);
    expect(d.net_external_flow_base).toBe("50.01");
    expect(d.fx_conversions[0]).toMatchObject({
      first_amount: "100",
      second_amount: "-110",
      commission: "-2",
    });
    expect(JSON.stringify(events(income))).not.toContain("TRANSFER TO");
    expect(
      deposits(events(income.replace("ACH DEPOSIT", "UNRECOGNIZED")), p, new Set()).net_external_flow_base,
    ).toBeNull();
  });
  it("recognizes electronic fund receipts and both cash flow labels in one report", () => {
    const xml = income
      .replace('type="Deposits &amp; Withdrawals"', 'type="Deposits/Withdrawals"')
      .replace("ACH DEPOSIT", "CASH RECEIPTS / ELECTRONIC FUND TRANSFERS")
      .replace('type="Deposits &amp; Withdrawals"', 'type="DEPOSITS/WITHDRAWALS"');
    const warnings = new Set<string>();
    const result = deposits(events(xml), p, warnings);
    expect(result.cash_flows).toMatchObject([
      { kind: "deposit", classification: "external", amount: "100.01" },
      { kind: "withdrawal", classification: "external", amount: "-50" },
      { kind: "withdrawal", classification: "internal" },
    ]);
    expect(result.net_external_flow_base).toBe("50.01");
    expect(warnings).not.toContain("CASH_FLOW_UNCLASSIFIED");
  });
  it("separates accrual from cash and does not infer withholding", () => {
    expect(interest(events(income), p, new Set()).base).toMatchObject({
      received: "2",
      paid: "-0.1",
      net_paid_interest: "1.9",
      accrued: "1",
      withholding_tax: "-0.2",
    });
    const w = new Set<string>();
    const result = interest(events(income.replace('tradeID="0007"', "")), p, w);
    expect(result.base).toMatchObject({ withholding_tax: null, unallocated_withholding: "-0.2" });
    expect(w.has("WITHHOLDING_UNALLOCATED")).toBe(true);
  });
});
describe("periods", () => {
  const now = Date.parse("2026-03-09T03:30:00Z");
  it("uses New York calendar boundaries across daylight saving", () => {
    expect(today(now)).toBe("2026-03-08");
    expect(period({ month: "2026-03" }, now)).toEqual({
      from: "2026-03-01",
      to: "2026-03-07",
      partial: true,
    });
    expect(period({ month: "2024-02" }, now).to).toBe("2024-02-29");
    expect(halves(period({ year: 2024 }, now)).map(span)).toEqual([182, 184]);
    expect(span(period({ from: "2025-01-01", to: "2025-12-31" }, now))).toBe(365);
  });
  it("rejects invalid dates, ranges and extra inputs", () => {
    for (const args of [
      {},
      { from: dates.from },
      { ...dates, month: "2025-03" },
      { year: 2027 },
      { from: "2024-01-01", to: "2024-12-31" },
    ])
      expect(() => period(args, now)).toThrow();
    expect(inputs.get_trades.safeParse({ ...dates, to: "2025-02-29" }).success).toBe(false);
    expect(inputs.get_status.safeParse({ account: "OTHER" }).success).toBe(false);
    expect(inputs.get_cash.safeParse({ force_refresh: "true" }).success).toBe(false);
  });
  it("sums realized across leap windows but uses the final unrealized balance only", async () => {
    const year = period({ year: 2024 }, now);
    const queue = halves(year).flatMap(({ from, to }, n) => {
      const change = (xml: string) =>
        xml
          .replaceAll("20250301", from.replaceAll("-", ""))
          .replaceAll("20250331", to.replaceAll("-", ""))
          .replaceAll("202503", n ? "202409" : "202403");
      return [success, change(tax), success, change(income).replaceAll('fxRateToBase="1.1"', "")];
    });
    const { io, bindings, calls } = mock(...queue);
    const result = await annual(cache(bindings, io), year, 2024, false);
    expect(result).toMatchObject({
      realized_pnl: "41.8",
      realized_short_term: "41.8",
      realized_long_term: "0",
      unrealized_pnl_at_end: "22",
      dividends: "26.4",
      withholding_tax: "-4.8",
      net_interest: "3.8",
    });
    expect(calls).toHaveLength(8);
  });
  it("does not silently report zero income when a source fails", async () => {
    const { io, bindings } = mock(success, tax, failure(1003));
    await expect(annual(cache(bindings, io), p, 2025, false)).rejects.toMatchObject({
      detail: { ibkr_code: 1003 },
    });
  });
});
