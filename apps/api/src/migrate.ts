/**
 * Applies the database migrations in production (the API image): `node dist/migrate.js`.
 * Uses DATABASE_MIGRATOR_URL (the schema owner); the API itself never has that role (DECISIONS D-112).
 */
import { runMigrations } from "@guardops/db";

const url = process.env.DATABASE_MIGRATOR_URL;
if (!url) {
  console.error("DATABASE_MIGRATOR_URL is not set.");
  process.exit(1);
}

try {
  await runMigrations(url);
  console.warn("Migrations applied.");
} catch (err) {
  console.error("Migration failed:", err);
  process.exit(1);
}
