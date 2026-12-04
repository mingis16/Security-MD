import { guardopsEslint } from "@guardops/config/eslint";

/**
 * NestJS resolves constructor injection from decorator metadata, so classes used only as parameter types
 * must stay value imports. These parser options make consistent-type-imports aware of that.
 */
export default [
  ...guardopsEslint(),
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: { emitDecoratorMetadata: true, experimentalDecorators: true },
    },
  },
  { files: ["scripts/**/*.ts"], rules: { "no-console": "off" } },
];
