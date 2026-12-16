import { describe, it, expect } from "vitest";
import { cache } from "../src/cache.ts";
import { client } from "../src/flex.ts";
import { failure, mock, snapshot, success, tax, dates } from "./fixtures.ts";

describe("Flex Web Service v3", () => {
  it("sends once, polls with the exact reference, respects pacing and ignores the broker URL", async () => {
    const { bindings, io, calls } = mock(success, failure(1019), failure(1019), tax);
    await client(bindings, io)("Tax", dates);
    expect(calls.map((c) => c.time - calls[0].time)).toEqual([0, 1000, 3000, 7000]);
    for (const [index, c] of calls.entries()) {
      expect(c.url.origin).toBe("https://ndcdyn.interactivebrokers.com");
      expect(c.url.pathname).toBe(
        "/AccountManagement/FlexWebService/" + (index ? "GetStatement" : "SendRequest"),
      );
      expect(Object.fromEntries(c.url.searchParams)).toEqual({
        t: bindings.FLEX_TOKEN,
        q: index ? "000123" : bindings.QUERY_TAX_ID,
        v: "3",
        ...(index ? {} : { fd: "20250301", td: "20250331" }),
      });
      expect(new Headers(c.init?.headers).get("User-Agent")).toMatch(/^ibkr-flex-mcp/);
      expect(c.init?.redirect).toBe("error");
    }
  });
  it.each([1012, 1015])("does not retry or disclose secrets for %i at either stage", async (code) => {
    for (const queue of [[failure(code)], [success, failure(code)]]) {
      const { bindings, io, calls } = mock(...queue);
      await expect(cache(bindings, io).get("Snapshot")).rejects.toMatchObject({
        detail: {
          ibkr_code: code,
          retryable: false,
          action: expect.stringMatching(/secret put FLEX_TOKEN/),
        },
      });
      expect(calls).toHaveLength(queue.length);
      expect((await cache(bindings, io).status()).token_health).toBe(code === 1012 ? "expired" : "invalid");
      bindings.FLEX_TOKEN += "rotated";
      expect((await cache(bindings, io).status()).token_health).toBe("unknown");
    }
  });
  it.each([failure(1018), new Response(null, { status: 429, headers: { "retry-after": "90" } })])(
    "propagates pacing without resending",
    async (reply) => {
      const { bindings, io, calls } = mock(reply);
      await expect(client(bindings, io)("Snapshot")).rejects.toMatchObject({
        detail: { code: "FLEX_RATE_LIMITED", retry_after_s: typeof reply === "string" ? 60 : 90 },
      });
      expect(calls.length).toBe(1);
    },
  );
  it("parses a statement returned directly by SendRequest", async () => {
    const { bindings, io, calls } = mock(snapshot);
    expect((await client(bindings, io)("Snapshot")).data.nlv.nlv).toBe("1000");
    expect(calls).toHaveLength(1);
  });
  it("treats a missing reference as a retryable pending response", async () => {
    const { bindings, io, calls } = mock(
      "<FlexStatementResponse><Status>Success</Status><ReferenceCode> </ReferenceCode></FlexStatementResponse>",
    );
    await expect(client(bindings, io)("Snapshot")).rejects.toMatchObject({
      detail: { code: "FLEX_PENDING", retryable: true },
    });
    expect(calls).toHaveLength(1);
  });
  it("classifies a progress message and an unreadable page without SCHEMA_MISMATCH", async () => {
    const progress = mock("Statement generation in progress. Please try again shortly.");
    await expect(client(progress.bindings, progress.io)("Snapshot")).rejects.toMatchObject({
      detail: { code: "FLEX_PENDING", retryable: true, ibkr_code: 1019 },
    });
    const page = mock("<!DOCTYPE html><html><body>Bad gateway</body></html>");
    await expect(client(page.bindings, page.io)("Snapshot")).rejects.toMatchObject({
      detail: { code: "FLEX_UNAVAILABLE", retryable: true },
    });
  });
  it("reports an empty statement as incomplete rather than a schema mismatch", async () => {
    const { bindings, io } = mock(
      success,
      '<FlexQueryResponse queryName="Snapshot" type="AF"><FlexStatements count="0"></FlexStatements></FlexQueryResponse>',
    );
    await expect(client(bindings, io)("Snapshot")).rejects.toMatchObject({
      detail: { code: "FLEX_INCOMPLETE", retryable: true },
    });
  });
  it("caps decoded responses before XML parsing", async () => {
    const { bindings, io } = mock(success, "a".repeat(4 * 1024 * 1024 + 1));
    await expect(client(bindings, io)("Snapshot")).rejects.toMatchObject({
      detail: { code: "REPORT_TOO_LARGE" },
    });
  });
});

describe("cache and recovery", () => {
  it("reuses one window, honors refresh and expiry, preserves the last good fetch", async () => {
    const { bindings, io, calls, advance } = mock(success, snapshot, failure(1015), success, snapshot);
    const get = (force = false) => cache(bindings, io).get("Snapshot", undefined, force);
    await get();
    expect(calls[0].url.searchParams.has("fd")).toBe(false);
    advance(3599000);
    const hit = cache(bindings, io);
    await hit.get("Snapshot");
    expect(hit.sources[0]).toMatchObject({ cache_hit: true, cache_age_s: 3599 });
    expect(calls).toHaveLength(2);
    await expect(get(true)).rejects.toMatchObject({ detail: { ibkr_code: 1015 } });
    await get();
    const before = await cache(bindings, io).status();
    expect(before.queries.Snapshot).toMatchObject({ cached: true, last_error: { ibkr_code: 1015 } });
    expect(before.token_health).toBe("invalid");
    advance(1000);
    expect((await cache(bindings, io).status()).queries.Snapshot.cached).toBe(false);
    await get();
    expect(calls).toHaveLength(5);
    expect((await cache(bindings, io).status()).token_health).toBe("last_ok");
  });
  it.each(["ready", "invalid", "expired"])("resumes a pending generation (%s)", async (mode) => {
    const tail =
      mode === "ready"
        ? [snapshot]
        : mode === "invalid"
          ? [failure(1017), success, snapshot]
          : [success, snapshot];
    const { bindings, io, calls, advance } = mock(success, ...Array(5).fill(failure(1019)), ...tail);
    const get = () => cache(bindings, io).get("Snapshot");
    await expect(get()).rejects.toMatchObject({ detail: { code: "FLEX_PENDING", retryable: true } });
    advance(mode === "expired" ? 600000 : 30000);
    expect((await get()).nlv.nlv).toBe("1000");
    expect(calls[6].url.pathname.endsWith("SendRequest")).toBe(mode === "expired");
    expect(calls.filter((c) => c.url.pathname.endsWith("SendRequest")).length).toBe(mode === "ready" ? 1 : 2);
  });
  it("never shares a cache entry across accounts", async () => {
    const { bindings, io } = mock(success, snapshot, success, snapshot);
    await cache(bindings, io).get("Snapshot");
    bindings.IBKR_ACCOUNT_ID = "OTHER";
    await expect(cache(bindings, io).get("Snapshot")).rejects.toMatchObject({
      detail: { code: "ACCOUNT_MISMATCH" },
    });
  });
});

it("uses valid Workers fetch options and safely reports a network failure", async () => {
  const { bindings, io } = mock();
  let validated = false;
  io.request = async (url, init) => {
    const req = new Request(url, init);
    validated = req.redirect === "error" && req.cache === "no-store";
    throw new Error(String(url));
  };
  const error = await client(bindings, io)("Snapshot").catch((e) => e);
  expect(validated).toBe(true);
  expect(error.detail.code).toBe("FLEX_UNAVAILABLE");
  expect(JSON.stringify(error)).not.toContain(bindings.FLEX_TOKEN);
});
