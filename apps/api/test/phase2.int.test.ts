/**
 * Phase 2 "done when" (spec §18): import 1,000 guards with salaries from CSV, draw 10 sites, set patrol
 * intervals and generate a week's roster — end to end through the real HTTP API on real Postgres + Redis.
 * Also: supervisor site scoping, conflict rules (overlap refused, second shift needs approval), pay
 * history, checkpoints/QR posters and the company logo upload.
 *
 * Needs Docker. In CI (CI=true) a missing Docker is a hard failure; locally it skips with a warning.
 */
import { runStaffImportJob, topUpRosters } from "@guardops/db";
import { addDays, circlePolygon, localDateOf, startOfWeek } from "@guardops/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Actor, client, dockerAvailable, type Stack, startStack } from "./support/harness.js";

const hasDocker = dockerAvailable();
if (!hasDocker) {
  if (process.env.CI) throw new Error("Docker is required for integration tests in CI.");
  console.warn(
    "\n⚠️  SKIPPING Phase 2 API integration tests: Docker is not available on this machine.\n",
  );
}

const GUARDS = 1000;
const SITES = 10;
const TZ = "Africa/Freetown";

describe.skipIf(!hasDocker)("Phase 2 end to end (real DB + Redis)", () => {
  let stack: Stack;
  let api: ReturnType<typeof client>;
  let owner: Actor;
  let tenantId = "";
  const siteIds: string[] = [];
  const postIds: string[] = [];
  let clientId = "";

  beforeAll(async () => {
    stack = await startStack();
    api = client(stack);
    ({ tenantId, owner } = await api.newCompany("Freetown Guard Services", "owner@fgs.test", {
      plan: "premium",
    }));
  }, 600_000);

  afterAll(async () => {
    await stack?.stop();
  });

  it("creates a client and draws 10 sites (shapes and circles) with patrol settings", async () => {
    const c = await api.send(owner, "post", "/v1/clients", { name: "Sierra Bank" }).expect(201);
    clientId = c.body.id;
    for (let i = 0; i < SITES; i++) {
      const lng = -13.23 + i * 0.01;
      const lat = 8.48;
      const boundary =
        i % 2 === 0
          ? circlePolygon([lng, lat], 80)
          : {
              type: "Polygon" as const,
              coordinates: [
                [
                  [lng, lat],
                  [lng + 0.001, lat],
                  [lng + 0.001, lat + 0.001],
                  [lng, lat + 0.001],
                  [lng, lat],
                ],
              ],
            };
      const r = await api
        .send(owner, "post", "/v1/sites", {
          clientId,
          name: `Site ${i + 1}`,
          address: `${i + 1} Siaka Stevens St`,
          boundary,
          radiusM: i % 2 === 0 ? 80 : null,
          patrolOverrides: i === 0 ? { intervalMinutes: 30 } : null,
        })
        .expect(201);
      siteIds.push(r.body.id);
    }
    const list = await api.get(owner, "/v1/sites").expect(200);
    expect(list.body.items ?? list.body).toHaveLength(SITES);

    const site1 = await api.get(owner, `/v1/sites/${siteIds[0]}`).expect(200);
    expect(site1.body.boundary.type).toBe("Polygon");
    expect(site1.body.posts).toHaveLength(1);
    expect(site1.body.patrol.settings.intervalMinutes).toBe(30);
    expect(site1.body.patrol.source.intervalMinutes).toBe("site");
    for (const id of siteIds) {
      const s = await api.get(owner, `/v1/sites/${id}`).expect(200);
      postIds.push(s.body.posts[0].id);
    }
  });

  it("refuses a boundary whose lines cross, in plain words", async () => {
    const r = await api
      .send(owner, "post", "/v1/sites", {
        name: "Bow tie",
        boundary: {
          type: "Polygon",
          coordinates: [
            [
              [-13.2, 8.4],
              [-13.199, 8.401],
              [-13.199, 8.4],
              [-13.2, 8.401],
              [-13.2, 8.4],
            ],
          ],
        },
      })
      .expect(400);
    expect(JSON.stringify(r.body.errors)).toMatch(/cross/i);
  });

  it("post instructions, patrol override at post level, checkpoints and QR posters", async () => {
    await api
      .send(owner, "put", `/v1/posts/${postIds[0]}`, {
        name: "Main gate",
        instructions: "Check every vehicle. Log visitor names.",
        patrolOverrides: { intervalMinutes: 20 },
      })
      .expect(200);
    for (const label of ["Gate", "Back fence", "Generator"]) {
      const cp = await api
        .send(owner, "post", `/v1/posts/${postIds[0]}/checkpoints`, { label })
        .expect(201);
      expect(cp.body.tagUid).toMatch(/^[A-Z2-7]{16}$/);
    }
    const site = await api.get(owner, `/v1/sites/${siteIds[0]}`).expect(200);
    expect(site.body.posts[0].checkpoints).toHaveLength(3);
    expect(site.body.posts[0].patrol.settings.intervalMinutes).toBe(20);
    const posters = await api.get(owner, `/v1/sites/${siteIds[0]}/posters`).expect(200);
    const items = posters.body.items ?? posters.body;
    expect(items).toHaveLength(3);
    expect(items[0].qrSvg).toContain("<svg");
    // The secret never leaves the server.
    expect(JSON.stringify(site.body)).not.toMatch(/secret/i);
  });

  let guardIds: string[] = [];
  it(`imports ${GUARDS} guards with salaries from CSV`, async () => {
    const lines = ["Full name,Badge number,Phone,Monthly salary,Site,Start date,Language"];
    for (let i = 1; i <= GUARDS; i++) {
      const site = `Site ${((i - 1) % SITES) + 1}`;
      const phone = `+2327${String(6000000 + i).padStart(7, "0")}`;
      lines.push(
        `"Guard ${i}",G-${String(i).padStart(4, "0")},${phone},"${1500 + (i % 5) * 100}",${site},01/11/2026,en`,
      );
    }
    // One bad row: no badge. It is reported, the rest still import.
    lines.push(`"No Badge",,,1500,Site 1,,en`);
    const started = Date.now();
    const up = await api
      .upload(
        owner,
        "post",
        "/v1/staff/imports",
        "text/csv",
        Buffer.from(lines.join("\r\n")),
        "guards.csv",
      )
      .expect(201);
    expect(up.body).toMatchObject({
      status: "previewed",
      totalRows: GUARDS + 1,
      validRows: GUARDS,
    });
    expect(up.body.summary).toMatchObject({
      newStaff: GUARDS,
      withSalary: GUARDS,
      canSetPay: true,
    });

    const run = await api.send(owner, "post", `/v1/staff/imports/${up.body.id}/run`).expect(200);
    expect(run.body.status).toBe("queued");
    // The worker would pick this up from the queue; run the same job function here.
    await runStaffImportJob(stack.appDb, tenantId, up.body.id);
    const done = await api.get(owner, `/v1/staff/imports/${up.body.id}`).expect(200);
    expect(done.body).toMatchObject({ status: "done", createdCount: GUARDS, failedCount: 0 });
    expect(Date.now() - started).toBeLessThan(120_000);

    const errs = await api.get(owner, `/v1/staff/imports/${up.body.id}/errors.csv`).expect(200);
    expect(errs.text).toMatch(/Badge number/);

    const list = await api.get(owner, "/v1/staff?limit=200&sort=badge").expect(200);
    expect(list.body.total).toBe(GUARDS);
    expect(list.body.items[0]).toMatchObject({ fullName: "Guard 1", badgeNumber: "G-0001" });
    expect(list.body.items[0].monthlySalaryMinor).toBe("160000");
    guardIds = list.body.items.map((g: { id: string }) => g.id);
  });

  it("importing the same file again updates by badge number instead of duplicating", async () => {
    const csv = "Full name,Badge number,Monthly salary\nGuard One Renamed,g-0001,2000\n";
    const up = await api
      .upload(owner, "post", "/v1/staff/imports", "text/csv", Buffer.from(csv), "again.csv")
      .expect(201);
    expect(up.body.summary).toMatchObject({ newStaff: 0, updatedStaff: 1 });
    await api.send(owner, "post", `/v1/staff/imports/${up.body.id}/run`).expect(200);
    await runStaffImportJob(stack.appDb, tenantId, up.body.id);
    const list = await api.get(owner, "/v1/staff?q=G-0001").expect(200);
    expect(list.body.total).toBe(1);
    expect(list.body.items[0].fullName).toBe("Guard One Renamed");
  });

  it("pay tab: salary history and the daily wage preview", async () => {
    const id = guardIds[0]!;
    const pay = await api.get(owner, `/v1/staff/${id}/pay`).expect(200);
    expect(pay.body.current.amountMinor).toBe("200000");
    expect(pay.body.history.length).toBeGreaterThanOrEqual(2);
    // A change after the first salary needs a reason.
    const today = localDateOf(new Date(), TZ);
    const noReason = await api
      .send(owner, "post", `/v1/staff/${id}/pay`, { monthlySalary: "2100", effectiveFrom: today })
      .expect(400);
    expect(noReason.body.code).toBe("VALIDATION_FAILED");
    await api
      .send(owner, "post", `/v1/staff/${id}/pay`, {
        monthlySalary: "2100",
        effectiveFrom: today,
        reason: "Promotion",
      })
      .expect(201);
    const after = await api.get(owner, `/v1/staff/${id}/pay`).expect(200);
    expect(after.body.current.amountMinor).toBe("210000");
    expect(after.body.dailyWage).toBeDefined();
  });

  const nextMonday = startOfWeek(addDays(localDateOf(new Date(), TZ), 7));
  it("day and night patterns at every site generate a full week, guards included", async () => {
    const started = Date.now();
    for (let i = 0; i < SITES; i++) {
      // Guards are listed by badge, so index i is badge G-(i+1); give each site two guards.
      for (const [name, startTime, guard] of [
        ["Day", "06:00", guardIds[i * 2]!],
        ["Night", "18:00", guardIds[i * 2 + 1]!],
      ] as const) {
        await api
          .send(owner, "post", "/v1/roster-templates", {
            siteId: siteIds[i],
            postId: postIds[i],
            name,
            startTime,
            durationMinutes: 720,
            rule: { kind: "daily" },
            activeFrom: localDateOf(new Date(), TZ),
            guardIds: [guard],
          })
          .expect(201);
      }
    }
    expect(Date.now() - started).toBeLessThan(60_000);
    for (const id of siteIds) {
      const week = await api
        .get(owner, `/v1/schedule/week?siteId=${id}&start=${nextMonday}`)
        .expect(200);
      expect(week.body.days).toHaveLength(7);
      expect(week.body.shifts).toHaveLength(14);
      expect(week.body.shifts.every((s: { filled: number }) => s.filled === 1)).toBe(true);
    }
  });

  it("the nightly top-up changes nothing when the roster is already 4 weeks ahead", async () => {
    const r = await topUpRosters(stack.platformDb, stack.appDb);
    expect(r.created).toBe(0);
    expect(r.failedTenants).toEqual([]);
    const audit = await stack.admin.query(
      "select action from platform_audit_logs where action = 'roster.nightly_top_up_scan'",
    );
    expect(audit.rowCount).toBe(1);
  });

  it("an overlapping booking is refused; a back-to-back second shift needs confirming and approval", async () => {
    const w1 = await api
      .get(owner, `/v1/schedule/week?siteId=${siteIds[0]}&start=${nextMonday}`)
      .expect(200);
    const w2 = await api
      .get(owner, `/v1/schedule/week?siteId=${siteIds[1]}&start=${nextMonday}`)
      .expect(200);
    const dayAt = (w: typeof w1, date: string) =>
      w.body.shifts.find(
        (s: { date: string; startAt: string }) =>
          s.date === date && s.startAt.endsWith("06:00:00.000Z"),
      );
    const s1 = dayAt(w1, nextMonday);
    const s2 = dayAt(w2, nextMonday);
    const guardA = s1.assignments[0].guardId;
    await api.send(owner, "put", `/v1/shifts/${s2.id}`, { requiredGuards: 2 }).expect(200);
    const overlap = await api
      .send(owner, "post", `/v1/shifts/${s2.id}/assignments`, { guardId: guardA })
      .expect(409);
    expect(overlap.body.errors[0].messageKey).toBe("schedule.conflict.OVERLAP");

    // Site 10's night guard calls in sick on Wednesday; the day guard stays on as a second shift.
    const w10 = await api
      .get(owner, `/v1/schedule/week?siteId=${siteIds[9]}&start=${nextMonday}`)
      .expect(200);
    const wed = addDays(nextMonday, 2);
    const day10 = dayAt(w10, wed);
    const night10 = w10.body.shifts.find(
      (s: { date: string; startAt: string }) =>
        s.date === wed && s.startAt.endsWith("18:00:00.000Z"),
    );
    await api.send(owner, "delete", `/v1/assignments/${night10.assignments[0].id}`).expect(200);
    const asg = day10.assignments[0].id;
    const ask = await api
      .send(owner, "post", `/v1/assignments/${asg}/second-shift`, {})
      .expect(200);
    expect(ask.body.status).toBe("needs_confirmation");
    const codes = ask.body.warnings.map((w: { code: string }) => w.code);
    expect(codes).toContain("SECOND_SHIFT_NEEDS_APPROVAL");
    const ok = await api
      .send(owner, "post", `/v1/assignments/${asg}/second-shift`, { confirm: true })
      .expect(200);
    expect(ok.body).toMatchObject({ status: "assigned", isSecondShift: true, needsApproval: true });
    const approved = await api
      .send(owner, "post", `/v1/assignments/${ok.body.assignmentId}/approve`)
      .expect(200);
    expect(approved.body.approvedAt ?? approved.body.ok).toBeTruthy();
  });

  it("a supervisor sees only their sites and the guards working there, without pay", async () => {
    await api
      .send(owner, "post", "/v1/users/invitations", {
        email: "sup@fgs.test",
        fullName: "Site Supervisor",
        role: "SUPERVISOR",
      })
      .expect(201);
    await api.acceptInvite("sup@fgs.test", "Site Supervisor", "supervisor password 1");
    const sup = new Actor();
    await api.webLogin(sup, "/v1/auth", "sup@fgs.test", "supervisor password 1");
    const me = await api.get(owner, "/v1/users").expect(200);
    const supId = (me.body.items ?? me.body).find(
      (u: { email: string }) => u.email === "sup@fgs.test",
    ).id;

    // No sites yet: a scoped person with no sites sees nothing.
    const none = await api.get(sup, "/v1/sites").expect(200);
    expect(none.body.items ?? none.body).toHaveLength(0);

    await api.send(owner, "put", `/v1/users/${supId}/sites`, { siteIds: [siteIds[0]] }).expect(200);
    const sites = await api.get(sup, "/v1/sites").expect(200);
    expect((sites.body.items ?? sites.body).map((s: { id: string }) => s.id)).toEqual([siteIds[0]]);
    const other = await api.get(sup, `/v1/sites/${siteIds[1]}`);
    expect([403, 404]).toContain(other.status);
    await api.get(sup, `/v1/schedule/week?siteId=${siteIds[1]}&start=${nextMonday}`).expect((r) => {
      expect([403, 404]).toContain(r.status);
    });

    const staff = await api.get(sup, "/v1/staff?limit=200").expect(200);
    // 100 guards based at Site 1, plus G-0002 (based at Site 2) who works Site 1's night pattern.
    expect(staff.body.total).toBe(GUARDS / SITES + 1);
    expect(staff.body.items[0].monthlySalaryMinor).toBeUndefined();
    await api.get(sup, `/v1/staff/${guardIds[0]}/pay`).expect(403);
  });

  it("company logo upload checks the picture and gives a short-lived link", async () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(64),
    ]);
    const up = await api.upload(owner, "put", "/v1/company/logo", "image/png", png).expect(200);
    expect(up.body.logoUrl).toBeTruthy();
    const fake = await api
      .upload(owner, "put", "/v1/company/logo", "image/png", Buffer.from("not a picture"))
      .expect(400);
    expect(fake.body.detail).toMatch(/not a picture/);
    const got = await api.get(owner, "/v1/company/logo").expect(200);
    expect(got.body.logoUrl).toBeTruthy();

    // A logo key sent from the browser is ignored: nobody can point their logo at another company's file.
    const company = await api.get(owner, "/v1/company").expect(200);
    const keep = company.body.branding.logoKey as string;
    expect(keep.startsWith(`tenants/${tenantId}/branding/`)).toBe(true);
    await api
      .send(owner, "put", "/v1/company/profile", {
        name: company.body.name,
        country: company.body.country,
        timezone: company.body.timezone,
        currency: company.body.currency,
        locale: company.body.locale,
        branding: {
          primaryColor: "#0F766E",
          logoKey: "tenants/00000000-0000-7000-8000-000000000000/branding/x.png",
        },
      })
      .expect(200);
    const after = await api.get(owner, "/v1/company").expect(200);
    expect(after.body.branding).toEqual({ primaryColor: "#0F766E", logoKey: keep });
  });

  it("removing a site cancels its future shifts", async () => {
    await api.send(owner, "delete", `/v1/sites/${siteIds[9]}`).expect(200);
    const r = await stack.admin.query(
      "select count(*)::int n from shifts where site_id = $1 and status = 'scheduled' and start_at > now()",
      [siteIds[9]],
    );
    expect(r.rows[0].n).toBe(0);
  });
});
