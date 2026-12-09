/**
 * `pnpm db:seed` — creates the demo company (spec §13) and writes the simulator's phone keys.
 *
 *   pnpm db:seed [--guards 1000] [--sites 150] [--slug demo-freetown] [--keys .sim/demo-keys.json]
 *                [--no-close-month] [--no-billing] [--client-email client@demo.guardops.test]
 *
 * Needs DATABASE_PLATFORM_URL and AUTH_DATA_KEY (from .env). Development only: refuses to run when
 * NODE_ENV=production. The keys file holds private keys for the demo phones — it lives in the
 * git-ignored .sim/ folder and must never be committed.
 *
 * Last month's pay is closed (payslips to open) unless --no-close-month; the roster history then
 * reaches back over the whole of last month.
 *
 * STUB: no clock-in / patrol / location history.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import pg from "pg";
import { seedDemo } from "../src/seed/demo";

// pnpm 10 passes the `--` of `pnpm db:seed -- --guards 50` through; parseArgs would then read every
// option after it as a plain word.
const argv = process.argv.slice(2);
const { values: a } = parseArgs({
  args: argv[0] === "--" ? argv.slice(1) : argv,
  options: {
    guards: { type: "string", default: "1000" },
    sites: { type: "string", default: "150" },
    "days-back": { type: "string", default: "7" },
    "days-ahead": { type: "string", default: "7" },
    slug: { type: "string", default: "demo-freetown" },
    email: { type: "string", default: "owner@demo.guardops.test" },
    password: { type: "string", default: "demo-owner-password" },
    pin: { type: "string", default: "2468" },
    keys: { type: "string", default: ".sim/demo-keys.json" },
    seed: { type: "string", default: "6" },
    "no-close-month": { type: "boolean", default: false },
    "no-billing": { type: "boolean", default: false },
    "client-email": { type: "string", default: "client@demo.guardops.test" },
  },
});
const closeMonth = !a["no-close-month"];
const today = new Date();
// To close last month, the history must cover all of it.
const daysInLastMonth = new Date(
  Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0),
).getUTCDate();
const daysBack = closeMonth
  ? Math.max(Number(a["days-back"]), today.getUTCDate() - 1 + daysInLastMonth)
  : Number(a["days-back"]);

if (process.env.NODE_ENV === "production") {
  console.error("db:seed writes demo data and never runs in production.");
  process.exit(1);
}
const url = process.env.DATABASE_PLATFORM_URL;
const dataKey = process.env.AUTH_DATA_KEY;
if (!url || !dataKey) {
  console.error("Set DATABASE_PLATFORM_URL and AUTH_DATA_KEY (see .env.example).");
  process.exit(1);
}

const repoRoot = resolve(import.meta.dirname, "../../..");
const pool = new pg.Pool({ connectionString: url, max: 2 });
const appPool = process.env.DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 })
  : undefined;
const started = Date.now();
try {
  const res = await seedDemo(pool, {
    guards: Number(a.guards),
    sites: Number(a.sites),
    daysBack,
    daysAhead: Number(a["days-ahead"]),
    slug: a.slug,
    ownerEmail: a.email.toLowerCase(),
    ownerPassword: a.password,
    pin: a.pin,
    dataKey,
    seed: Number(a.seed),
    closePreviousMonth: closeMonth,
    appPool,
    billingHistory: !a["no-billing"],
    clientEmail: a["client-email"].toLowerCase() || undefined,
  });
  const keysPath = resolve(repoRoot, a.keys);
  mkdirSync(dirname(keysPath), { recursive: true });
  writeFileSync(keysPath, JSON.stringify(res.sim, null, 1), { mode: 0o600 });
  const { counts } = res;
  process.stdout.write(
    [
      `Demo company created in ${((Date.now() - started) / 1000).toFixed(1)} s.`,
      `  ${counts.sites} sites, ${counts.guards} guards, ${counts.shifts} shifts, ${counts.assignments} bookings.`,
      `  Web app sign-in: ${res.ownerEmail} / ${a.password} (it will ask you to set up MFA).`,
      `  Every guard's PIN: ${a.pin}`,
      ...(res.closedPeriod
        ? [`  Closed pay month: ${res.closedPeriod} (Pay page → payslips)`]
        : []),
      ...(res.clientEmail ? [`  Client portal sign-in: ${res.clientEmail} / ${a.password}`] : []),
      ...(res.invoices.length
        ? [
            `  Invoices: ${res.invoices.join(" (paid), ")} (waiting for payment) — Settings → Plan & billing`,
          ]
        : []),
      `  Simulator keys: ${keysPath}`,
      `  Next: pnpm simulate live --guards 50`,
      "",
      "STUB: no clock-in / patrol / location history.",
      "",
    ].join("\n"),
  );
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await pool.end();
  await appPool?.end();
}
