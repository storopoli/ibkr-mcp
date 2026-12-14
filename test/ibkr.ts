import type { WebIO } from "../src/web/client.ts";
import {
  fromBase64,
  fromHex,
  modPow,
  parseDhParam,
  parseRsaPrivateKey,
  toBase64,
  toHex,
} from "../src/web/crypto.ts";
import { Session, type Store } from "../src/web/session.ts";
import { secrets, vectors } from "./vectors.ts";

export { secrets, vectors };

export const ACCOUNT = "DU1234567";

export class MemoryStore implements Store {
  data = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(key: string) {
    return structuredClone(this.data.get(key)) as T | undefined;
  }
  async put<T>(key: string, value: T) {
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string) {
    return this.data.delete(key);
  }
  async getAlarm() {
    return this.alarm;
  }
  async setAlarm(time: number) {
    this.alarm = time;
  }
  async deleteAlarm() {
    this.alarm = null;
  }
}

const enc = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
function parseAuthorization(header: string) {
  if (!header.startsWith("OAuth ")) throw new Error("not OAuth");
  return Object.fromEntries(
    header
      .slice(6)
      .split(", ")
      .map((p) => {
        const i = p.indexOf("=");
        return [p.slice(0, i), p.slice(i + 2, -1)];
      }),
  );
}
function serverBase(method: string, url: string, params: Record<string, string>, prepend = "") {
  const { oauth_signature: _s, realm: _r, ...rest } = params;
  const pairs = Object.keys(rest)
    .sort()
    .map((k) => `${k}=${rest[k]}`)
    .join("&");
  return `${prepend}${method}&${enc(url)}&${enc(pairs)}`;
}
async function publicKey() {
  const key = parseRsaPrivateKey(vectors.signature_key);
  const priv = await crypto.subtle.importKey(
    "pkcs8",
    key.pkcs8,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    true,
    ["sign"],
  );
  const { n, e } = (await crypto.subtle.exportKey("jwk", priv)) as JsonWebKey;
  return crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n, e },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
}
async function hmac(hash: string, key: Uint8Array, data: string | Uint8Array) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash }, false, ["sign"]);
  return new Uint8Array(
    await crypto.subtle.sign("HMAC", k, typeof data === "string" ? new TextEncoder().encode(data) : data),
  );
}

export type Logged = {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  time: number;
};
type Handler = (req: Logged, server: FakeIbkr) => { status?: number; body: unknown } | undefined;

/** A fake api.ibkr.com that verifies OAuth signatures the way IBKR describes them. */
export class FakeIbkr {
  time = Date.parse("2026-12-15T15:00:00Z");
  log: Logged[] = [];
  lst: string | null = null;
  authenticated = false;
  lstStatus: { status: number; body: string } | null = null;
  tamperLstSignature = false;
  overrides = new Map<string, Handler>();
  snapshotCalls = 0;
  #verify = publicKey();
  #secret = fromHex(vectors.decrypted_secret_hex);
  #group = parseDhParam(vectors.dh_param);

  io: WebIO = {
    now: () => this.time,
    sleep: async (ms) => {
      this.time += ms;
    },
    random: (n) => crypto.getRandomValues(new Uint8Array(n)),
    request: async (input, init) => this.#handle(new Request(input, init)),
  };
  paths() {
    return this.log.map((l) => `${l.method} ${l.path}`);
  }
  json(status: number, body: unknown) {
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }
  async #handle(request: Request) {
    const url = new URL(request.url);
    if (url.origin !== "https://api.ibkr.com" || !url.pathname.startsWith("/v1/api/"))
      throw new Error("bad host");
    const path = url.pathname.slice("/v1/api".length);
    const text = request.method === "POST" ? await request.text() : "";
    const entry: Logged = {
      method: request.method,
      path,
      query: Object.fromEntries(url.searchParams),
      body: text ? JSON.parse(text) : undefined,
      time: this.time,
    };
    this.log.push(entry);
    const params = parseAuthorization(request.headers.get("Authorization") ?? "");
    if (params.realm !== "limited_poa" || params.oauth_consumer_key !== vectors.consumer_key)
      return this.json(401, "bad");
    const signed = url.origin + url.pathname;
    if (path === "/oauth/live_session_token") {
      if (this.lstStatus) return this.json(this.lstStatus.status, this.lstStatus.body);
      const base = serverBase("POST", signed, params, toHex(this.#secret));
      const ok = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        await this.#verify,
        fromBase64(decodeURIComponent(params.oauth_signature!)),
        new TextEncoder().encode(base),
      );
      if (!ok || params.oauth_signature_method !== "RSA-SHA256")
        return this.json(401, { error: "invalid signature" });
      const b = 0x1234567890abcdefn;
      const k = modPow(BigInt("0x" + params.diffie_hellman_challenge), b, this.#group.prime);
      let hex = k.toString(16);
      if (hex.length % 2) hex = "0" + hex;
      if (parseInt(hex[0]!, 16) >= 8) hex = "00" + hex;
      const lst = await hmac("SHA-1", fromHex(hex), this.#secret);
      this.lst = toBase64(lst);
      this.authenticated = false;
      return this.json(200, {
        diffie_hellman_response: modPow(this.#group.generator, b, this.#group.prime).toString(16),
        live_session_token_signature: this.tamperLstSignature
          ? "0".repeat(40)
          : toHex(await hmac("SHA-1", lst, vectors.consumer_key)),
        live_session_token_expiration: this.time + 24 * 3600_000,
      });
    }
    if (!this.lst || params.oauth_signature_method !== "HMAC-SHA256") return this.json(401, "no session");
    const expected = toBase64(
      await hmac("SHA-256", fromBase64(this.lst), serverBase(request.method, signed, params)),
    );
    if (decodeURIComponent(params.oauth_signature!) !== expected)
      return this.json(401, { error: "bad signature" });
    const override = this.overrides.get(`${request.method} ${path}`)?.(entry, this);
    if (override) return this.json(override.status ?? 200, override.body);
    return this.#route(entry);
  }
  #route(req: Logged) {
    const auth = { authenticated: this.authenticated, competing: false, connected: true, message: "" };
    const bridge = () => this.json(400, { error: "Bad Request: no bridge", statusCode: 400 });
    switch (`${req.method} ${req.path}`) {
      case "POST /tickle":
        return this.json(200, { session: "abc", ssoExpires: 460000, iserver: { authStatus: auth } });
      case "POST /iserver/auth/ssodh/init":
        this.authenticated = true;
        return this.json(200, { ...auth, authenticated: true });
      case "POST /logout":
        this.lst = null;
        this.authenticated = false;
        return this.json(200, { status: true });
      case "GET /portfolio/accounts":
        return this.json(200, [
          {
            id: ACCOUNT,
            accountId: ACCOUNT,
            currency: "USD",
            type: "DEMO",
            tradingType: "STKCASH",
            accountTitle: "Paper",
          },
        ]);
      case `GET /portfolio/${ACCOUNT}/summary`:
        return this.json(200, {
          netliquidation: {
            amount: 100000.5,
            currency: "USD",
            isNull: false,
            timestamp: 1765800000000,
            value: null,
          },
          totalcashvalue: {
            amount: 25000,
            currency: "USD",
            isNull: false,
            timestamp: 1765800000000,
            value: null,
          },
          leverage: { amount: 0, currency: null, isNull: true, timestamp: 1765800000000, value: null },
        });
      case `GET /portfolio/${ACCOUNT}/ledger`:
        return this.json(200, {
          USD: {
            cashbalance: 25000,
            settledcash: 24000,
            netliquidationvalue: 100000.5,
            currency: "USD",
            timestamp: 1765800000,
          },
          BASE: {
            cashbalance: 25000,
            settledcash: 24000,
            netliquidationvalue: 100000.5,
            currency: "BASE",
            timestamp: 1765800000,
          },
        });
      case `GET /portfolio/${ACCOUNT}/positions/0`:
        return this.json(200, [
          {
            acctId: ACCOUNT,
            conid: 756733,
            contractDesc: "SPY",
            position: 5,
            mktPrice: 600.1,
            mktValue: 3000.5,
            currency: "USD",
            avgCost: 500,
            avgPrice: 500,
            realizedPnl: 0,
            unrealizedPnl: 500.5,
            assetClass: "STK",
          },
        ]);
      case "GET /iserver/accounts":
        if (!this.authenticated) return bridge();
        return this.json(200, { accounts: [ACCOUNT], selectedAccount: ACCOUNT, isPaper: true });
      case "GET /iserver/account/orders":
        if (!this.authenticated) return bridge();
        return this.json(200, {
          orders: [
            {
              acct: ACCOUNT,
              conid: 756733,
              orderId: 42,
              ticker: "SPY",
              side: "BUY",
              orderType: "Limit",
              status: "Submitted",
              timeInForce: "DAY",
              totalSize: 1,
              filledQuantity: 0,
              remainingQuantity: 1,
              price: "590.00",
              orderDesc: "Buy 1 Limit 590.00, Day",
            },
            { acct: "DU9999999", conid: 1, orderId: 43, ticker: "OTHER" },
          ],
          snapshot: true,
        });
      case "GET /iserver/account/trades":
        if (!this.authenticated) return bridge();
        return this.json(200, [
          {
            execution_id: "0001",
            symbol: "SPY",
            side: "B",
            size: 1,
            price: "600.10",
            commission: "1.00",
            net_amount: 600.1,
            account: ACCOUNT,
            conid: 756733,
            sec_type: "STK",
            trade_time_r: 1765800000000,
          },
        ]);
      case "GET /trsrv/stocks":
        return this.json(200, {
          [req.query.symbols!]: [
            {
              name: "VANGUARD TOTAL STOCK MKT ETF",
              assetClass: "STK",
              contracts: [
                { conid: 12340, exchange: "ARCA", isUS: true },
                { conid: 99, exchange: "MEXI", isUS: false },
              ],
            },
          ],
        });
      case "GET /iserver/marketdata/snapshot": {
        if (!this.authenticated) return bridge();
        this.snapshotCalls++;
        const conids = req.query.conids!.split(",").map(Number);
        if (this.snapshotCalls === 1)
          return this.json(
            200,
            conids.map((conid) => ({ conid, conidEx: String(conid) })),
          );
        return this.json(
          200,
          conids.map((conid) => ({
            conid,
            "31": "C300.25",
            "55": "VTI",
            "84": "300.20",
            "86": "300.30",
            "7741": "299.00",
            "7762": "1234567",
            "6509": "DPB",
            _updated: 1765800000000,
          })),
        );
      }
      case "GET /iserver/marketdata/history":
        if (!this.authenticated) return bridge();
        return this.json(200, {
          symbol: "VTI",
          text: "VANGUARD TOTAL STOCK MKT ETF",
          mdAvailability: "S",
          data: [
            { o: 298, c: 299, h: 300, l: 297, v: 10000, t: Date.parse("2026-12-11T14:30:00Z") },
            { o: 299, c: 300.25, h: 301, l: 298.5, v: 12000, t: Date.parse("2026-12-14T14:30:00Z") },
          ],
        });
      case `POST /iserver/account/${ACCOUNT}/orders/whatif`:
        if (!this.authenticated) return bridge();
        return this.json(200, {
          amount: { amount: "3,002.50 USD (10 Shares)", commission: "1 USD", total: "3,003.50 USD" },
          equity: { current: "100,000", change: "-1", after: "99,999" },
          initial: { current: "0", change: "0", after: "0" },
          maintenance: { current: "0", change: "0", after: "0" },
          position: { current: "0", change: "10", after: "10" },
          warn: null,
          error: null,
        });
    }
    return this.json(404, { error: "not found" });
  }
}

export function harness(env: Record<string, unknown> = secrets, store = new MemoryStore()) {
  const server = new FakeIbkr();
  const session = new Session("paper", env, store, server.io);
  return { server, session, store };
}
