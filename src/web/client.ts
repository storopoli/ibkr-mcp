import { resolve, type RouteId } from "./allowlist.ts";
import { forbidden, WebError } from "./errors.ts";
import { BASE_URL } from "./oauth.ts";

export type WebIO = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  request: typeof fetch;
  random: (bytes: number) => Uint8Array;
};
export const webRuntime: WebIO = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  request: (url, init) => fetch(url, init),
  random: (bytes) => crypto.getRandomValues(new Uint8Array(bytes)),
};
export type Outbound = {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
};
export type Reply = {
  route: RouteId;
  status: number;
  data: unknown;
  text: string;
  retryAfter: string | null;
};
export type Authorize = (method: string, url: string) => Promise<string>;
const MAX_BODY = 2 * 1024 * 1024;

async function readText(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "",
    size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return text + decoder.decode();
    size += chunk.value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      throw new WebError("RESPONSE_TOO_LARGE", "IBKR response exceeded 2 MiB.");
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
}

/** The only function that sends signed requests. The allowlist check runs before signing. */
export async function send(
  io: WebIO,
  req: Outbound,
  authorize: Authorize,
  timeoutMs = 15000,
): Promise<Reply> {
  const route = resolve(req.method, req.path, req.query);
  const url = BASE_URL + req.path;
  if (new URL(url).pathname !== new URL(BASE_URL).pathname + req.path) throw forbidden(req.method, req.path);
  const authorization = await authorize(req.method, url);
  const query = new URLSearchParams(req.query ?? {}).toString();
  const headers: Record<string, string> = {
    Authorization: authorization,
    Accept: "*/*",
    "User-Agent": "ibkr-flex-mcp/0.2",
  };
  let body: string | undefined;
  if (req.method === "POST") {
    body = req.body === undefined ? "" : JSON.stringify(req.body);
    if (req.body !== undefined) headers["Content-Type"] = "application/json";
  }
  let response: Response;
  try {
    response = await io.request(query ? `${url}?${query}` : url, {
      method: req.method,
      headers,
      body,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new WebError("IBKR_UNAVAILABLE", "IBKR Web API did not respond.", {
      retryable: true,
      retry_after_s: 30,
    });
  }
  const text = await readText(response);
  let data: unknown = null;
  if (text)
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  return { route, status: response.status, data, text, retryAfter: response.headers.get("Retry-After") };
}
