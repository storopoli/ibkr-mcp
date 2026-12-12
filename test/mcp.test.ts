import { describe, it, expect } from "vitest";
import { env, exports as worker } from "cloudflare:workers";
import { probe } from "../scripts/probe.ts";
import { handle } from "../src/index.ts";
import { inputs } from "../src/schema.ts";
import { mock, success, snapshot, failure, dates, income, tax } from "./fixtures.ts";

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
  it("supports stateless initialization and all eight tool schemas", async () => {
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
    expect(list.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(Object.keys(inputs).sort());
    for (const t of list.result.tools) {
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t.outputSchema.properties.ok.type).toBe("boolean");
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
