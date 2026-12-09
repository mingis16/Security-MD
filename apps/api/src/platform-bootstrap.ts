/* eslint-disable no-console -- a command-line script: what it prints is for the person running it. */
/**
 * Creates the FIRST platform super admin (spec §18 Phase 1: "platform super-admin bootstrap").
 *
 *   pnpm --filter @guardops/api platform:bootstrap -- --email you@example.com --name "Your Name"
 *   node dist/platform-bootstrap.js --email you@example.com --name "Your Name"   (production image, RUNBOOK §4.1)
 *
 * - Refuses to run if a SUPER_ADMIN already exists (later staff are added from the console).
 * - Prints a one-time random password ONCE. Sign in at /platform/login; you'll set up the authenticator
 *   app (MFA) on first sign-in, which is required for platform staff.
 * - Uses DATABASE_PLATFORM_URL (the cross-tenant role) and writes a platform audit row.
 */
import { parseArgs } from "node:util";
import { createDb, newId, schema } from "@guardops/db";
import { Email } from "@guardops/shared";
import { eq } from "drizzle-orm";
import { hashSecret } from "./auth/crypto/passwords.js";
import { randomToken } from "./auth/crypto/secrets.js";

async function main() {
  // pnpm 10 passes the `--` of `pnpm … platform:bootstrap -- --email …` through; parseArgs would
  // then read every option after it as a plain word.
  const argv = process.argv.slice(2);
  const { values } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    options: { email: { type: "string" }, name: { type: "string" } },
    allowPositionals: true,
  });
  const email = Email.safeParse(values.email ?? "");
  const name = (values.name ?? "").trim();
  if (!email.success || name.length < 2) {
    console.error(
      'Usage: pnpm --filter @guardops/api platform:bootstrap -- --email you@example.com --name "Your Name"',
    );
    process.exit(2);
  }
  const url = process.env.DATABASE_PLATFORM_URL;
  if (!url) {
    console.error("DATABASE_PLATFORM_URL is not set (see .env.example).");
    process.exit(2);
  }

  const { db, pool } = createDb({
    connectionString: url,
    max: 1,
    applicationName: "guardops-bootstrap",
  });
  try {
    const password = randomToken(15); // 20 characters, ~120 bits
    const passwordHash = await hashSecret(password);
    const id = newId();
    await db.transaction(async (tx) => {
      const existing = await tx
        .select({ id: schema.platformUsers.id })
        .from(schema.platformUsers)
        .where(eq(schema.platformUsers.role, "SUPER_ADMIN"))
        .limit(1);
      if (existing.length > 0)
        throw new Error("A super admin already exists. Add more staff from the platform console.");
      await tx.insert(schema.platformUsers).values({
        id,
        email: email.data,
        fullName: name,
        role: "SUPER_ADMIN",
        passwordHash,
      });
      await tx.insert(schema.platformAuditLogs).values({
        id: newId(),
        actorType: "system",
        action: "platform.super_admin_bootstrapped",
        targetType: "platform_user",
        targetId: id,
        data: { email: email.data },
      });
    });
    console.log("\n✅ Super admin created.\n");
    console.log(`   Email:    ${email.data}`);
    console.log(`   Password: ${password}   ← shown ONCE. Store it in a password manager now.\n`);
    console.log("   Next: open <admin web>/platform/login and set up your authenticator app.\n");
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error(`\n❌ ${(err as Error).message}\n`);
  process.exit(1);
});
