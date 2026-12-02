import swc from "unplugin-swc";
import { defineConfig } from "vitest/config";

/** API integration tests against real Postgres (+PostGIS/Timescale) and Redis via Testcontainers. */
export default defineConfig({
  plugins: [swc.vite({ module: { type: "es6" } })],
  test: {
    include: ["test/**/*.int.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 600_000,
    fileParallelism: false,
  },
});
