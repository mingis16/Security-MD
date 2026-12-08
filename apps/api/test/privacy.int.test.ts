/**
 * Phase 10: a guard's personal data on request (SPEC §16, DECISIONS D-119), end to end on a real
 * database — download everything about one guard, and erase it after they leave, with who may do it
 * and what stays (pay records, payslips, the activity log).
 */
import { newId, seedDemo, type SimGuardKey } from "@guardops/db";
import { HEADER_APP_VERSION } from "@guardops/shared";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Storage } from "../src/storage/storage.js";
import { Actor, client, dockerAvailable, type Stack, startStack } from "./support/harness.js";

describe.skipIf(!dockerAvailable)("Phase 10 personal data: download and erase", () => {
  let stack: Stack;
  let api: ReturnType<typeof client>;
  let tenantId: string;
  let owner: Actor;
  let sup: Actor;
  let guards: SimGuardKey[];
  let storage: Storage;
  const q = (sql: string, p: unknown[] = []) => stack.admin.query(sql, p);

  /** Gives a guard a registered face photo (the demo seed has no photos). */
  async function facePhoto(guardId: string) {
    const key = `tenants/${tenantId}/faces/${guardId}/${newId()}.jpg`;
    await storage.put(key, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), "image/jpeg");
    await q(
      `UPDATE users SET reference_photo_key = $1, reference_photo_status = 'approved' WHERE id = $2`,
      [key, guardId],
    );
    return key;
  }

  beforeAll(async () => {
    stack = await startStack();
    api = client(stack);
    storage = stack.app.get(Storage);
    const now = new Date();
    const daysInLast = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).getUTCDate();
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_PLATFORM_URL });
    const seeded = await seedDemo(pool, {
      guards: 4,
      sites: 2,
      daysBack: now.getUTCDate() - 1 + daysInLast,
      daysAhead: 3,
      slug: "privacy",
      ownerEmail: "owner@privacy.test",
      ownerPassword: "a-long-demo-password",
      pin: "2468",
      dataKey: process.env.AUTH_DATA_KEY!,
      seed: 10,
      closePreviousMonth: true,
    });
    await pool.end();
    tenantId = seeded.tenantId;
    guards = seeded.sim.guards;
    owner = new Actor();
    await api.webLogin(owner, "/v1/auth", "owner@privacy.test", "a-long-demo-password");
    await api
      .send(owner, "post", "/v1/users/invitations", {
        email: "sup@privacy.test",
        fullName: "Supervisor Sia",
        role: "SUPERVISOR",
      })
      .expect(201);
    await api.acceptInvite("sup@privacy.test", "Supervisor Sia", "supervisor password 1");
    sup = new Actor();
    await api.webLogin(sup, "/v1/auth", "sup@privacy.test", "supervisor password 1");
  }, 600_000);

  afterAll(async () => {
    await stack?.stop();
  });

  it("only owners and admins may download or erase", async () => {
    const g = guards[0]!.guardId;
    await api.get(sup, `/v1/staff/${g}/personal-data`).expect(403);
    await api
      .send(sup, "post", `/v1/staff/${g}/erase`, { reason: "a reason long enough", confirm: "x" })
      .expect(403);
  });

  it("downloads everything kept about one guard, without secrets, and logs it", async () => {
    const g = guards[0]!.guardId;
    await facePhoto(g);
    const r = await api.get(owner, `/v1/staff/${g}/personal-data`).expect(200);
    expect(r.headers["content-disposition"]).toMatch(/attachment; filename="personal-data-/);
    const body = JSON.parse(r.text) as Record<string, unknown> & {
      person: { id: string; fullName: string; payout: { account: string | null } };
      shifts: unknown[];
      payslips: { net_minor: string }[];
      salaryHistory: unknown[];
      files: { what: string; link: string }[];
    };
    expect(body.person.id).toBe(g);
    expect(body.person.fullName.length).toBeGreaterThan(1);
    expect(body.person.payout.account).toBeTruthy();
    expect(body.shifts.length).toBeGreaterThan(10);
    expect(body.salaryHistory.length).toBeGreaterThan(0);
    expect(body.payslips.length).toBe(1); // last month, closed by the seed
    expect(body.files.map((f) => f.what)).toContain("face photo");
    // Secrets never leave: hashes, the authenticator, phone keys.
    expect(r.text).not.toMatch(/password|pin_hash|pinHash|mfa|public_key|publicKey|signature/i);

    // Another company's guard is not found (RLS).
    await api.get(owner, `/v1/staff/${newId()}/personal-data`).expect(404);

    const log = await q(
      `SELECT data FROM audit_logs WHERE tenant_id = $1 AND action = 'privacy.exported' AND target_id = $2`,
      [tenantId, g],
    );
    expect(log.rows).toHaveLength(1);
  });

  it("refuses to erase a guard who still works, a wrong badge, or open pay", async () => {
    const g = guards[1]!;
    const erase = (confirm: string) =>
      api.send(owner, "post", `/v1/staff/${g.guardId}/erase`, {
        reason: "Guard asked by letter on 2 March",
        confirm,
      });
    const [{ badge_number: badge }] = (
      await q(`SELECT badge_number FROM users WHERE id = $1`, [g.guardId])
    ).rows;

    let r = await erase(badge).expect(409);
    expect(r.body.errors[0].message).toMatch(/Switch this guard off first/);

    await api
      .send(owner, "post", `/v1/staff/${g.guardId}/status`, { status: "disabled" })
      .expect(200);
    r = await erase("WRONG-1").expect(409);
    expect(r.body.errors[0].message).toMatch(/badge number you typed does not match/);

    // This month's worked shifts are not paid yet.
    const worked = await q(
      `SELECT count(*)::int AS n FROM shift_assignments
        WHERE guard_id = $1 AND start_at <= now() AND start_at >= date_trunc('month', now())
          AND status NOT IN ('cancelled', 'replaced')`,
      [g.guardId],
    );
    if (worked.rows[0].n > 0) {
      r = await erase(badge).expect(409);
      expect(r.body.errors[0].message).toMatch(/Close the pay for \d{4}-\d{2} first/);
    }
    await api
      .send(owner, "post", `/v1/staff/${g.guardId}/erase`, { reason: "short", confirm: badge })
      .expect(400);
  });

  it("erases a switched-off guard whose pay is final; legal records stay", async () => {
    const g = guards[1]!;
    const [{ badge_number: badge }] = (
      await q(`SELECT badge_number FROM users WHERE id = $1`, [g.guardId])
    ).rows;
    const photo = await facePhoto(g.guardId);
    // Their pay this month is settled another way (e.g. a final cash payment): no worked shifts left
    // in an open month.
    await q(
      `UPDATE shift_assignments SET status = 'cancelled'
        WHERE guard_id = $1 AND start_at >= date_trunc('month', now())`,
      [g.guardId],
    );
    const before = await q(`SELECT count(*)::int AS n FROM payslips WHERE user_id = $1`, [
      g.guardId,
    ]);
    expect(before.rows[0].n).toBe(1);

    const r = await api
      .send(owner, "post", `/v1/staff/${g.guardId}/erase`, {
        reason: "Guard asked by letter on 2 March",
        confirm: badge,
      })
      .expect(200);
    expect(r.body).toMatchObject({ erased: true, filesFailed: 0 });
    expect(r.body.filesDeleted).toBeGreaterThanOrEqual(1);

    const [row] = (
      await q(
        `SELECT full_name, phone, badge_number, pin_hash, payout_account, reference_photo_key,
                status, deleted_at, erased_at
           FROM users WHERE id = $1`,
        [g.guardId],
      )
    ).rows;
    expect(row).toMatchObject({
      full_name: "Erased person",
      phone: null,
      badge_number: null,
      pin_hash: null,
      payout_account: null,
      reference_photo_key: null,
      status: "disabled",
    });
    expect(row.deleted_at).not.toBeNull();
    expect(row.erased_at).not.toBeNull();
    expect(await storage.get(photo)).toBeNull();
    const keys = await q(
      `SELECT count(*)::int AS n FROM devices WHERE user_id = $1 AND (public_key IS NOT NULL OR revoked_at IS NULL)`,
      [g.guardId],
    );
    expect(keys.rows[0].n).toBe(0);

    // The phone can't sign in any more.
    await request(stack.http)
      .post("/v1/auth/guard/login")
      .set(HEADER_APP_VERSION, "1.0.0")
      .send({ tenantId, deviceId: g.deviceId, pin: "2468" })
      .expect((res) => expect([401, 403]).toContain(res.status));

    // Pay records stay; the guard is gone from the office lists and can't be restored.
    const after = await q(`SELECT count(*)::int AS n FROM payslips WHERE user_id = $1`, [
      g.guardId,
    ]);
    expect(after.rows[0].n).toBe(1);
    await api.get(owner, `/v1/staff/${g.guardId}`).expect(404);
    await api.send(owner, "post", `/v1/staff/${g.guardId}/restore`).expect(404);

    // The log says who erased and why, never the name.
    const log = await q(
      `SELECT actor_id, data FROM audit_logs
        WHERE tenant_id = $1 AND action = 'privacy.erased' AND target_id = $2`,
      [tenantId, g.guardId],
    );
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0].data.reason).toBe("Guard asked by letter on 2 March");
    expect(JSON.stringify(log.rows[0].data)).not.toContain(g.name);

    // Twice is refused in plain words.
    const again = await api
      .send(owner, "post", `/v1/staff/${g.guardId}/erase`, {
        reason: "Guard asked by letter on 2 March",
        confirm: "",
      })
      .expect((res) => expect([400, 409]).toContain(res.status));
    expect(again.status).not.toBe(200);
  });
});
