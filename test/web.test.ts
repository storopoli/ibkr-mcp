import { describe, expect, it } from "vitest";
import { Session, timing } from "../src/web/session.ts";
import { executeWeb } from "../src/web/tools.ts";
import type { WebTool } from "../src/web/schema.ts";
import { ACCOUNT, FakeIbkr, harness, MemoryStore, secrets, vectors } from "./ibkr.ts";

type Loose = { ok: boolean; data?: any; error?: Record<string, any>; warnings?: string[] };
const run = (session: Session, tool: WebTool, args: unknown = {}, env: object = secrets) =>
  executeWeb(session, tool, args, env) as Promise<Loose>;
const MIN = 60_000;
const orderMutation =
  /^(POST|DELETE|PUT) \/iserver\/(account\/[^/]+\/orders?(\/\d+)?|reply\/.*|questions\/.*)$/;

describe("live session token", () => {
  it("obtains, validates and reuses the token across sessions sharing storage", async () => {
    const { server, session, store } = harness();
    const status = await run(session, "ibkr_web_status", { verify: true });
    expect(status).toMatchObject({
      ok: true,
      environment: "paper",
      data: {
        consumer_key_activated: "yes",
        live_session_token: { state: "valid" },
        verification: { ok: true, brokerage_authenticated: false },
        config: { realm: "limited_poa", consumer_key: "ok", dh_param: "ok", problems: [] },
      },
    });
    expect(server.paths()).toEqual(["POST /oauth/live_session_token", "POST /tickle"]);
    const again = new Session("paper", secrets, store, server.io);
    await again.request({ method: "POST", path: "/tickle" });
    expect(server.paths()).toHaveLength(3);
  });

  it("reports an unactivated consumer key and stops calling IBKR while paused", async () => {
    const { server, session } = harness();
    server.lstStatus = { status: 401, body: '{"error":"invalid consumer","statusCode":401}' };
    const status = await run(session, "ibkr_web_status", { verify: true });
    expect(status.ok).toBe(true);
    const data = status.data as Record<string, any>;
    expect(data.diagnosis).toMatch(/^Consumer key not yet activated/);
    expect(data.consumer_key_activated).toBe("no");
    expect(data.pause_reason).toBe("CONSUMER_NOT_ACTIVATED");
    expect(data.verification.error).toMatchObject({ code: "CONSUMER_NOT_ACTIVATED", http_status: 401 });

    const summary = await run(session, "ibkr_account_summary");
    expect(summary).toMatchObject({ ok: false, error: { code: "CONSUMER_NOT_ACTIVATED", retryable: true } });
    expect((summary.error as { retry_after_s: number }).retry_after_s).toBeLessThanOrEqual(900);
    expect(server.log).toHaveLength(1);

    server.lstStatus = null;
    server.time += 15 * MIN;
    expect((await run(session, "ibkr_account_summary")).ok).toBe(true);
  });

  it("pauses everything for 15 minutes after a 429", async () => {
    const { server, session } = harness();
    await session.request({ method: "POST", path: "/tickle" });
    server.overrides.set("GET /trsrv/stocks", () => ({ status: 429, body: "Too Many Requests" }));
    expect(await run(session, "ibkr_contract_search", { symbol: "VTI" })).toMatchObject({
      ok: false,
      error: { code: "RATE_LIMITED", retry_after_s: 900 },
    });
    const count = server.log.length;
    expect(await run(session, "ibkr_quote", { conids: [1] })).toMatchObject({
      error: { code: "RATE_LIMITED" },
    });
    expect(server.log).toHaveLength(count);
  });

  it("pauses for an hour when the computed token does not match IBKR's signature", async () => {
    const { server, session, store } = harness();
    server.tamperLstSignature = true;
    const result = await run(session, "ibkr_web_status", { verify: true });
    expect((result.data as Record<string, any>).verification.error).toMatchObject({
      code: "LST_VALIDATION_FAILED",
      retryable: false,
      retry_after_s: 3600,
    });
    expect(store.data.has("lst")).toBe(false);
    expect(await run(session, "ibkr_account_summary")).toMatchObject({
      error: { code: "LST_VALIDATION_FAILED" },
    });
    expect(server.log).toHaveLength(1);
  });

  it("issues a single token request for concurrent calls", async () => {
    const { server, session } = harness();
    await Promise.all([
      run(session, "ibkr_contract_search", { symbol: "VTI" }),
      run(session, "ibkr_account_summary"),
      run(session, "ibkr_contract_search", { symbol: "SPY" }),
    ]);
    expect(server.paths().filter((p) => p === "POST /oauth/live_session_token")).toHaveLength(1);
  });

  it("refreshes an old token once after a 401", async () => {
    const { server, session } = harness();
    await session.request({ method: "POST", path: "/tickle" });
    server.time += 2 * MIN;
    server.lst = "AAAA";
    await session.request({ method: "POST", path: "/tickle" });
    expect(server.paths()).toEqual([
      "POST /oauth/live_session_token",
      "POST /tickle",
      "POST /tickle",
      "POST /oauth/live_session_token",
      "POST /tickle",
    ]);
  });
});

describe("brokerage session", () => {
  it("initialises only when /tickle shows unauthenticated, waits, then loads /iserver/accounts", async () => {
    const { server, session, store } = harness();
    const orders = await run(session, "ibkr_live_orders");
    expect(orders).toMatchObject({
      ok: true,
      data: { account_id: ACCOUNT, orders: [{ order_id: "42", symbol: "SPY", limit_price: 590 }] },
    });
    expect((orders.data as { orders: unknown[] }).orders).toHaveLength(1);
    expect(server.paths()).toEqual([
      "POST /oauth/live_session_token",
      "POST /tickle",
      "POST /iserver/auth/ssodh/init",
      "GET /iserver/accounts",
      "GET /iserver/account/orders",
    ]);
    const init = server.log[2]!;
    expect(init.body).toEqual({ publish: true, compete: true });
    expect(server.log[3]!.time - init.time).toBeGreaterThanOrEqual(3000);
    expect(store.alarm).toBe(server.log[2]!.time + 3000 + timing.tickleEvery);

    await run(session, "ibkr_quote", { conids: [12340] });
    expect(server.paths().filter((p) => p.includes("ssodh"))).toHaveLength(1);
    server.time += 2 * MIN;
    await run(session, "ibkr_price_history", { conid: 12340 });
    expect(server.paths().slice(-2)).toEqual(["POST /tickle", "GET /iserver/marketdata/history"]);
    expect(server.paths().filter((p) => p.includes("ssodh"))).toHaveLength(1);
  });

  it("re-initialises once on 'no bridge'", async () => {
    const { server, session } = harness();
    await run(session, "ibkr_live_orders");
    server.authenticated = false;
    server.time += 30_000;
    const result = await run(session, "ibkr_recent_trades", { days: 2 });
    expect(result).toMatchObject({
      ok: true,
      data: { days: 2, trades: [{ execution_id: "0001", price: 600.1 }] },
    });
    expect(server.paths().slice(-5)).toEqual([
      "GET /iserver/account/trades",
      "POST /tickle",
      "POST /iserver/auth/ssodh/init",
      "GET /iserver/accounts",
      "GET /iserver/account/trades",
    ]);
  });

  it("caps brokerage initialisations per day", async () => {
    const { server, session, store } = harness();
    await store.put("inits", { day: "2026-12-15", count: timing.maxInitsPerDay, last_at: 0 });
    expect(await run(session, "ibkr_live_orders")).toMatchObject({
      ok: false,
      error: { code: "BROKERAGE_INIT_LIMIT" },
    });
    expect(server.paths()).not.toContain("POST /iserver/auth/ssodh/init");
  });

  it("keeps an in-use session alive with /tickle and stops when idle", async () => {
    const { server, session, store } = harness();
    await run(session, "ibkr_live_orders");
    server.time = store.alarm!;
    await session.alarm();
    expect(server.paths().at(-1)).toBe("POST /tickle");
    expect(store.alarm).toBe(server.time + timing.tickleEvery);
    server.time += timing.idleAfter;
    const count = server.log.length;
    await session.alarm();
    expect(server.log).toHaveLength(count);
  });

  it("logs out and discards the token", async () => {
    const { server, session, store } = harness();
    await run(session, "ibkr_live_orders");
    expect(await run(session, "ibkr_web_logout")).toMatchObject({ ok: true, data: { logged_out: true } });
    expect(server.paths().at(-1)).toBe("POST /logout");
    expect(store.data.has("lst")).toBe(false);
    expect(store.alarm).toBeNull();
  });
});

describe("pacing", () => {
  it("spaces requests globally and per endpoint", async () => {
    const { server, session } = harness();
    await run(session, "ibkr_recent_trades", { days: 1 });
    await run(session, "ibkr_recent_trades", { days: 3 });
    const trades = server.log.filter((l) => l.path === "/iserver/account/trades");
    expect(trades[1]!.time - trades[0]!.time).toBeGreaterThanOrEqual(5250);
    for (let i = 1; i < server.log.length; i++)
      expect(server.log[i]!.time - server.log[i - 1]!.time).toBeGreaterThanOrEqual(125);
  });

  it("serves repeated account reads from the memo", async () => {
    const { server, session } = harness();
    await run(session, "ibkr_account_summary");
    await run(session, "ibkr_cash_balances");
    await run(session, "ibkr_live_positions");
    expect(server.paths().filter((p) => p === "GET /portfolio/accounts")).toHaveLength(1);
  });
});

describe("tools", () => {
  it("returns account summary, positions and cash", async () => {
    const { session } = harness();
    expect(await run(session, "ibkr_account_summary")).toMatchObject({
      ok: true,
      data: {
        account: { id: ACCOUNT, currency: "USD", title: "Paper" },
        values: { netliquidation: { amount: 100000.5, currency: "USD" }, totalcashvalue: { amount: 25000 } },
      },
    });
    expect(await run(session, "ibkr_live_positions")).toMatchObject({
      ok: true,
      data: {
        positions: [{ conid: 756733, symbol: "SPY", quantity: 5, unrealized_pnl: 500.5 }],
        truncated: false,
      },
    });
    expect(await run(session, "ibkr_cash_balances")).toMatchObject({
      ok: true,
      data: {
        base: { cash_balance: 25000, as_of: "2025-12-15T12:00:00.000Z" },
        by_currency: [{ currency: "USD", settled_cash: 24000 }],
      },
    });
  });

  it("finds US stock contracts and quotes them after the snapshot pre-flight", async () => {
    const { server, session } = harness();
    expect(await run(session, "ibkr_contract_search", { symbol: "VTI" })).toMatchObject({
      ok: true,
      data: { matches: [{ conid: 12340, exchange: "ARCA" }] },
    });
    expect((await run(session, "ibkr_contract_search", { symbol: "VTI" })).ok).toBe(true);
    expect(server.paths().filter((p) => p === "GET /trsrv/stocks")).toHaveLength(1);
    const quote = await run(session, "ibkr_quote", { conids: [12340] });
    expect(quote).toMatchObject({
      ok: true,
      warnings: [],
      data: {
        complete: true,
        quotes: [
          { conid: 12340, symbol: "VTI", last: 300.25, last_is_prior_close: true, bid: 300.2, ask: 300.3 },
        ],
      },
    });
    expect(server.snapshotCalls).toBe(2);
    expect((await run(session, "ibkr_contract_search", { symbol: "VTI; DROP" })).error?.code).toBe(
      "INVALID_ARGUMENTS",
    );
  });

  it("returns daily bars with New York dates", async () => {
    const { server, session } = harness();
    const result = await run(session, "ibkr_price_history", { conid: 12340, period: "5d" });
    expect(result).toMatchObject({
      ok: true,
      data: {
        symbol: "VTI",
        bar: "1d",
        bars: [
          { date: "2026-12-11", close: 299 },
          { date: "2026-12-14", close: 300.25 },
        ],
      },
    });
    expect(server.log.at(-1)!.query).toEqual({
      conid: "12340",
      period: "5d",
      bar: "1d",
      outsideRth: "false",
    });
    expect((await run(session, "ibkr_price_history", { conid: 1, period: "1d" })).error?.code).toBe(
      "INVALID_ARGUMENTS",
    );
  });

  it("previews an order with what-if and returns an unsubmitted proposed order", async () => {
    const { server, session } = harness();
    const result = await run(session, "ibkr_order_preview", {
      conid: 12340,
      side: "BUY",
      quantity: 10,
      order_type: "LMT",
      limit_price: 300.25,
    });
    const order = {
      acctId: ACCOUNT,
      conid: 12340,
      secType: "12340:STK",
      orderType: "LMT",
      side: "BUY",
      quantity: 10,
      tif: "DAY",
      outsideRTH: false,
      price: 300.25,
    };
    expect(result).toMatchObject({
      ok: true,
      data: {
        submitted: false,
        proposed_order: {
          method: "POST",
          path: `/v1/api/iserver/account/${ACCOUNT}/orders`,
          body: { orders: [order] },
        },
        quote: { last: 300.25 },
        preview: { commission: "1 USD", total: "3,003.50 USD", position: { after: "10" } },
      },
    });
    const whatif = server.log.find((l) => l.path.endsWith("/whatif"))!;
    expect(whatif).toMatchObject({
      method: "POST",
      path: `/iserver/account/${ACCOUNT}/orders/whatif`,
      body: { orders: [order] },
    });
    expect(server.paths().filter((p) => orderMutation.test(p))).toEqual([]);
  });

  it("maps stop and stop-limit prices and rejects incomplete orders", async () => {
    const { server, session } = harness();
    await run(session, "ibkr_order_preview", {
      conid: 1,
      side: "SELL",
      quantity: 1,
      order_type: "STOP_LIMIT",
      limit_price: 9,
      stop_price: 10,
    });
    expect(server.log.at(-1)!.body).toMatchObject({
      orders: [{ orderType: "STOP_LIMIT", price: 9, auxPrice: 10 }],
    });
    await run(session, "ibkr_order_preview", {
      conid: 1,
      side: "SELL",
      quantity: 1,
      order_type: "STP",
      stop_price: 10,
    });
    expect(server.log.at(-1)!.body).toMatchObject({ orders: [{ orderType: "STP", price: 10 }] });
    const count = server.log.length;
    expect(
      (await run(session, "ibkr_order_preview", { conid: 1, side: "BUY", quantity: 1, order_type: "LMT" }))
        .error?.code,
    ).toBe("INVALID_ARGUMENTS");
    expect(server.log).toHaveLength(count);
    expect(server.paths().filter((p) => orderMutation.test(p))).toEqual([]);
  });

  it("returns what-if confirmation prompts as messages without replying to them", async () => {
    const { server, session } = harness();
    server.overrides.set(`POST /iserver/account/${ACCOUNT}/orders/whatif`, () => ({
      body: [{ id: "reply-1", message: ["The order exceeds 5% of the daily volume."], isSuppressed: false }],
    }));
    const result = await run(session, "ibkr_order_preview", {
      conid: 1,
      side: "BUY",
      quantity: 1,
      order_type: "MKT",
    });
    expect(result).toMatchObject({
      ok: true,
      data: { preview: null, confirmation_messages: ["The order exceeds 5% of the daily volume."] },
    });
    expect(server.paths().some((p) => p.includes("/reply/"))).toBe(false);
  });
});

describe("configuration", () => {
  it("reports missing live credentials without calling IBKR", async () => {
    const server = new FakeIbkr();
    const session = new Session("live", secrets, new MemoryStore(), server.io);
    expect(await executeWeb(session, "ibkr_account_summary", {}, secrets)).toMatchObject({
      ok: false,
      environment: "live",
      error: { code: "NOT_CONFIGURED" },
    });
    const status = await executeWeb(session, "ibkr_web_status", { verify: true }, secrets);
    expect(status).toMatchObject({
      ok: true,
      data: {
        environment: "live",
        default_environment: "paper",
        environments: {
          paper: { configured: true, complete: true },
          live: { configured: false },
          testcons: { configured: false },
        },
      },
    });
    expect(server.log).toEqual([]);
  });

  it("explains invalid secrets by name and never echoes secret values", async () => {
    const env = {
      ...secrets,
      IBKR_SIGNATURE_KEY: "-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----",
      IBKR_ACCESS_TOKEN: "bad token with spaces",
    };
    const { server, session } = harness(env);
    const status = await run(session, "ibkr_web_status", { verify: true }, env);
    const data = status.data as Record<string, any>;
    expect(data.config).toMatchObject({
      signature_key: "invalid",
      access_token: "invalid",
      consumer_key: "ok",
    });
    expect(data.diagnosis).toMatch(/IBKR_SIGNATURE_KEY/);
    expect(await run(session, "ibkr_live_orders", {}, env)).toMatchObject({
      error: { code: "CONFIG_INVALID" },
    });
    expect(server.log).toEqual([]);
    const json = JSON.stringify([status, data]);
    for (const value of [
      vectors.consumer_key,
      vectors.access_token,
      vectors.access_token_secret,
      "bad token",
      "not-a-key",
    ])
      expect(json).not.toContain(value);
  });

  it("never returns the live session token or secrets from any tool", async () => {
    const { server, session } = harness();
    const outputs = [];
    for (const [tool, args] of [
      ["ibkr_web_status", { verify: true }],
      ["ibkr_account_summary", {}],
      ["ibkr_live_orders", {}],
      ["ibkr_order_preview", { conid: 1, side: "BUY", quantity: 1, order_type: "MKT" }],
      ["ibkr_web_status", {}],
    ] as const)
      outputs.push(await run(session, tool, args));
    const json = JSON.stringify(outputs);
    for (const value of [
      server.lst!,
      vectors.consumer_key,
      vectors.access_token,
      vectors.access_token_secret,
      vectors.decrypted_secret_hex,
    ])
      expect(json).not.toContain(value);
  });

  it("enforces the pinned account", async () => {
    const env = { ...secrets, IBKR_WEB_ACCOUNT_ID: "DU7654321" };
    const { session } = harness(env);
    expect(await run(session, "ibkr_account_summary", {}, env)).toMatchObject({
      ok: false,
      error: { code: "ACCOUNT_NOT_FOUND" },
    });
  });
});
