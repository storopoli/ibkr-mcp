import { env } from "cloudflare:workers";
import type { Bindings, IO } from "../src/flex.ts";
import snapshot from "./fixtures/snapshot.xml?raw";
import income from "./fixtures/income.xml?raw";
import tax from "./fixtures/tax.xml?raw";

export { snapshot, income, tax };
export const success =
  "<FlexStatementResponse><Status>Success</Status><ReferenceCode>000123</ReferenceCode><url>https://invalid.example</url></FlexStatementResponse>";
export const failure = (code: number) =>
  `<FlexStatementResponse><Status>Warn</Status><ErrorCode>${code}</ErrorCode><ErrorMessage>REDACTED</ErrorMessage></FlexStatementResponse>`;
export const dates = { from: "2025-03-01", to: "2025-03-31" };
export function mock(...replies: (Response | string)[]) {
  let time = Date.parse("2026-03-02T18:00:00Z");
  const calls: { url: URL; init?: RequestInit; time: number }[] = [];
  const io: IO = {
    now: () => time,
    jitter: () => 0,
    sleep: async (ms) => {
      time += ms;
    },
    request: async (url, init) => {
      calls.push({ url: new URL(String(url)), init, time });
      const reply = replies.shift();
      if (!reply) throw new Error("Unplanned call");
      return typeof reply === "string" ? new Response(reply) : reply;
    },
  };
  const id = String(Math.floor(Math.random() * 1e10));
  const bindings: Bindings = {
    ...env,
    QUERY_SNAPSHOT_ID: id + "1",
    QUERY_INCOME_ID: id + "2",
    QUERY_TAX_ID: id + "3",
    FLEX_TOKEN: "test-" + id,
  };
  return {
    bindings,
    io,
    calls,
    advance: (ms: number) => {
      time += ms;
    },
  };
}
