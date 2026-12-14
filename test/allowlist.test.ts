import { describe, expect, it, vi } from "vitest";
import { resolve, routes } from "../src/web/allowlist.ts";
import { send, type Outbound, type WebIO } from "../src/web/client.ts";
import { WebError } from "../src/web/errors.ts";
import { ACCOUNT, harness } from "./ibkr.ts";

const forbiddenRequests: [string, string, Record<string, string>?][] = [
  ["POST", `/iserver/account/${ACCOUNT}/orders`],
  ["POST", `/iserver/account/${ACCOUNT}/order`],
  ["POST", `/iserver/account/${ACCOUNT}/order/12345`],
  ["DELETE", `/iserver/account/${ACCOUNT}/order/12345`],
  ["GET", `/iserver/account/${ACCOUNT}/orders/whatif`],
  ["POST", `/iserver/account/${ACCOUNT}/orders/whatif/`],
  ["POST", `/iserver/account/${ACCOUNT}/orders/whatif/../../orders`],
  ["POST", `/iserver/account/${ACCOUNT}/orders%2Fwhatif`],
  ["POST", `/iserver/account/${ACCOUNT}/orders?whatif`],
  ["POST", `/iserver/account/${ACCOUNT}/orders/whatif`, { force: "1" }],
  ["POST", "/iserver/reply/abc-123"],
  ["POST", "/iserver/questions/suppress"],
  ["POST", "/iserver/questions/suppress/reset"],
  ["POST", "/iserver/notification"],
  ["POST", "/iserver/account"],
  ["POST", "/iserver/account/orders"],
  ["POST", `/iserver/account/${ACCOUNT}/alert`],
  ["DELETE", `/iserver/account/${ACCOUNT}/alert/1`],
  ["POST", "/iserver/auth/status"],
  ["POST", "/iserver/reauthenticate"],
  ["POST", "/iserver/marketdata/unsubscribeall"],
  ["POST", "/fyi/settings/1"],
  ["POST", "/ws"],
  ["GET", "/iserver/account/orders", { force: "true", filters: "x" }],
  ["GET", "/iserver/accounts/"],
  ["GET", "//iserver/accounts"],
  ["GET", "iserver/accounts"],
  ["GET", "/portfolio/du1234567/summary"],
  ["GET", `/portfolio/${ACCOUNT}/positions/100`],
  ["PUT", "/tickle"],
  ["GET", "/tickle"],
  ["GET", "/oauth/live_session_token"],
  ["POST", "/oauth/request_token"],
  ["POST", "/oauth/access_token"],
];

describe("order-path allowlist", () => {
  it("is the complete list of signable requests; the only order route that writes is what-if", () => {
    expect(Object.entries(routes).map(([id, r]) => `${r.method} ${id}`)).toEqual([
      "POST live_session_token",
      "POST ssodh_init",
      "POST tickle",
      "POST logout",
      "GET iserver_accounts",
      "GET portfolio_accounts",
      "GET portfolio_summary",
      "GET portfolio_ledger",
      "GET portfolio_positions",
      "GET live_orders",
      "GET trades",
      "GET stocks",
      "GET snapshot",
      "GET history",
      "POST whatif",
    ]);
    const orderRoutes = Object.values(routes).filter((r) => /order/.test(r.pattern.source));
    expect(orderRoutes.map((r) => `${r.method} ${r.pattern.source}`)).toEqual([
      "GET ^\\/iserver\\/account\\/orders$",
      "POST ^\\/iserver\\/account\\/[A-Z0-9]{1,32}\\/orders\\/whatif$",
    ]);
  });

  it("allows the read and what-if requests the tools use", () => {
    expect(resolve("POST", "/oauth/live_session_token")).toBe("live_session_token");
    expect(resolve("POST", "/iserver/auth/ssodh/init")).toBe("ssodh_init");
    expect(resolve("GET", "/iserver/account/orders", { force: "true" })).toBe("live_orders");
    expect(resolve("GET", `/portfolio/${ACCOUNT}/positions/9`)).toBe("portfolio_positions");
    expect(
      resolve("GET", "/iserver/marketdata/history", {
        conid: "1",
        period: "1y",
        bar: "1d",
        outsideRth: "false",
      }),
    ).toBe("history");
    expect(resolve("POST", `/iserver/account/${ACCOUNT}/orders/whatif`)).toBe("whatif");
  });

  it.each(forbiddenRequests)("rejects %s %s", (method, path, query) => {
    expect(() => resolve(method, path, query)).toThrow(WebError);
    try {
      resolve(method, path, query);
    } catch (e) {
      expect((e as WebError).detail.code).toBe("FORBIDDEN_ENDPOINT");
    }
  });

  it("never signs or sends a forbidden request from the HTTP client", async () => {
    const request = vi.fn<typeof fetch>();
    const authorize = vi.fn(async () => "OAuth x");
    const io: WebIO = { now: Date.now, sleep: async () => {}, random: (n) => new Uint8Array(n), request };
    for (const [method, path, query] of forbiddenRequests) {
      await expect(send(io, { method, path, query, body: {} } as Outbound, authorize)).rejects.toMatchObject({
        detail: { code: "FORBIDDEN_ENDPOINT" },
      });
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects a forbidden request in the session before any token or network work", async () => {
    const { server, session, store } = harness();
    await expect(
      session.request({ method: "POST", path: `/iserver/account/${ACCOUNT}/orders`, body: { orders: [] } }),
    ).rejects.toMatchObject({ detail: { code: "FORBIDDEN_ENDPOINT" } });
    await expect(session.request({ method: "POST", path: "/iserver/reply/abc" })).rejects.toMatchObject({
      detail: { code: "FORBIDDEN_ENDPOINT" },
    });
    expect(server.log).toEqual([]);
    expect(store.data.size).toBe(0);
  });
});
