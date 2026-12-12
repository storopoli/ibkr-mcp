# Client Portal checklist

## Enable Flex Web Service

- [ ] Sign in to the live IBKR Client Portal with reporting access. Open **Performance & Reports → Flex Queries** (alternate path **Menu → Reporting → Flex Queries**). Select only the account you intend to expose and save its ID as `IBKR_ACCOUNT_ID`. In a linked structure, the service configuration may be visible only at master level. Return to the single account before creating queries.
- [ ] Under **Flex Web Service Configuration**, click the gear. Enable **Flex Web Service Status** and **Save**. If already enabled, check for other consumers before rotating. Generating a replacement invalidates the existing token.
- [ ] Click **Generate a New Token**, choose **1 year** (longest offered), clear **Valid For IP Address** and confirm generation. Standard Workers egress has no single fixed source IP. Copy the resulting **Current Token** as an opaque string into the password manager as `FLEX_TOKEN`. Record the displayed expiry and set a reminder 14 days earlier. Close the dialog. Never send this token to a bot.

See IBKR's [token settings](https://www.interactivebrokers.com/docs/web-api/flex-web-service/client-portal-configuration/enable-and-create-access-token) and [rotation instructions](https://www.ibkrguides.com/orgportal/performanceandstatements/flex-web-service.htm).

## Create exactly three Activity Flex Queries

- [ ] For each row, use **Activity Flex Query → +**, enter the name, open each listed section, select the fields below and click **Save** in each dialog. Leave symbol and exchange filters empty. Use **Delivery Configuration → Add/Edit Accounts** to verify only the selected account, **Models → All** combined, **Format → XML**. Leave delivery unscheduled.
- [ ] In **General Configuration**, use `yyyyMMdd`, `HHmmss`, separator `;`, Profit and Loss **Default**, Include Canceled Trades **No**, Include Audit Trail Fields **No**, Display Account Alias in Place of Account ID **No**, Breakout by Day **No**, representatives **No**. Set **Include Currency Rates** per table.
- [ ] **Continue → review → Create**. Back on Flex Queries click the **ⓘ** beside each saved name. Copy the numeric **Query ID** as text into the corresponding secret. Run each with the play icon, download XML privately and run the local check below before deployment. Keep original downloads out of Git and test logs.

| Name | Default period | Sections in addition to Account Information | Currency rates | Secret |
|---|---|---|---|---|
| Snapshot | Last Business Day | NAV in Base, Open Positions, Cash Report, Interest Accruals | No | `QUERY_SNAPSHOT_ID` |
| Income | Last 30 Calendar Days | Interest Accruals, Cash Transactions, Trades (FX executions) | No | `QUERY_INCOME_ID` |
| Tax | Last 365 Calendar Days | Trades, Realized and Unrealized Performance Summary in Base | Yes | `QUERY_TAX_ID` |

The Worker always overrides Income and Tax dates. Snapshot follows the saved period. See IBKR's [creation flow](https://www.ibkrguides.com/clientportal/performanceandstatements/activityflex.htm), [section names](https://www.ibkrguides.com/clientportal/resources/images/activityflexsections.jpg), [general options](https://www.ibkrguides.com/clientportal/resources/images/generalconfig.jpg) and [Query ID location](https://www.interactivebrokers.com/docs/web-api/flex-web-service/client-portal-configuration/create-a-flex-query).

## Field selection and expected XML

Paths below start at `FlexQueryResponse/FlexStatements/FlexStatement`. Each list gives the portal fields in the same order as the case-sensitive XML attributes. Select **Account ID** (`accountId`) on every section offering it. Expect exactly one statement with `accountId, fromDate, toDate, whenGenerated`. In **Account Information** on all three select just Account ID and Currency → `AccountInformation(accountId,currency)`. This currency is the account base. Never assume USD. Where a dialog offers separate levels, enable only the levels specified below. For cash and accruals keep both summary and currency detail, excluding per-segment subtotals.

| Query | Portal section and fields | XML path and attributes |
|---|---|---|
| Snapshot | **Net Asset Value (NAV) in Base** (guide calls it NAV Summary in Base) — Report Date, Cash, Interest Accruals, Dividend Accruals, Total | `EquitySummaryInBase/EquitySummaryByReportDateInBase` → `reportDate, cash, interestAccruals, dividendAccruals, total` |
| Snapshot | **Open Positions** — Summary only. Report Date, Level of Detail, Asset Class, Conid, Symbol, Currency, FX Rate to Base, Quantity, Multiplier, Mark Price, Position Value, Cost Basis Price, Cost Basis Money, FIFO Unrealized PNL, Percent of NAV | `OpenPositions/OpenPosition` → `reportDate, levelOfDetail, assetCategory, conid, symbol, currency, fxRateToBase, position, multiplier, markPrice, positionValue, costBasisPrice, costBasisMoney, fifoPnlUnrealized, percentOfNAV` |
| Snapshot | **Cash Report** — base summary and all currency totals. Currency, From Date, To Date, Ending Cash, Ending Settled Cash | `CashReport/CashReportCurrency` → `currency, fromDate, toDate, endingCash, endingSettledCash` |
| Snapshot, Income | **Interest Accruals** — base summary and currencies. Currency, From Date, To Date, Starting Accrual Balance, Interest Accrual, Accrual Reversal, Ending Accrual Balance | `InterestAccruals/InterestAccrualsCurrency` → `currency, fromDate, toDate, startingAccrualBalance, interestAccrued, accrualReversal, endingAccrualBalance`. Retain `fxTranslation` if emitted. |
| Income | **Cash Transactions** — Detail only, all transaction types. Currency, FX Rate to Base, Date/Time, Type, Amount, Symbol, Trade ID, Code, Description. Include 871(m) Withholding where offered. Select Transaction ID and Report Date where available. | `CashTransactions/CashTransaction` → `currency, fxRateToBase, dateTime, type, amount, symbol, tradeID, code, description` (discard description after classification), optional `transactionID, reportDate` |
| Income, Tax | **Trades** — Executions only. Level of Detail, Trade ID, Trade Date, Asset Class, Symbol, Conid, Currency, FX Rate to Base, Buy/Sell, Quantity, Trade Price, Proceeds, IB Commission, IB Commission Currency, Transaction Type, Original Trade ID | `Trades/Trade` → `levelOfDetail, tradeID, tradeDate, assetCategory, symbol, conid, currency, fxRateToBase, buySell, quantity, tradePrice, proceeds, ibCommission, ibCommissionCurrency, transactionType, origTradeID` |
| Tax | **Trades** additional fields — Multiplier, Taxes, Net Cash, Cost Basis, Realized PNL, Open/Close Indicator | Same rows → `multiplier, taxes, netCash, cost, fifoPnlRealized, openCloseIndicator` |
| Tax | **Realized and Unrealized Performance Summary in Base** — Asset Class, Symbol, Conid, Realized Short Term Profit, Realized Short Term Loss, Realized Long Term Profit, Realized Long Term Loss, Total Realized PNL, Total Unrealized PNL | `FIFOPerformanceSummaryInBase/FIFOPerformanceSummaryUnderlying` → `assetCategory, symbol, conid, realizedSTProfit, realizedSTLoss, realizedLTProfit, realizedLTLoss, totalRealizedPnl, totalUnrealizedPnl` |
| Tax | **Include Currency Rates → Yes** generates Currency Conversion Rate with Date/Time, From Currency, To Currency, Rate | `ConversionRates/ConversionRate` → `reportDate, fromCurrency, toCurrency, rate` |

**Why the overlap** — Cash Report gives settled and trade-date cash. Interest Accruals supplies outstanding balances. Paid dividends, interest, deposits/withdrawals and withholding are **types within Cash Transactions**. Spot FX conversions use Trades with `assetCategory="CASH"`. Keep every execution in Tax and retain only FX executions from Income during normalization. Never infer conversions from two unrelated cash movements, forex translation gains or Forex P/L Details. Dividend accruals are separate from paid dividends.

**Before deployment** — compare the XML with [IBKR's field reference](https://www.ibkrguides.com/reportingreference/reportguide/activity%20flex%20query%20reference.htm), especially [cash](https://www.ibkrguides.com/reportingreference/reportguide/cash%20reportfq.htm), [transactions](https://www.ibkrguides.com/reportingreference/reportguide/cash%20transactionsfq.htm), [trades](https://www.ibkrguides.com/reportingreference/reportguide/tradesfq.htm) and [P&L](https://ibkrguides.com/reportingreference/reportguide/realized%20and%20unrealized%20performance%20summary%20in%20basefq.htm). Attribute spellings are based on the [ibflex 1.2 XML model](https://pypi.org/project/ibflex/1.2/). Confirm against exports, including a period with known income and a conversion if available. Check the selected detail levels, currency summaries and date formats if validation fails.

## Verify private exports

Keep your original reports in a private directory outside the repository. Name them `Snapshot.xml`, `Income.xml` and `Tax.xml`. Set `FLEX_FIXTURE_DIR` to the directory and supply `IBKR_ACCOUNT_ID` through your environment. From the package root, run `npm run contract` after installing dependencies.

The command reads each file locally, checks the account and validates the expected XML structure. It prints only the template name and outcome. This check uses no network or access token. An empty section can be valid, but a missing required container will fail the check. Compare actual balances, income, transfers and realized totals privately with your IBKR statements.

When replacing a template, update its Worker secret with `npx wrangler secret put QUERY_SNAPSHOT_ID` or the corresponding Income or Tax name. After editing an existing template, validate fresh exports and force a refresh of affected reports.
