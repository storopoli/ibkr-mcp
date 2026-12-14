import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { inputs, outputs, envelope } from "../src/schema.ts";
import { webInputs } from "../src/web/schema.ts";

/** ibkr_web_logout closes the IBKR session; every other tool is read-only. No tool can place orders. */
export const notReadOnly = ["ibkr_web_logout"];
function verify(tools: { name: string; annotations?: { readOnlyHint?: boolean } }[], status: unknown) {
  const expected = [...Object.keys(inputs), ...Object.keys(webInputs)].sort();
  if (
    tools
      .map((t) => t.name)
      .sort()
      .join() !== expected.join() ||
    tools.some((t) => !t.annotations?.readOnlyHint !== notReadOnly.includes(t.name))
  )
    throw new Error("Unexpected tool list");
  outputs.get_status.parse(status);
}
export async function probe(url: URL, token: string, send: typeof fetch) {
  const headers = { Authorization: "Bearer " + token };
  const unauth = await send(url, { method: "POST", redirect: "error" });
  if (unauth.status !== 401) throw new Error("Expected unauthenticated request to fail");
  let id = 0;
  async function rpc(method: string, params: object) {
    const notify = method === "notifications/initialized";
    const response = await send(url, {
      method: "POST",
      redirect: "error",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(id ? { "MCP-Protocol-Version": "2025-06-18" } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", method, params, ...(notify ? {} : { id: ++id }) }),
    });
    if (notify && response.status === 202) return;
    if (response.status !== 200) throw new Error("Unexpected MCP response");
    const text = await response.text();
    const messages = text.startsWith("{")
      ? [text]
      : text
          .split("\n")
          .filter((x) => x.startsWith("data:"))
          .map((x) => x.slice(5));
    const reply = messages.map((x) => JSON.parse(x)).find((msg) => msg.id === id);
    if (!reply?.result) throw new Error("Missing MCP result");
    return reply.result;
  }
  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke", version: "1" },
  });
  if (init.protocolVersion !== "2025-06-18") throw new Error("Unexpected negotiated protocol");
  await rpc("notifications/initialized", {});
  const list = await rpc("tools/list", {});
  const call = { name: "get_status", arguments: {} };
  const status = await rpc("tools/call", call);
  verify(list.tools, status.structuredContent.data);
  const client = new Client(
    { name: "smoke", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(url, { requestInit: { headers, redirect: "error" }, fetch: send }),
    );
    const { tools } = await client.listTools();
    const result = await client.callTool(call);
    verify(tools, envelope(outputs.get_status).parse(result.structuredContent).data);
  } finally {
    await client.close();
  }
}
