// ============================================================
// SLC LAW — Vitest Config (Phase 10)
// vitest.config.ts
//
// Configures @cloudflare/vitest-pool-workers for unit tests
// that run in the actual Workers runtime (not Node).
//
// Two pools:
//   node   → pure logic tests (parsers, diff engine, scorers)
//            fast, no Workers globals needed
//   workers → integration tests that use D1/KV/R2 stubs
//             slower, uses Miniflare under the hood
// ============================================================

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Run both pools; CI uses --project=node for speed
    projects: [
      {
        // Fast unit tests — plain Node environment
        name:    "node",
        include: [
          "tests/unit/**/*.test.ts",
          "tests/phase2.test.ts",
          "tests/phase4.test.ts",
          "tests/phase6.test.ts",
          "tests/phase7.test.ts",
          "tests/phase9.test.ts",
          "tests/phase10.test.ts",
        ],
        test: {
          environment: "node",
          globals:     true,
        },
      },
      {
        // Workers integration tests — Miniflare-backed
        name:    "workers",
        include: [
          "tests/integration/**/*.test.ts",
          "tests/e2e/**/*.test.ts",
        ],
        plugins: [
          // Dynamically imported to avoid Node test pool failure
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require("@cloudflare/vitest-pool-workers/config").defineWorkersProject({
            wrangler: { configPath: "./wrangler.toml" },
            miniflare: {
              compatibilityDate:  "2024-09-23",
              compatibilityFlags: ["nodejs_compat"],
              d1Databases:        ["slclaw-db"],
              kvNamespaces:       ["VAULT_KV", "RATE_KV", "CACHE_KV"],
              r2Buckets:          ["R2", "MEDIA"],
            },
          }),
        ],
      },
    ],
    // Global test settings
    testTimeout:   15_000,
    hookTimeout:   10_000,
    bail:          5,         // stop after 5 failures in CI
    reporters:     process.env.CI ? ["verbose", "json"] : ["verbose"],
    outputFile:    { json: "test-results/results.json" },
    coverage: {
      provider:    "v8",
      include:     ["src/**/*.ts"],
      exclude:     ["src/**/*.phase*.ts", "src/types/**"],
      thresholds: {
        lines:     70,
        functions: 70,
        branches:  65,
        statements: 70,
      },
      reporter:    ["text", "lcov", "html"],
      reportsDirectory: "coverage",
    },
  },
});
