import { describe, it, expect } from "vitest";
import { env, exports as worker } from "cloudflare:workers";
import { notReadOnly, probe } from "../scripts/probe.ts";
import type { Bindings } from "../src/flex.ts";
import { handle } from "../src/index.ts";
import { inputs } from "../src/schema.ts";
import { webInputs } from "../src/web/schema.ts";
import { Session } from "../src/web/session.ts";
import { executeWeb } from "../src/web/tools.ts";
import { mock, success, snapshot, failure, dates, income, tax } from "./fixtures.ts";
import { ACCOUNT, harness, MemoryStore, secrets } from "./ibkr.ts";

function request(body: unknown, extra: Record<string, string> = {}, method = "POST") {
  return new Request("https://test.example/mcp", {
    method,
    headers: {
      Host: "test.example",
      Authorization: "Bearer mock-bearer",
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...extra,
    },
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
}
async function rpc(response: Response) {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(
    text.startsWith("{")
      ? text
      : text
          .split("\n")
          .find((x) => x.startsWith("data:"))!
          .slice(5),
  );
}
const call = (name: string, args = {}) => ({
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: { name, arguments: args },
});
describe("Streamable HTTP", () => {
  it("authenticates, checks origin and host, and restricts methods and body size", async () => {
    for (const [req, status] of [
      [request({}, { Authorization: "" }), 401],
      [request({}, { Authorization: "Bearer wrong" }), 401],
      [request({}, { Origin: "https://other.example" }), 403],
      [request({}, { Host: "other.example" }), 403],
      [request({}, {}, "GET"), 405],
      [request("x".repeat(65536)), 413],
      [new Request("https://test.example/mcp?token=wrong"), 404],
    ] as const) {
      const res = await handle(req, env);
      expect(res.status).toBe(status);
      expect(res.headers.get("Cache-Control")).toContain("no-store");
    }
  });
  it("supports stateless initialization and all tool schemas", async () => {
    const init = await rpc(
      await handle(
        request({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          },
        }),
        env,
      ),
    );
    expect(init.result.protocolVersion).toBe("2025-06-18");
    const headers = { "MCP-Protocol-Version": "2025-06-18" };
    expect(
      (await handle(request({ jsonrpc: "2.0", method: "notifications/initialized" }, headers), env)).status,
    ).toBe(202);
    const list = await rpc(
      await handle(request({ jsonrpc: "2.0", id: 1, method: "tools/list" }, headers), env),
    );
    expect(list.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(
      [...Object.keys(inputs), ...Object.keys(webInputs)].sort(),
    );
    for (const t of list.result.tools) {
      expect(t.annotations.readOnlyHint).toBe(!notReadOnly.includes(t.name));
      expect(t.annotations.destructiveHint).toBe(false);
      expect(t.outputSchema.properties.ok.type).toBe("boolean");
      expect(t.name).not.toMatch(/place|modify|cancel|submit|reply|confirm/);
    }
  });
  it("serves data and safe tool errors with text parity", async () => {
    const { bindings, io } = mock(success, snapshot, failure(1012));
    const invoke = async (name: string, args = {}) =>
      (await rpc(await handle(request(call(name, args)), bindings, io))).result;
    const result = await invoke("get_nlv");
    expect(result.structuredContent.data.nlv).toBe("1000");
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    const fail = await invoke("get_nlv", { force_refresh: true });
    expect(fail.isError).toBe(true);
    expect(fail.structuredContent.error.ibkr_code).toBe(1012);
    expect(JSON.stringify(fail)).not.toContain("REDACTED");
    const status = await invoke("get_status");
    expect(status.structuredContent.data.token_health).toBe("expired");
  });
});

describe("IBKR Web API tools", () => {
  it("serve structured results through MCP with text parity", async () => {
    const { bindings, io, calls } = mock();
    const { server, session } = harness();
    const web = { ...bindings, ...secrets } as Bindings;
    const environments: string[] = [];
    io.web = (environment) => {
      environments.push(environment);
      const s =
        environment === "paper" ? session : new Session(environment, web, new MemoryStore(), server.io);
      return { run: ({ tool, args }) => executeWeb(s, tool, args, web) };
    };
    const invoke = async (name: string, args = {}) =>
      (await rpc(await handle(request(call(name, args)), web, io))).result;
    const summary = await invoke("ibkr_account_summary");
    expect(summary.isError).toBeFalsy();
    expect(summary.structuredContent).toMatchObject({
      ok: true,
      environment: "paper",
      data: { account: { id: ACCOUNT } },
    });
    expect(JSON.parse(summary.content[0].text)).toEqual(summary.structuredContent);
    const preview = await invoke("ibkr_order_preview", {
      conid: 12340,
      side: "BUY",
      quantity: 1,
      limit_price: 300,
    });
    expect(preview.structuredContent.data).toMatchObject({
      submitted: false,
      proposed_order: { body: { orders: [{ orderType: "LMT" }] } },
    });
    const live = await invoke("ibkr_account_summary", { environment: "live" });
    expect(live.isError).toBe(true);
    expect(live.structuredContent).toMatchObject({ environment: "live", error: { code: "NOT_CONFIGURED" } });
    expect(environments).toEqual(["paper", "paper", "live"]);
    const bad = await rpc(
      await handle(request(call("ibkr_quote", { conids: [1], environment: "prod" })), web, io),
    );
    expect(bad.error || bad.result.isError).toBeTruthy();
    expect(server.paths().some((p) => /^POST \/iserver\/account\/[^/]+\/orders$/.test(p))).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("route through the IbkrSession Durable Object and report missing credentials without network", async () => {
    const invoke = async (name: string, args = {}) =>
      (await rpc(await handle(request(call(name, args)), env))).result;
    const status = await invoke("ibkr_web_status", { verify: true });
    expect(status.structuredContent).toMatchObject({
      ok: true,
      environment: "paper",
      data: {
        config: { consumer_key: "missing" },
        diagnosis: "OAuth credentials for paper are not configured.",
        environments: {
          paper: { configured: false },
          live: { configured: false },
          testcons: { configured: false },
        },
      },
    });
    const summary = await invoke("ibkr_account_summary", { environment: "live" });
    expect(summary.structuredContent).toMatchObject({
      ok: false,
      environment: "live",
      error: { code: "NOT_CONFIGURED" },
    });
    expect(summary.structuredContent.error.action).toContain("IBKR_LIVE_CONSUMER_KEY");
  });
});

it("runs the operator smoke test against the Worker entry point", async () => {
  await probe(new URL("https://test.example/mcp"), "mock-bearer", async (url, init) => {
    const req = new Request(url, init);
    req.headers.set("Host", "test.example");
    return worker.default.fetch(req);
  });
});

const annual = (body: string) => body.replaceAll("20250301", "20250101").replaceAll("20250331", "20251231");

it.each([
  '<FIFOPerformanceSummaryUnderlying symbol="" assetCategory="" description="Total (All Assets)" totalRealizedPnl="10" totalUnrealizedPnl="3"/>',
  '<FIFOPerformanceSummaryUnderlying symbol="" assetCategory="STK" conid="" description="TOTAL Stocks" totalRealizedPnl="10" totalUnrealizedPnl="3"/>',
  '<FIFOPerformanceSummaryUnderlying symbol="" assetCategory="" conid="" totalRealizedPnl="10" totalUnrealizedPnl="3"/>',
])("get_tax_year counts only underlying P&L when IBKR includes a summary row %#", async (summary) => {
  const report = annual(tax).replace(
    /<FIFOPerformanceSummaryInBase>[\s\S]*?<\/FIFOPerformanceSummaryInBase>/,
    `<FIFOPerformanceSummaryInBase>
      <FIFOPerformanceSummaryUnderlying symbol="DEMO" assetCategory="STK" conid="00042"
        description="Total Market Fund" totalRealizedPnl="15" totalUnrealizedPnl="4"/>
      <FIFOPerformanceSummaryUnderlying symbol="DEMO2" assetCategory="STK"
        totalRealizedPnl="-5" totalUnrealizedPnl="-1"/>
      ${summary}
    </FIFOPerformanceSummaryInBase>`,
  );
  const { bindings, io } = mock(success, report, success, annual(income));
  const reply = await rpc(await handle(request(call("get_tax_year", { year: 2025 })), bindings, io));
  expect(reply.result.structuredContent.data).toMatchObject({
    realized_pnl: "10",
    unrealized_pnl_at_end: "3",
  });
});

it("serves all financial tools via JSON-RPC with shared caches", async () => {
  const { bindings, io, calls } = mock(
    success,
    snapshot,
    success,
    income,
    success,
    tax,
    success,
    annual(tax),
    success,
    annual(income),
  );
  const invoke = async (name: string, args = {}) => {
    const reply = await rpc(await handle(request(call(name, args)), bindings, io));
    expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
    return reply.result.structuredContent;
  };
  expect((await invoke("get_positions")).data.positions.length).toBe(1);
  expect((await invoke("get_cash")).sources[0].cache_hit).toBe(true);
  expect((await invoke("get_nlv")).data.nlv).toBe("1000");
  expect((await invoke("get_interest", { month: "2025-03" })).data.base.accrued).toBe("1");
  expect((await invoke("get_deposits", dates)).data.net_external_flow_base).toBe("50.01");
  expect((await invoke("get_trades", dates)).data.trades[0].fx_rate_to_base).toBe("1.1");
  expect((await invoke("get_tax_year", { year: 2025 })).data.realized_pnl).toBe("20.9");
  expect(calls.length).toBe(10);
});

it("reports clipped dates without leaking data or caching the partial report", async () => {
  const { bindings, io, calls } = mock(success, income.replaceAll("20250301", "20250302"), success, income);
  const req = () => handle(request(call("get_interest", { month: "2025-03" })), bindings, io);
  const failure = await rpc(await req());
  expect(failure.result.structuredContent.error).toMatchObject({
    code: "INCOMPLETE_RANGE",
    requested: dates,
    returned: { from: "2025-03-02", to: dates.to },
  });
  const result = await rpc(await req());
  expect(result.result.structuredContent.data.base.received).toBe("2");
  expect(calls).toHaveLength(4);
});

it("rejects bad arguments and configuration without outbound I/O", async () => {
  const { bindings, io, calls } = mock();
  for (const payload of [
    call("get_interest", {}),
    call("get_trades", { from: "2025-03-01", to: "2025-02-01" }),
    call("get_nlv", { query_id: "111" }),
  ]) {
    const reply = await rpc(await handle(request(payload), bindings, io));
    expect(reply.error || reply.result.isError).toBeTruthy();
  }
  expect((await handle(request(call("get_nlv")), { ...bindings, MCP_AUTH_TOKEN: "" }, io)).status).toBe(503);
  expect(calls).toHaveLength(0);
});
