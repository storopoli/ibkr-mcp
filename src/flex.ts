import { FlexError, retryable, type Failure, type Kind, type Range } from "./schema.ts";
import type { Environment } from "./web/config.ts";
import type { WebBackend } from "./web/durable.ts";
import { parseStatement, parseXML } from "./xml.ts";

export type Bindings = Omit<Env, "PUBLIC_ORIGIN"> & { PUBLIC_ORIGIN: string };
export type IO = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  request: typeof fetch;
  jitter: () => number;
  web?: (environment: Environment) => WebBackend;
};
export const runtime: IO = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  request: (url, init) => fetch(url, init),
  jitter: () => Math.floor(Math.random() * 251),
};
export const ids = { Snapshot: "QUERY_SNAPSHOT_ID", Income: "QUERY_INCOME_ID", Tax: "QUERY_TAX_ID" } as const;
export type Pending = { referenceCode: string; started_at: number };
export class PendingError extends FlexError {
  pending: Pending;
  constructor(
    pending: Pending,
    detail: Failure = {
      code: "FLEX_PENDING",
      message: "IBKR is generating the statement. Retry the same window.",
      ibkr_code: 1019,
      retryable: true,
      retry_after_s: 30,
    },
  ) {
    super(detail.code, detail.message, detail);
    this.pending = pending;
  }
}
function limited(seconds = 60) {
  return new FlexError("FLEX_RATE_LIMITED", "IBKR request budget exhausted.", {
    retryable: true,
    retry_after_s: Math.max(60, seconds),
  });
}
function unavailable() {
  return new FlexError("FLEX_UNAVAILABLE", "IBKR statement unavailable.", {
    retryable: true,
    retry_after_s: 30,
  });
}
function timeout() {
  return new FlexError("FLEX_TIMEOUT", "Flex request deadline reached.", {
    retryable: true,
    retry_after_s: 30,
  });
}
function brokerError(code: number) {
  const flags = { ibkr_code: code };
  if (code === 1012 || code === 1015) {
    const reason = code === 1012 ? "expired" : "invalid";
    return new FlexError(
      "FLEX_TOKEN_" + reason.toUpperCase(),
      "IBKR Flex token " + reason + ". Rotate the Flex token.",
      {
        ...flags,
        action:
          "Generate a new one-year token in Client Portal with the IP field blank. Run npx wrangler secret put FLEX_TOKEN, then call get_nlv with force_refresh=true.",
      },
    );
  }
  if (code === 1018) {
    const e = limited();
    e.detail.ibkr_code = code;
    return e;
  }
  if (code === 1019)
    return new FlexError("FLEX_PENDING", "Statement generation in progress.", {
      ...flags,
      retryable: true,
      retry_after_s: 30,
    });
  const known: Record<number, [string, string]> = {
    1013: ["FLEX_IP_RESTRICTED", "Check the Flex token IP restriction."],
    1014: ["FLEX_QUERY_INVALID", "Check the saved Activity query and its ID."],
    1016: ["FLEX_ACCOUNT_INVALID", "Check the account configured in Client Portal."],
    1017: ["FLEX_REFERENCE_INVALID", "The statement reference is invalid. Request a new report."],
    1025: ["FLEX_ACCESS_BLOCKED", "Too many failed attempts. Check the Flex configuration."],
  };
  if (known[code]) return new FlexError(...known[code], flags);
  if ((code >= 1001 && code <= 1009) || code === 1021)
    return new FlexError("FLEX_UNAVAILABLE", "IBKR could not provide a complete statement.", {
      ...flags,
      retryable: true,
      retry_after_s: 60,
    });
  return new FlexError("FLEX_ERROR", "Flex Web Service rejected the request.", flags);
}
export async function readBounded(stream: ReadableStream<Uint8Array> | null, limit: number) {
  const reader = stream?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let text = "",
    size = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) return text + decoder.decode();
    size += chunk.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new FlexError("REPORT_TOO_LARGE", "Size limit exceeded. Request fewer days.");
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
}
function errorCode(value: unknown) {
  const raw = Array.isArray(value) ? value[0] : value;
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  return /^\d{4}$/.test(text) ? Number(text) : undefined;
}
function referenceOf(value: unknown) {
  const text =
    typeof value === "string"
      ? value.trim()
      : typeof value === "number" && Number.isSafeInteger(value)
        ? String(value)
        : "";
  return /^\d+$/.test(text) ? text : "";
}
function serviceDocument(body: string) {
  const text = body.replace(/^\uFEFF/, "").trim();
  if (!text) throw unavailable();
  try {
    return parseXML(text);
  } catch (error) {
    if (!(error instanceof FlexError) || error.detail.code !== "SCHEMA_MISMATCH") throw error;
    if (
      /statement generation in progress|try again shortly|statement is incomplete|statement is not available/i.test(
        text,
      )
    )
      retryable("FLEX_PENDING", "IBKR is generating the statement. Retry.", { ibkr_code: 1019 });
    throw new FlexError("FLEX_UNAVAILABLE", "IBKR returned an unreadable response. Retry.", {
      retryable: true,
      retry_after_s: 30,
    });
  }
}
const HOST = "https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/";

// One budget spans all windows and both templates of a tax-year call.
export function client(env: Bindings, io: IO) {
  const deadline = io.now() + 45000;
  let next = 0,
    calls = 0;
  async function send(operation: "SendRequest" | "GetStatement", q: string, period?: Range, delay = 0) {
    if (calls >= 10) throw limited();
    const wait = Math.max(next - io.now(), delay);
    if (io.now() + wait >= deadline) throw timeout();
    if (wait > 0) await io.sleep(wait);
    if (io.now() >= deadline) throw timeout();
    next = io.now() + 1000;
    calls++;
    const params = new URLSearchParams({ t: env.FLEX_TOKEN, q, v: "3" });
    if (period) {
      params.set("fd", period.from.replaceAll("-", ""));
      params.set("td", period.to.replaceAll("-", ""));
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(10000, deadline - io.now()));
    try {
      const response = await io.request(HOST + operation + "?" + params, {
        method: "GET",
        signal: controller.signal,
        redirect: "error",
        cache: "no-store",
        headers: { "User-Agent": "ibkr-flex-mcp/1.0", Accept: "application/xml, text/xml, text/plain" },
      });
      if (response.status === 429) {
        const retry = response.headers.get("Retry-After") ?? "";
        const seconds = /^\d+$/.test(retry)
          ? Number(retry)
          : Math.ceil((Date.parse(retry) - io.now()) / 1000);
        throw limited(Number.isSafeInteger(seconds) ? seconds : 60);
      }
      if (response.status >= 500) throw unavailable();
      const doc = serviceDocument(await readBounded(response.body, 4 * 1024 * 1024));
      const reply = doc.FlexStatementResponse;
      const code = errorCode(reply?.ErrorCode);
      if (code) throw brokerError(code);
      if (!response.ok) throw unavailable();
      if (reply && reply.Status !== "Success") {
        const message = typeof reply.ErrorMessage === "string" ? reply.ErrorMessage : "";
        if (
          reply.Status === "Warn" ||
          /try again|in progress|incomplete|not ready|not available|shortly/i.test(message)
        )
          retryable("FLEX_PENDING", "IBKR could not provide the statement yet. Retry.");
        throw new FlexError("FLEX_ERROR", "Flex request failed.");
      }
      return doc;
    } catch (error) {
      if (error instanceof FlexError) throw error;
      throw controller.signal.aborted ? timeout() : unavailable();
    } finally {
      clearTimeout(timer);
    }
  }
  return async function fetchStatement<K extends Kind>(kind: K, period?: Range, resume?: Pending) {
    let pending = resume;
    for (;;) {
      if (!pending) {
        const started_at = io.now();
        const doc = await send("SendRequest", env[ids[kind]], period);
        if (doc.FlexQueryResponse)
          return parseStatement(doc.FlexQueryResponse, kind, env.IBKR_ACCOUNT_ID, period);
        const referenceCode = referenceOf(doc.FlexStatementResponse?.ReferenceCode);
        if (doc.FlexStatementResponse?.Status !== "Success" || !referenceCode)
          retryable("FLEX_PENDING", "IBKR did not return a statement reference. Retry.");
        pending = { referenceCode, started_at };
      }
      let restart = false;
      for (const delay of [1000, 2000, 4000, 8000, 8000]) {
        try {
          const doc = await send("GetStatement", pending.referenceCode, undefined, delay + io.jitter());
          if (doc.FlexQueryResponse)
            return parseStatement(doc.FlexQueryResponse, kind, env.IBKR_ACCOUNT_ID, period);
          if (doc.FlexStatementResponse)
            retryable("FLEX_PENDING", "IBKR is still preparing the statement. Retry.");
          retryable("FLEX_UNAVAILABLE", "IBKR returned an unexpected response. Retry.");
        } catch (e) {
          if (!(e instanceof FlexError)) throw e;
          if (e.detail.ibkr_code === 1019) continue;
          if (e.detail.ibkr_code === 1017 && resume) {
            restart = true;
            break;
          }
          if (e.detail.code === "FLEX_TIMEOUT" || e.detail.code === "FLEX_RATE_LIMITED") {
            throw new PendingError(pending, e.detail);
          }
          throw e;
        }
      }
      if (!restart) throw new PendingError(pending);
      resume = pending = undefined;
    }
  };
}
