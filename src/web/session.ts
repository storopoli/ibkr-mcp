import { today } from "../periods.ts";
import { resolve, routes } from "./allowlist.ts";
import { send, type Outbound, type Reply, type WebIO } from "./client.ts";
import {
  configError,
  loadCredentials,
  type Credentials,
  type Environment,
  type Loaded,
  type SecretSource,
} from "./config.ts";
import { randomBig } from "./crypto.ts";
import { WebError, type WebFailure } from "./errors.ts";
import {
  computeLiveSessionToken,
  dhChallenge,
  nonce,
  signLiveSessionTokenRequest,
  signRequest,
  timestamp,
  validateLiveSessionToken,
} from "./oauth.ts";

/** Durable storage subset used by the session; DurableObjectStorage satisfies it. */
export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}
type Lst = { token: string; obtained_at: number; expires_at: number };
type Brokerage = { authenticated: boolean; primed: boolean; checked_at: number };
type Pause = {
  code: string;
  message: string;
  action?: string;
  http_status?: number;
  at: number;
  until: number;
};
type Inits = { day: string; count: number; last_at: number };
type LastError = { at: number; code: string; http_status: number | null };
type Options = { bridgeRetry?: boolean; authRetry?: boolean; memoMs?: number };
type AuthStatus = { authenticated?: unknown; competing?: unknown; connected?: unknown };

export const timing = {
  tickleEvery: 60_000,
  idleAfter: 10 * 60_000,
  lstMargin: 5 * 60_000,
  globalGap: 125,
  maxWait: 6_000,
  initSettle: 3_000,
  brokerageFresh: 90_000,
  maxInitsPerDay: 6,
};
const MINUTE = 60_000;
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

function ibkrMessage(reply: Reply) {
  const data = record(reply.data);
  const raw =
    typeof data.error === "string"
      ? data.error
      : typeof data.message === "string"
        ? data.message
        : reply.text;
  return raw
    .replace(/[\u0000-\u001f]+/g, " ")
    .trim()
    .slice(0, 300);
}
const noBridge = (reply: Reply) =>
  (reply.status === 400 || reply.status === 503) && /no bridge/i.test(reply.text);

export class Session {
  #loaded?: Promise<Loaded>;
  #lstFlight?: Promise<Lst>;
  #brokerageFlight?: Promise<void>;
  #queue: Promise<unknown> = Promise.resolve();
  #next = new Map<string, number>();
  #globalNext = 0;
  #memo = new Map<string, { at: number; ttl: number; value: unknown }>();

  readonly environment: Environment;
  private readonly env: SecretSource;
  private readonly store: Store;
  private readonly io: WebIO;
  constructor(environment: Environment, env: SecretSource, store: Store, io: WebIO) {
    this.environment = environment;
    this.env = env;
    this.store = store;
    this.io = io;
  }

  loaded() {
    return (this.#loaded ??= loadCredentials(this.env, this.environment, this.io.random));
  }
  async credentials(): Promise<Credentials> {
    const { report, credentials } = await this.loaded();
    if (!credentials) throw configError(this.environment, report);
    return credentials;
  }

  async #pausedError() {
    const pause = await this.store.get<Pause>("pause");
    const now = this.io.now();
    if (!pause || pause.until <= now) return null;
    return new WebError(pause.code, pause.message, {
      retryable: pause.code !== "LST_VALIDATION_FAILED",
      retry_after_s: Math.ceil((pause.until - now) / 1000),
      action: pause.action,
      http_status: pause.http_status,
    });
  }
  async #pause(code: string, message: string, ms: number, extra: Partial<Pause> = {}) {
    const now = this.io.now();
    const pause: Pause = { code, message, at: now, until: now + ms, ...extra };
    await this.store.put("pause", pause);
    await this.#noteError(code, extra.http_status);
    return new WebError(code, message, {
      retryable: code !== "LST_VALIDATION_FAILED",
      retry_after_s: Math.ceil(ms / 1000),
      action: extra.action,
      http_status: extra.http_status,
    });
  }
  async #noteError(code: string, status?: number) {
    await this.store.put<LastError>("last_error", { at: this.io.now(), code, http_status: status ?? null });
  }

  /** Serialises every outbound call and enforces the global and per-endpoint pacing limits. */
  #send(req: Outbound, authorize: (method: string, url: string) => Promise<string>) {
    const run = async () => {
      const id = resolve(req.method, req.path, req.query);
      const interval = (routes[id] as { interval?: number }).interval ?? 0;
      const wait = Math.max(this.#globalNext, this.#next.get(id) ?? 0) - this.io.now();
      if (wait > timing.maxWait)
        throw new WebError("RATE_LIMITED", "IBKR pacing limit for this endpoint; request not sent.", {
          retryable: true,
          retry_after_s: Math.ceil(wait / 1000),
        });
      if (wait > 0) await this.io.sleep(wait);
      const sentAt = this.io.now();
      this.#globalNext = sentAt + timing.globalGap;
      if (interval) this.#next.set(id, sentAt + interval);
      return send(this.io, req, authorize);
    };
    const result = this.#queue.then(run, run);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async #lst(creds: Credentials): Promise<Lst> {
    const current = await this.store.get<Lst>("lst");
    if (current && current.expires_at - this.io.now() > timing.lstMargin) return current;
    return (this.#lstFlight ??= this.#createLst(creds).finally(() => {
      this.#lstFlight = undefined;
    }));
  }
  async #createLst(creds: Credentials): Promise<Lst> {
    const paused = await this.#pausedError();
    if (paused) throw paused;
    const { prepend } = await this.loaded();
    let a = 0n;
    while (a === 0n) a = randomBig(32, this.io.random);
    const challenge = dhChallenge(a, creds.dh);
    const reply = await this.#send(
      { method: "POST", path: "/oauth/live_session_token" },
      async (_m, url) =>
        (
          await signLiveSessionTokenRequest(
            creds,
            creds.signingKey,
            prepend!,
            url,
            challenge,
            nonce(this.io.random),
            timestamp(this.io.now()),
          )
        ).authorization,
    );
    if (reply.status === 401 && /invalid consumer/i.test(reply.text))
      throw await this.#pause(
        "CONSUMER_NOT_ACTIVATED",
        "IBKR answered 401 Invalid Consumer: the consumer key is not yet activated. New consumer keys take 1-2 business days to activate.",
        15 * MINUTE,
        {
          http_status: 401,
          action: `Live session token requests for ${this.environment} are paused for 15 minutes to avoid repeated failures. If the key should already be active, check that ${this.environment === "paper" ? "IBKR_CONSUMER_KEY" : "the consumer key secret"} matches the Self Service Portal and that paper and live credentials are not mixed.`,
        },
      );
    if (reply.status === 429) throw await this.#rateLimited(reply);
    if (reply.status >= 500)
      throw await this.#pause("IBKR_UNAVAILABLE", "IBKR could not issue a live session token.", MINUTE, {
        http_status: reply.status,
      });
    if (reply.status !== 200)
      throw await this.#pause(
        "OAUTH_REJECTED",
        `IBKR rejected the live session token request (${reply.status}): ${ibkrMessage(reply) || "no detail"}`,
        30 * MINUTE,
        {
          http_status: reply.status,
          action:
            "Check the access token, access token secret, signing key, encryption key and DH parameters registered in the Self Service Portal. Requests are paused for 30 minutes.",
        },
      );
    const data = record(reply.data);
    const { diffie_hellman_response: dh, live_session_token_signature: sig } = data;
    const expiration = data.live_session_token_expiration;
    let token: string | null = null;
    if (typeof dh === "string" && typeof sig === "string")
      try {
        const computed = await computeLiveSessionToken(a, dh, creds.dh, prepend!);
        if (await validateLiveSessionToken(computed, creds.consumerKey, sig)) token = computed;
      } catch {
        token = null;
      }
    if (!token)
      throw await this.#pause(
        "LST_VALIDATION_FAILED",
        "The computed live session token did not match IBKR's signature.",
        60 * MINUTE,
        {
          action:
            "The access token secret, encryption key or DH parameters do not match what IBKR holds. Re-check those secrets. Requests are paused for 60 minutes.",
        },
      );
    const now = this.io.now();
    const lst: Lst = {
      token,
      obtained_at: now,
      expires_at:
        typeof expiration === "number" && expiration > now
          ? Math.min(expiration, now + 24 * 60 * MINUTE)
          : now + 60 * MINUTE,
    };
    await Promise.all([
      this.store.put("lst", lst),
      this.store.delete("pause"),
      this.store.put<Brokerage>("brokerage", { authenticated: false, primed: false, checked_at: 0 }),
    ]);
    this.#memo.clear();
    return lst;
  }
  async #rateLimited(reply: Reply) {
    const retry = Number(reply.retryAfter);
    const ms = Math.max(15 * MINUTE, Number.isFinite(retry) ? retry * 1000 : 0);
    return this.#pause(
      "RATE_LIMITED",
      "IBKR returned 429 Too Many Requests; all requests are paused while the IP is in IBKR's penalty box.",
      ms,
      { http_status: 429 },
    );
  }

  /** Signed request with pacing, one LST refresh on 401 and one brokerage re-init on "no bridge". */
  async request(req: Outbound, options: Options = {}): Promise<unknown> {
    resolve(req.method, req.path, req.query);
    const key = options.memoMs ? JSON.stringify([req.method, req.path, req.query]) : "";
    const hit = key ? this.#memo.get(key) : undefined;
    if (hit && this.io.now() - hit.at < hit.ttl) return hit.value;
    const paused = await this.#pausedError();
    if (paused) throw paused;
    const creds = await this.credentials();
    const lst = await this.#lst(creds);
    const reply = await this.#send(req, async (method, url) => {
      const signed = await signRequest(
        creds,
        lst.token,
        method,
        url,
        nonce(this.io.random),
        timestamp(this.io.now()),
      );
      return signed.authorization;
    });
    if (reply.status >= 200 && reply.status < 300) {
      await this.store.put("last_ok", this.io.now());
      if (key) this.#memo.set(key, { at: this.io.now(), ttl: options.memoMs!, value: reply.data });
      return reply.data;
    }
    if (reply.status === 401 && options.authRetry !== false && this.io.now() - lst.obtained_at > MINUTE) {
      await this.store.delete("lst");
      return this.request(req, { ...options, authRetry: false });
    }
    if (noBridge(reply) && options.bridgeRetry !== false) {
      await this.store.put<Brokerage>("brokerage", { authenticated: false, primed: false, checked_at: 0 });
      await this.brokerage();
      return this.request(req, { ...options, bridgeRetry: false });
    }
    throw await this.#failure(reply);
  }
  async #failure(reply: Reply): Promise<WebError> {
    if (reply.status === 429) return this.#rateLimited(reply);
    if (reply.status === 401) {
      await this.store.delete("lst");
      return this.#pause(
        "OAUTH_UNAUTHORIZED",
        `IBKR rejected a request signed with a fresh live session token (401): ${ibkrMessage(reply) || "no detail"}`,
        5 * MINUTE,
        {
          http_status: 401,
          action: "Requests are paused for 5 minutes. Call ibkr_web_status with verify=true afterwards.",
        },
      );
    }
    let error: WebError;
    if (noBridge(reply))
      error = new WebError(
        "BROKERAGE_SESSION_UNAVAILABLE",
        "IBKR brokerage session is not available (no bridge).",
        {
          http_status: reply.status,
          retryable: true,
          retry_after_s: 30,
        },
      );
    else if (reply.status >= 500)
      error = new WebError(
        "IBKR_UNAVAILABLE",
        `IBKR Web API error ${reply.status}: ${ibkrMessage(reply) || "no detail"}`,
        {
          http_status: reply.status,
          retryable: true,
          retry_after_s: 30,
        },
      );
    else
      error = new WebError(
        "IBKR_REQUEST_REJECTED",
        `IBKR rejected the request (${reply.status}): ${ibkrMessage(reply) || "no detail"}`,
        {
          http_status: reply.status,
        },
      );
    await this.#noteError(error.detail.code, reply.status);
    return error;
  }

  /**
   * Ensures an authenticated brokerage session. /tickle is checked first; ssodh/init is only sent when
   * IBKR reports the session as unauthenticated, then /iserver/accounts after a settle delay.
   */
  brokerage() {
    return (this.#brokerageFlight ??= this.#brokerage().finally(() => {
      this.#brokerageFlight = undefined;
    }));
  }
  async #brokerage() {
    const state = await this.store.get<Brokerage>("brokerage");
    if (state?.authenticated && state.primed && this.io.now() - state.checked_at < timing.brokerageFresh)
      return;
    const tickle = record(await this.request({ method: "POST", path: "/tickle" }, { bridgeRetry: false }));
    const auth = record(record(tickle.iserver).authStatus) as AuthStatus;
    if (auth.authenticated === true && auth.competing !== true) {
      if (!state?.primed) await this.accounts(true);
      await this.store.put<Brokerage>("brokerage", {
        authenticated: true,
        primed: true,
        checked_at: this.io.now(),
      });
      return;
    }
    const day = today(this.io.now());
    const inits = await this.store.get<Inits>("inits");
    const count = inits?.day === day ? inits.count : 0;
    if (count >= timing.maxInitsPerDay)
      throw new WebError(
        "BROKERAGE_INIT_LIMIT",
        `The brokerage session was already initialised ${count} times today (New York date); not initialising again.`,
        {
          action:
            "Check for competing IBKR sessions (TWS, Client Portal, mobile) on the same username, then retry tomorrow or call ibkr_web_logout.",
        },
      );
    await this.store.put<Inits>("inits", { day, count: count + 1, last_at: this.io.now() });
    await this.request(
      { method: "POST", path: "/iserver/auth/ssodh/init", body: { publish: true, compete: true } },
      { bridgeRetry: false },
    );
    await this.io.sleep(timing.initSettle);
    const accounts = await this.accounts(true);
    if (!accounts.length)
      throw new WebError("BROKERAGE_NOT_READY", "IBKR has not finished opening the brokerage session.", {
        retryable: true,
        retry_after_s: 10,
      });
    await this.store.put<Brokerage>("brokerage", {
      authenticated: true,
      primed: true,
      checked_at: this.io.now(),
    });
  }
  /** GET /iserver/accounts, which IBKR requires before order, market data and what-if endpoints. */
  async accounts(fresh = false) {
    const key = "iserver_accounts";
    const hit = this.#memo.get(key);
    let data = !fresh && hit && this.io.now() - hit.at < hit.ttl ? hit.value : undefined;
    if (data === undefined) {
      data = await this.request({ method: "GET", path: "/iserver/accounts" }, { bridgeRetry: false });
      this.#memo.set(key, { at: this.io.now(), ttl: 10 * MINUTE, value: data });
    }
    const list = record(data).accounts;
    return Array.isArray(list) ? list.filter((a): a is string => typeof a === "string") : [];
  }
  wait(ms: number) {
    return this.io.sleep(ms);
  }
  async touch(brokerage: boolean) {
    await this.store.put("last_used", this.io.now());
    if (brokerage && (await this.store.getAlarm()) === null)
      await this.store.setAlarm(this.io.now() + timing.tickleEvery);
  }

  /** Keeps an in-use brokerage session alive with /tickle once a minute; stops after ten idle minutes. */
  async alarm() {
    const now = this.io.now();
    const [lst, state, lastUsed] = await Promise.all([
      this.store.get<Lst>("lst"),
      this.store.get<Brokerage>("brokerage"),
      this.store.get<number>("last_used"),
    ]);
    if (
      !lst ||
      lst.expires_at - now <= timing.lstMargin ||
      !state?.authenticated ||
      now - (lastUsed ?? 0) > timing.idleAfter
    )
      return;
    if (await this.#pausedError()) return;
    try {
      const tickle = record(
        await this.request({ method: "POST", path: "/tickle" }, { bridgeRetry: false, authRetry: false }),
      );
      const auth = record(record(tickle.iserver).authStatus) as AuthStatus;
      const authenticated = auth.authenticated === true && auth.competing !== true;
      await this.store.put<Brokerage>("brokerage", {
        authenticated,
        primed: authenticated && state.primed,
        checked_at: this.io.now(),
      });
      if (authenticated) await this.store.setAlarm(this.io.now() + timing.tickleEvery);
    } catch (e) {
      if (e instanceof WebError && e.detail.retryable && e.detail.code !== "RATE_LIMITED")
        await this.store.setAlarm(this.io.now() + timing.tickleEvery);
    }
  }

  async logout() {
    const lst = await this.store.get<Lst>("lst");
    let loggedOut = false;
    if (lst && lst.expires_at > this.io.now())
      try {
        const reply = record(
          await this.request({ method: "POST", path: "/logout" }, { bridgeRetry: false, authRetry: false }),
        );
        loggedOut = reply.status === true;
      } catch {
        loggedOut = false;
      }
    await Promise.all([
      this.store.delete("lst"),
      this.store.put<Brokerage>("brokerage", { authenticated: false, primed: false, checked_at: 0 }),
      this.store.deleteAlarm(),
    ]);
    this.#memo.clear();
    return { logged_out: loggedOut };
  }

  async status(verify: boolean) {
    let verification: {
      ok: boolean;
      brokerage_authenticated: boolean | null;
      error: WebFailure | null;
    } | null = null;
    const { report, credentials } = await this.loaded();
    if (verify && credentials)
      try {
        const tickle = record(
          await this.request({ method: "POST", path: "/tickle" }, { bridgeRetry: false }),
        );
        const auth = record(record(tickle.iserver).authStatus) as AuthStatus;
        verification = { ok: true, brokerage_authenticated: auth.authenticated === true, error: null };
      } catch (e) {
        verification = {
          ok: false,
          brokerage_authenticated: null,
          error:
            e instanceof WebError
              ? e.detail
              : { code: "INTERNAL_ERROR", message: "Verification failed.", retryable: false },
        };
      }
    const now = this.io.now();
    const [lst, state, pause, lastError, lastOk, inits, alarm] = await Promise.all([
      this.store.get<Lst>("lst"),
      this.store.get<Brokerage>("brokerage"),
      this.store.get<Pause>("pause"),
      this.store.get<LastError>("last_error"),
      this.store.get<number>("last_ok"),
      this.store.get<Inits>("inits"),
      this.store.getAlarm(),
    ]);
    const activePause = pause && pause.until > now ? pause : null;
    const consumerSeen = lst || lastOk ? "yes" : pause?.code === "CONSUMER_NOT_ACTIVATED" ? "no" : "unknown";
    const lstState = !lst ? "none" : lst.expires_at > now ? "valid" : "expired";
    let diagnosis: string;
    if (!report.configured) diagnosis = `OAuth credentials for ${this.environment} are not configured.`;
    else if (!report.complete)
      diagnosis = "OAuth credentials are incomplete or invalid: " + report.problems.join("; ");
    else if (activePause?.code === "CONSUMER_NOT_ACTIVATED")
      diagnosis =
        "Consumer key not yet activated: IBKR returned 401 Invalid Consumer. New keys take 1-2 business days.";
    else if (activePause)
      diagnosis = `Requests paused until ${iso(activePause.until)}: ${activePause.message}`;
    else if (verification?.ok)
      diagnosis = verification.brokerage_authenticated
        ? "Live session token works and the brokerage session is authenticated."
        : "Live session token works. The brokerage session opens on the first account, order or market data call.";
    else if (verification) diagnosis = "Verification failed: " + verification.error!.message;
    else if (lstState === "valid")
      diagnosis = "A validated live session token is cached. Use verify=true to test it against IBKR.";
    else diagnosis = "Configured. No live session token yet; call with verify=true to obtain and test one.";
    return {
      environment: this.environment,
      config: {
        ...report.fields,
        account_pin: report.account_pin,
        realm: report.realm,
        problems: report.problems,
      },
      consumer_key_activated: consumerSeen,
      live_session_token: {
        state: lstState,
        obtained_at: iso(lst?.obtained_at),
        expires_at: iso(lst?.expires_at),
      },
      brokerage_session: {
        authenticated: !!state?.authenticated && lstState === "valid",
        checked_at: iso(state?.checked_at),
        inits_today: inits?.day === today(now) ? inits.count : 0,
        keepalive_scheduled: alarm !== null,
      },
      paused_until: iso(activePause?.until),
      pause_reason: activePause ? activePause.code : null,
      last_error: lastError
        ? { at: iso(lastError.at)!, code: lastError.code, http_status: lastError.http_status }
        : null,
      last_success_at: iso(lastOk),
      verification,
      diagnosis,
    };
  }
}
