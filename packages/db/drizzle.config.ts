import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./migrations",
  dbCredentials: { url: process.env.DATABASE_MIGRATOR_URL ?? "" },
  // PostGIS/Timescale internals live in their own schemas; only manage ours.
  schemaFilter: ["public"],
  strict: true,
});
