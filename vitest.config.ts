import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      miniflare: {
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["fetch_redirect_error"],
        kvNamespaces: ["FLEX_CACHE"],
        durableObjects: { IBKR_SESSION: { className: "IbkrSession", useSQLite: true } },
        bindings: {
          PUBLIC_ORIGIN: "https://test.example",
          MCP_AUTH_TOKEN: "mock-bearer",
          IBKR_ACCOUNT_ID: "DEMO",
          FLEX_TOKEN: "mock-flex",
          QUERY_SNAPSHOT_ID: "111",
          QUERY_INCOME_ID: "222",
          QUERY_TAX_ID: "333",
        },
      },
      main: "./src/index.ts",
    }),
  ],
});
