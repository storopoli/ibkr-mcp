import { probe } from "./probe.ts";

const { PUBLIC_ORIGIN, MCP_AUTH_TOKEN } = process.env;
try {
  if (!PUBLIC_ORIGIN || !MCP_AUTH_TOKEN) throw new Error();
  const url = new URL("/mcp", PUBLIC_ORIGIN);
  if (url.origin !== PUBLIC_ORIGIN || url.protocol !== "https:") throw new Error();
  await probe(url, MCP_AUTH_TOKEN, fetch);
  console.log("Bearer authentication, tool discovery and get_status passed on both protocol versions.");
} catch {
  console.error(
    "Smoke check failed. Verify the HTTPS PUBLIC_ORIGIN, MCP_AUTH_TOKEN and Worker configuration.",
  );
  process.exitCode = 1;
}
