import { defineConfig } from "vitest/config";

/** Unit tests only. Integration tests (Docker) use vitest.int.config.ts → `pnpm test:integration`. */
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/**/*.int.test.ts", "node_modules/**"],
  },
});
