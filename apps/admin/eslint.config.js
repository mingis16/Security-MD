import { guardopsEslint } from "@guardops/config/eslint";

export default guardopsEslint({
  ignores: ["next-env.d.ts", "playwright-report/**", "test-results/**"],
});
