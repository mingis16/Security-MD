// Shared ESLint flat config for every package and app.
import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import globals from "globals";
import tseslint from "typescript-eslint";

/**
 * @param {{ tsconfigRootDir?: string, ignores?: string[] }} [opts]
 */
export function guardopsEslint(opts = {}) {
  return tseslint.config(
    {
      ignores: [
        "dist/**",
        ".next/**",
        "coverage/**",
        "node_modules/**",
        ".expo/**",
        ...(opts.ignores ?? []),
      ],
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
      languageOptions: {
        globals: { ...globals.node, ...globals.browser },
      },
      rules: {
        // Spec §17: no `any` without a comment explaining why (use eslint-disable-next-line with a reason).
        "@typescript-eslint/no-explicit-any": "error",
        "@typescript-eslint/no-unused-vars": [
          "error",
          { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
        ],
        "@typescript-eslint/consistent-type-imports": [
          "error",
          { fixStyle: "inline-type-imports" },
        ],
        "no-console": ["warn", { allow: ["warn", "error"] }],
        eqeqeq: ["error", "smart"],
      },
    },
    {
      files: ["**/*.cjs", "**/*.config.js", "**/*.config.mjs"],
      rules: { "@typescript-eslint/no-require-imports": "off" },
    },
    prettier,
  );
}

export default guardopsEslint();
