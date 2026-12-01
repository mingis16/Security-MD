import { runMigrations } from "../src/migrate";

const url = process.env.DATABASE_MIGRATOR_URL;
if (!url) {
  console.error("DATABASE_MIGRATOR_URL is not set. Copy .env.example to .env first.");
  process.exit(1);
}

runMigrations(url)
  .then(() => console.warn("Migrations applied."))
  .catch((err: unknown) => {
    console.error("Migration failed:", err);
    process.exit(1);
  });
