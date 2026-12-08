import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDb } from "./client";

/** `packages/db/migrations`, from `src/` (tsx) or from the bundle in `dist/` (production image). */
export const migrationsFolder = () =>
  join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

export async function runMigrations(connectionString: string): Promise<void> {
  const { db, pool } = createDb({ connectionString, max: 1, applicationName: "guardops-migrate" });
  try {
    await migrate(db, { migrationsFolder: migrationsFolder() });
  } finally {
    await pool.end();
  }
}
