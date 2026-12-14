import { createMcpHandler, hostHeaderValidationResponse, McpServer } from "@modelcontextprotocol/server";
import { cache, digest } from "./cache.ts";
import { ids, readBounded, runtime, type Bindings, type IO } from "./flex.ts";
import { period } from "./periods.ts";
import { annual, deposits, interest } from "./reports.ts";
import { envelope, FlexError, inputs, kinds, outputs, type Tool } from "./schema.ts";
import { defaultEnvironment, environments, type Environment } from "./web/config.ts";
import type { WebBackend } from "./web/durable.ts";
import { webEnvelope, webInputs, webOutputs, type WebResult, type WebTool } from "./web/schema.ts";
import { webDescriptions } from "./web/tools.ts";

export { IbkrSession } from "./web/durable.ts";

const descriptions: Record<Tool, string> = {
  get_nlv: "Latest end-of-day net liquidation value, cash and positions in account base currency.",
  get_positions:
    "Latest end-of-day holdings in local currency with signed base valuations and allocation percentages.",
  get_cash: "End-of-day trade-date cash, settled and unsettled balances and accrued interest by currency.",
  get_interest:
    "Accrued and posted interest and withholding. Supply month YYYY-MM or inclusive from/to dates (1–365 completed days).",
  get_trades: "Executions including FX for inclusive from/to dates (1–365 completed days).",
  get_deposits: "Cash flows and separate FX conversions for inclusive from/to dates (1–365 completed days).",
  get_tax_year:
    "Calendar-year activity summary in base currency. Current year through yesterday. Reconcile with official tax documents.",
  get_status: "Last observed Flex token health and query cache status. Does not contact IBKR.",
};
type Args = { force_refresh?: boolean; from?: string; to?: string; month?: string; year?: number };
async function execute(name: Tool, args: Args, env: Bindings, io: IO = runtime) {
  const force = args.force_refresh ?? false;
  const store = cache(env, io);
  async function project() {
    switch (name) {
      case "get_status":
        return store.status();
      case "get_nlv":
        return (await store.get("Snapshot", undefined, force)).nlv;
      case "get_positions":
        return (await store.get("Snapshot", undefined, force)).positions;
      case "get_cash":
        return (await store.get("Snapshot", undefined, force)).cash;
    }
    const p = period(args, io.now());
    if (name === "get_tax_year") return annual(store, p, args.year!, force);
    if (name === "get_trades") {
      const t = await store.get("Tax", p, force);
      return { ...p, currency: t.currency, trades: t.trades };
    }
    const i = await store.get("Income", p, force);
    return name === "get_interest" ? interest(i, p, store.warnings) : deposits(i, p, store.warnings);
  }
  try {
    const data = outputs[name].parse(await project());
    const sources = store.sources.sort(
      (a, b) => a.from.localeCompare(b.from) || a.query.localeCompare(b.query),
    );
    const result = { ok: true, data, sources, warnings: [...store.warnings] };
    if (new TextEncoder().encode(JSON.stringify(result)).length > 256 * 1024)
      throw new FlexError(
        "RESULT_TOO_LARGE",
        "Tool result exceeds 256 KiB. Try a smaller date range where applicable.",
      );
    return result;
  } catch (e) {
    return {
      ok: false,
      error:
        e instanceof FlexError
          ? e.detail
          : {
              code: "INTERNAL_ERROR",
              message: "The report could not be processed.",
              retryable: false,
            },
    };
  }
}
function tooLarge(result: unknown) {
  return new TextEncoder().encode(JSON.stringify(result)).length > 256 * 1024;
}
async function executeWeb(
  name: WebTool,
  args: { environment?: string },
  env: Bindings,
  io: IO,
): Promise<WebResult> {
  const environment = (args.environment ?? defaultEnvironment(env)) as Environment;
  if (!environments.includes(environment))
    return {
      ok: false,
      error: { code: "INVALID_ARGUMENTS", message: "Unknown environment.", retryable: false },
    };
  try {
    const backend: WebBackend =
      io.web?.(environment) ?? env.IBKR_SESSION.get(env.IBKR_SESSION.idFromName(environment));
    const result = await backend.run({ environment, tool: name, args });
    if (result.ok && tooLarge(result))
      return {
        ok: false,
        environment,
        error: { code: "RESULT_TOO_LARGE", message: "Tool result exceeds 256 KiB.", retryable: false },
      };
    return result;
  } catch {
    return {
      ok: false,
      environment,
      error: {
        code: "SESSION_UNAVAILABLE",
        message: "The IBKR session service is unavailable.",
        retryable: true,
      },
    };
  }
}
function buildServer(env: Bindings, io: IO) {
  const server = new McpServer({ name: "ibkr-flex-mcp", version: "0.2.0" });
  for (const name of Object.keys(inputs) as Tool[]) {
    server.registerTool(
      name,
      {
        description: descriptions[name],
        inputSchema: inputs[name],
        outputSchema: envelope(outputs[name]),
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      async (args: Args) => {
        const result = await execute(name, args, env, io);
        return {
          structuredContent: result,
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          isError: !result.ok,
        };
      },
    );
  }
  for (const name of Object.keys(webInputs) as WebTool[]) {
    server.registerTool(
      name,
      {
        description: webDescriptions[name],
        inputSchema: webInputs[name],
        outputSchema: webEnvelope(webOutputs[name]),
        annotations:
          name === "ibkr_web_logout"
            ? { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
            : { readOnlyHint: true, destructiveHint: false },
      },
      async (args: { environment?: string }) => {
        const result = await executeWeb(name, args, env, io);
        return {
          structuredContent: result,
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          isError: !result.ok,
        };
      },
    );
  }
  return server;
}
async function route(request: Request, env: Bindings, io: IO) {
  const url = new URL(request.url);
  if (url.pathname !== "/mcp" || url.search) return new Response(null, { status: 404 });
  if (!env.PUBLIC_ORIGIN || !env.MCP_AUTH_TOKEN?.trim()) return new Response(null, { status: 503 });
  const origin = request.headers.get("Origin");
  if (
    url.origin !== env.PUBLIC_ORIGIN ||
    (origin !== null && origin !== env.PUBLIC_ORIGIN) ||
    hostHeaderValidationResponse(request, [url.hostname])
  )
    return new Response(null, { status: 403 });
  const token = /^Bearer ([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!token || !crypto.subtle.timingSafeEqual(await digest(token), await digest(env.MCP_AUTH_TOKEN)))
    return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  if (
    !env.IBKR_ACCOUNT_ID?.trim() ||
    !env.FLEX_TOKEN?.trim() ||
    !kinds.every((k) => /^\d+$/.test(env[ids[k]] ?? ""))
  )
    return new Response(null, { status: 503 });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  let body: string;
  try {
    body = await readBounded(request.body, 65536);
  } catch (e) {
    return new Response(null, { status: e instanceof FlexError ? 413 : 400 });
  }
  const headers = new Headers(request.headers);
  headers.delete("Authorization");
  headers.delete("Content-Length");
  const handler = createMcpHandler(() => buildServer(env, io), { legacy: "stateless" });
  return handler.fetch(new Request(request, { headers, body }));
}
export async function handle(request: Request, env: Bindings, io: IO = runtime) {
  try {
    const result = await route(request, env, io);
    const response = new Response(result.body, result);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch {
    return new Response(null, { status: 500, headers: { "Cache-Control": "private, no-store" } });
  }
}
export default { fetch: (req: Request, env: Env) => handle(req, env) } satisfies ExportedHandler<Env>;
