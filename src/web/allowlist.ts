import { forbidden } from "./errors.ts";

const ACCOUNT = "[A-Z0-9]{1,32}";
type Route = {
  method: "GET" | "POST";
  pattern: RegExp;
  query?: readonly string[];
  /** Minimum spacing between calls, from IBKR's published pacing limits plus a safety margin. */
  interval?: number;
};
/**
 * The complete set of IBKR Web API requests this Worker can sign. Anything else, including every
 * order placement, modification, cancellation, reply-confirmation and settings endpoint, is
 * rejected before a signature is computed.
 */
export const routes = {
  live_session_token: { method: "POST", pattern: /^\/oauth\/live_session_token$/, interval: 1000 },
  ssodh_init: { method: "POST", pattern: /^\/iserver\/auth\/ssodh\/init$/, interval: 1000 },
  tickle: { method: "POST", pattern: /^\/tickle$/, interval: 1100 },
  logout: { method: "POST", pattern: /^\/logout$/ },
  iserver_accounts: { method: "GET", pattern: /^\/iserver\/accounts$/ },
  portfolio_accounts: { method: "GET", pattern: /^\/portfolio\/accounts$/, interval: 5250 },
  portfolio_summary: { method: "GET", pattern: new RegExp(`^/portfolio/${ACCOUNT}/summary$`) },
  portfolio_ledger: { method: "GET", pattern: new RegExp(`^/portfolio/${ACCOUNT}/ledger$`) },
  portfolio_positions: { method: "GET", pattern: new RegExp(`^/portfolio/${ACCOUNT}/positions/\\d{1,2}$`) },
  live_orders: { method: "GET", pattern: /^\/iserver\/account\/orders$/, query: ["force"], interval: 5250 },
  trades: { method: "GET", pattern: /^\/iserver\/account\/trades$/, query: ["days"], interval: 5250 },
  stocks: { method: "GET", pattern: /^\/trsrv\/stocks$/, query: ["symbols"] },
  snapshot: { method: "GET", pattern: /^\/iserver\/marketdata\/snapshot$/, query: ["conids", "fields"] },
  history: {
    method: "GET",
    pattern: /^\/iserver\/marketdata\/history$/,
    query: ["conid", "period", "bar", "outsideRth"],
    interval: 1250,
  },
  whatif: { method: "POST", pattern: new RegExp(`^/iserver/account/${ACCOUNT}/orders/whatif$`) },
} as const satisfies Record<string, Route>;
export type RouteId = keyof typeof routes;

export function resolve(method: string, path: string, query: Record<string, string> = {}): RouteId {
  if (!/^(\/[A-Za-z0-9_]+)+$/.test(path)) throw forbidden(method, path);
  for (const [id, route] of Object.entries(routes) as [RouteId, Route][]) {
    if (route.method !== method || !route.pattern.test(path)) continue;
    const allowed: readonly string[] = route.query ?? [];
    if (Object.keys(query).some((k) => !allowed.includes(k))) throw forbidden(method, path + "?…");
    return id;
  }
  throw forbidden(method, path);
}
