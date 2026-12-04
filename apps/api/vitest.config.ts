import swc from "unplugin-swc";
import { defineConfig } from "vitest/config";

// SWC (not esbuild) so Nest's decorator metadata is emitted in tests.
// Unit/e2e tests only; Docker-backed tests (*.int.test.ts) run via vitest.int.config.ts.
export default defineConfig({
  plugins: [swc.vite({ module: { type: "es6" } })],
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/**/*.int.test.ts", "node_modules/**"],
    testTimeout: 20_000,
  },
});
