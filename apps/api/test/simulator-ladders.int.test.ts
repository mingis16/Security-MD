/**
 * Phase 7 "done when" (spec §14): `pnpm simulate ladders` end to end on a real database. Late, absent,
 * missed-patrol and SOS ladders each fire every step exactly once — through the real scheduler tick
 * and patrol detector — with a worker that dies between saving and sending, and a new worker that
 * picks up from the database.
 */
import { seedDemo } from "@guardops/db";
import { checkLadders, type LadderReport, runLadders } from "@guardops/simulator/ladders";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dockerAvailable, type Stack, startStack } from "./support/harness.js";

describe.skipIf(!dockerAvailable)("simulator ladders mode (escalation exactly once)", () => {
  let stack: Stack;
  let report: LadderReport;
  const lines: string[] = [];

  beforeAll(async () => {
    stack = await startStack();
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_PLATFORM_URL });
    const seeded = await seedDemo(pool, {
      guards: 12,
      sites: 2,
      daysBack: 0,
      daysAhead: 1,
      slug: "sim-ladders",
      ownerEmail: "owner@sim-ladders.test",
      ownerPassword: "a-long-demo-password",
      pin: "2468",
      dataKey: process.env.AUTH_DATA_KEY!,
      seed: 7,
    });
    await pool.end();
    report = await runLadders({
      appUrl: process.env.DATABASE_URL!,
      platformUrl: process.env.DATABASE_PLATFORM_URL!,
      tenantId: seeded.tenantId,
      log: (l) => lines.push(l),
    });
  }, 600_000);

  afterAll(async () => {
    await stack?.stop();
  });

  it("every step of every ladder reached each person exactly once, across a crash and a restart", () => {
    expect(checkLadders(report)).toEqual([]);
  });

  it("the run went through the whole story", () => {
    expect(lines).toEqual(
      expect.arrayContaining([
        "minute 3: SOS pressed",
        "minute 14: supervisor acknowledged the SOS",
        "minute 15: worker died after saving, before sending",
        "minute 16: worker restarted",
        "minute 40: the late guard clocked in",
      ]),
    );
    expect(lines.some((l) => /missed patrol detected/.test(l))).toBe(true);
    const kinds = new Set(report.sent.map((m) => m.kind));
    for (const k of ["late", "absent", "patrol_missed", "sos"]) expect(kinds).toContain(k);
  });
});
