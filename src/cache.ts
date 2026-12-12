import { z } from "zod";
import { client, ids, PendingError, runtime, type Bindings, type IO } from "./flex.ts";
import { today } from "./periods.ts";
import { FlexError, kinds, lastError, source, type Kind, type Range, type Source } from "./schema.ts";
import { statements } from "./statements.ts";

const HOUR = 3600,
  HISTORY = 30 * 24 * HOUR;
const pointer = z.object({ key: z.string(), source });
const pending = z.strictObject({ referenceCode: z.string().min(1), started_at: z.number() });
const observation = z.object({ time: z.iso.datetime(), state: z.enum(["last_ok", "invalid", "expired"]) });
const header = z.strictObject({ source, warnings: z.array(z.string()), data: z.unknown() });
export async function digest(text: string) {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}
async function hash(values: string[]) {
  return Array.from(new Uint8Array(await digest(JSON.stringify(values))), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
}
function windowKey(r?: Range) {
  return r ? r.from + "-" + r.to : "latest";
}
export function cache(env: Bindings, io: IO = runtime) {
  const kv = env.FLEX_CACHE;
  const fetchStatement = client(env, io);
  const scopes = new Map<Kind, string>();
  const token = hash([env.FLEX_TOKEN]);
  const warnings = new Set<string>();
  const sources: Source[] = [];
  const now = () => new Date(io.now()).toISOString();
  const age = (s: Source) => Math.floor((io.now() - Date.parse(s.fetched_at)) / 1000);
  async function scope(k: Kind) {
    if (!scopes.has(k)) scopes.set(k, "v1:" + k + ":" + (await hash([env.IBKR_ACCOUNT_ID, env[ids[k]]])));
    return scopes.get(k)!;
  }
  async function read<T>(key: string, schema: z.ZodType<T>, strict = false) {
    try {
      const r = schema.safeParse(await kv.get(key, "json"));
      return r.success ? r.data : null;
    } catch {
      if (strict) throw new FlexError("CACHE_UNAVAILABLE", "Cannot read cache status.", { retryable: true });
      warnings.add("CACHE_READ_FAILED");
      return null;
    }
  }
  async function put(key: string, value: unknown, expirationTtl = HOUR) {
    try {
      await kv.put(key, JSON.stringify(value), { expirationTtl });
    } catch {
      warnings.add("CACHE_WRITE_FAILED");
    }
  }
  async function get<K extends Kind>(
    kind: K,
    r?: Range,
    force = false,
  ): Promise<z.infer<(typeof statements)[K]>> {
    const prefix = await scope(kind);
    const key = prefix + ":" + windowKey(r);
    const tokenKey = "token:" + (await token);
    const pendingKey = tokenKey + ":pending:" + key;
    const [cached, deferred] = await Promise.all([
      force ? null : read(key, header),
      read(pendingKey, pending),
    ]);
    const resume =
      deferred &&
      io.now() >= deferred.started_at &&
      io.now() - deferred.started_at < 600000 &&
      (kind !== "Snapshot" || today(deferred.started_at) === today(io.now()))
        ? deferred
        : undefined;
    if (
      cached &&
      cached.source.query === kind &&
      age(cached.source) >= 0 &&
      age(cached.source) < HOUR &&
      (!r || (r.from === cached.source.from && r.to === cached.source.to)) &&
      (!resume || resume.started_at <= Date.parse(cached.source.fetched_at))
    ) {
      const valid = statements[kind].safeParse(cached.data);
      if (valid.success) {
        sources.push({ ...cached.source, cache_hit: true, cache_age_s: age(cached.source) });
        cached.warnings.forEach((w) => warnings.add(w));
        return valid.data as z.infer<(typeof statements)[K]>;
      }
    }
    const clear = async () => {
      if (resume)
        try {
          await kv.delete(pendingKey);
        } catch {
          warnings.add("CACHE_WRITE_FAILED");
        }
    };
    try {
      const report = await fetchStatement(kind, r, resume);
      const meta: Source = {
        query: kind,
        ...report.period,
        statement_date: report.period.to,
        statement_generated_at: report.generated,
        fetched_at: now(),
        cache_hit: false,
        cache_age_s: 0,
      };
      await put(key, { source: meta, warnings: report.warnings, data: report.data });
      await Promise.all([
        put(prefix + ":last", { key, source: meta }, HISTORY),
        put(tokenKey + ":ok", { time: meta.fetched_at, state: "last_ok" }, HISTORY),
        clear(),
      ]);
      report.warnings.forEach((w) => warnings.add(w));
      sources.push(meta);
      return report.data;
    } catch (e) {
      if (!(e instanceof FlexError)) throw e;
      e.detail.query = kind;
      const { code, ibkr_code } = e.detail;
      await put(prefix + ":error", { code, ibkr_code: ibkr_code ?? null, at: now() }, HISTORY);
      if (ibkr_code === 1012 || ibkr_code === 1015)
        await put(
          tokenKey + ":bad",
          { state: ibkr_code === 1012 ? "expired" : "invalid", time: now() },
          HISTORY,
        );
      if (e instanceof PendingError) {
        const ttl = Math.floor((e.pending.started_at + 600000 - io.now()) / 1000);
        if (ttl >= 60 && resume?.referenceCode !== e.pending.referenceCode)
          await put(pendingKey, e.pending, ttl);
      } else if (!e.detail.retryable) await clear();
      throw e;
    }
  }
  async function status() {
    const tokenKey = "token:" + (await token);
    const [ok, bad] = await Promise.all(
      ["ok", "bad"].map((k) => read(tokenKey + ":" + k, observation, true)),
    );
    const health = bad && (!ok || bad.time >= ok.time) ? bad : ok;
    const entries = await Promise.all(
      kinds.map(async (kind) => {
        const prefix = await scope(kind);
        const [last, err] = await Promise.all([
          read(prefix + ":last", pointer, true),
          read(prefix + ":error", lastError, true),
        ]);
        const s = last?.source;
        const value = last && (await read(last.key, header, true));
        const cached =
          !!value &&
          age(value.source) >= 0 &&
          age(value.source) < HOUR &&
          statements[kind].safeParse(value.data).success;
        return [
          kind,
          {
            last_success_at: s?.fetched_at ?? null,
            statement_date: s?.to ?? null,
            window: s ? { from: s.from, to: s.to } : null,
            cache_age_s: cached ? age(value.source) : null,
            cached,
            last_error: err && (!s || err.at > s.fetched_at) ? err : null,
          },
        ] as const;
      }),
    );
    return {
      queries: Object.fromEntries(entries),
      token_health: health?.state ?? "unknown",
      token_checked_at: health?.time ?? null,
      last_success_at:
        entries
          .map(([, v]) => v.last_success_at ?? "")
          .sort()
          .at(-1) || null,
    };
  }
  async function split(r: Range, mark = false) {
    const key = "split:" + (await scope("Tax")) + ":" + (await scope("Income")) + ":" + windowKey(r);
    if (mark) {
      await put(key, true);
      return true;
    }
    return (await read(key, z.literal(true))) === true;
  }
  return { get, split, status, warnings, sources };
}
export type Store = ReturnType<typeof cache>;
