/**
 * Phase 9 end to end (real DB + Redis), spec §18 "done when": a company starts on a trial, is moved
 * to a paid plan, its usage is measured, it is invoiced, it is paused for non-payment after the grace
 * days (office read-only, guards keep working — D-101) and comes back the moment it pays. Also: plan
 * limits (guard limit, client portal), a missing price, the read-only support view (D-103) and the
 * platform health page. The billing maths and the late-payment steps are tested in packages/shared
 * and packages/db; this file checks the API around them.
 */
import { runDunningTick, runUsageTick } from "@guardops/db";
import { circlePolygon } from "@guardops/shared";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TenantDb } from "../src/tenancy/tenant-db.service.js";
import { Actor, client, dockerAvailable, type Stack, startStack } from "./support/harness.js";
import { asPhone, newGuard, Phone } from "./support/phone.js";

const SITE: [number, number] = [-13.2317, 8.4657];
const DAY = 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");

const FEATURES = {
  clientPortal: true,
  whatsapp: true,
  sms: true,
  patrolPhotoNotes: true,
  patrolVoiceNotes: true,
  faceMatch: false,
};

describe.skipIf(!dockerAvailable)("Phase 9 plans, billing, support view and health API", () => {
  let stack: Stack;
  let api: ReturnType<typeof client>;
  let platform: Actor;
  let owner: Actor;
  let tenantId: string;
  let siteId: string;
  const phone = new Phone();
  let invoiceId: string;
  let invoiceNumber: string;
  let dueAt: Date;
  const q = (sql: string, p: unknown[] = []) => stack.admin.query(sql, p);
  const forget = () => stack.app.get(TenantDb).forgetStatus(tenantId);
  const now = new Date();
  const last =
    now.getUTCMonth() === 0
      ? { y: now.getUTCFullYear() - 1, m: 12 }
      : { y: now.getUTCFullYear(), m: now.getUTCMonth() };
  const daysInLast = new Date(Date.UTC(last.y, last.m, 0)).getUTCDate();

  /** Ten guards on every day of last month on the given plan (what the meter would have written). */
  async function lastMonthUsage(planCode: string, y = last.y, m = last.m) {
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    for (let d = 1; d <= days; d++)
      await q(
        `insert into usage_daily (tenant_id, date, active_guards, guard_accounts, sites, messages, status, plan_code, billable)
         values ($1, $2, 10, 12, 1, 0, 'active', $3, true)`,
        [tenantId, `${y}-${pad(m)}-${pad(d)}`, planCode],
      );
  }

  beforeAll(async () => {
    stack = await startStack();
    api = client(stack);
    platform = new Actor();
    await api.webLogin(
      platform,
      "/v1/platform/auth",
      "founder@platform.test",
      "platform password 1",
    );
    // Like api.newCompany, but with the platform session above (a second sign-in would need MFA).
    const created = await api
      .send(platform, "post", "/v1/platform/tenants", {
        name: "Freetown Guard Co",
        country: "SL",
        timezone: "Africa/Freetown",
        currency: "SLE",
        locale: "en-SL",
        ownerEmail: "owner@phase9.test",
        ownerName: "Company Owner",
      })
      .expect(201);
    tenantId = created.body.id;
    await api.acceptInvite("owner@phase9.test", "Company Owner", "owner password 123");
    owner = new Actor();
    await api.webLogin(owner, "/v1/auth", "owner@phase9.test", "owner password 123");
    const site = await api
      .send(owner, "post", "/v1/sites", {
        name: "Harbour Gate",
        address: "Wharf Rd",
        boundary: circlePolygon(SITE, 80),
        radiusM: 80,
      })
      .expect(201);
    siteId = site.body.id;
  }, 600_000);

  afterAll(async () => {
    await stack?.stop();
  });

  it("a new company starts on the trial plan", async () => {
    const me = await api.get(owner, "/v1/auth/me").expect(200);
    expect(me.body.company.status).toBe("trial");
    expect(me.body.company.billing.plan.code).toBe("trial");
    expect(me.body.company.billing.plan.limits.maxGuards).toBe(50);
    const plans = await api.get(platform, "/v1/platform/plans").expect(200);
    expect(plans.body.map((p: { code: string }) => p.code).sort()).toEqual([
      "premium",
      "standard",
      "trial",
    ]);
    expect(plans.body.find((p: { code: string }) => p.code === "trial").companies).toBe(1);
    // Companies can't use the console.
    await api
      .get(owner, "/v1/platform/plans")
      .expect((r) => expect([401, 403]).toContain(r.status));
  });

  it("enforces the guard limit with plain words", async () => {
    await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/plan-overrides`, {
        overrides: { features: {}, limits: { maxGuards: 1 } },
        reason: "Testing the guard limit",
      })
      .expect(200);
    await newGuard(api, stack.http, owner, phone, {
      fullName: "Fatmata Sesay",
      badgeNumber: "FGC-001",
      homeSiteId: siteId,
    });
    const r = await api
      .send(owner, "post", "/v1/staff", {
        fullName: "Ibrahim Koroma",
        badgeNumber: "FGC-002",
        homeSiteId: siteId,
      })
      .expect(403);
    expect(r.body.code).toBe("PLAN_LIMIT");
    expect(r.body.detail).toMatch(/1 guard/);
    const audit = await api
      .get(owner, "/v1/audit?action=company.plan_overrides_changed")
      .expect(200);
    expect(audit.body.items[0].data.reason).toBe("Testing the guard limit");
  });

  it("switches the client portal off when the plan doesn't include it", async () => {
    await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/plan-overrides`, {
        overrides: { features: { clientPortal: false }, limits: {} },
        reason: "Testing a feature switch",
      })
      .expect(200);
    const r = await api
      .send(owner, "post", "/v1/users/invitations", {
        email: "client@phase9.test",
        fullName: "Client Contact",
        role: "CLIENT_VIEWER",
      })
      .expect(403);
    expect(r.body.code).toBe("PLAN_LIMIT");
    await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/plan-overrides`, {
        overrides: { features: {}, limits: {} },
        reason: "Back to the plan",
      })
      .expect(200);
  });

  it("converts the trial to a paid plan: the company becomes active", async () => {
    await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/plan`, {
        planCode: "nope",
        reason: "Typo",
      })
      .expect(404);
    const r = await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/plan`, {
        planCode: "standard",
        reason: "Signed the contract",
      })
      .expect(200);
    expect(r.body.statusChange).toMatchObject({ to: "active", reason: "converted" });
    expect(r.body.messageQuotaMonthly).toBe(1000);
    const me = await api.get(owner, "/v1/auth/me").expect(200);
    expect(me.body.company.status).toBe("active");
    expect(me.body.company.billing.plan.code).toBe("standard");
    const audit = await api.get(owner, "/v1/audit?action=company.plan_changed").expect(200);
    expect(audit.body.items[0].data).toMatchObject({ from: "trial", to: "standard" });
  });

  it("measures usage: the console and the company both see it", async () => {
    // The meter writes finished days only (up to yesterday): pretend the company joined 3 days ago.
    await q(`update tenants set created_at = now() - interval '3 days' where id = $1`, [tenantId]);
    const r = await runUsageTick(stack.appDb, stack.platformDb, new Date());
    expect(r).toEqual({ tenants: 1, days: 3 });
    // Idempotent: a second run writes nothing.
    expect((await runUsageTick(stack.appDb, stack.platformDb, new Date())).days).toBe(0);
    const c = await api.get(platform, `/v1/platform/tenants/${tenantId}/billing`).expect(200);
    const measured = [...c.body.usage.lastMonth.days, ...c.body.usage.thisMonth.days];
    expect(measured).toHaveLength(3);
    expect(measured.every((d: { planCode: string; billable: boolean }) => d.billable)).toBe(true);
    expect(c.body.company.planCode).toBe("standard");
    expect(c.body.planPrice).toBe("5000");
    const own = await api.get(owner, "/v1/billing").expect(200);
    expect(own.body.currency).toBe("SLE");
    expect(own.body.pricePerGuardMinor).toBe("5000");
    expect(own.body.usage.daysMeasured).toBeGreaterThan(0);
    expect(own.body.terms).toEqual({ invoiceDueDays: 14, graceDays: 7 });
    expect(own.body.onlinePayment).toBe(false);
  });

  it("drafts last month's invoice, takes a discount line and issues it", async () => {
    await lastMonthUsage("standard");
    const d = await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/invoices`, {
        year: last.y,
        month: last.m,
      })
      .expect(201);
    expect(d.body.status).toBe("draft");
    expect(d.body.activeGuardDays).toBe(10 * daysInLast);
    expect(d.body.totalMinor).toBe("50000"); // 10 guards × 50.00 SLE
    invoiceId = d.body.id;
    // Drafts are the platform's work in progress: the company doesn't see them.
    const own = await api.get(owner, "/v1/billing").expect(200);
    expect(own.body.invoices).toHaveLength(0);

    await api
      .send(platform, "post", `/v1/platform/invoices/${invoiceId}/lines`, {
        lines: [{ description: "Launch discount", amount: "-50.00" }],
      })
      .expect(200)
      .expect((r) => expect(r.body.totalMinor).toBe("45000"));
    const i = await api
      .send(platform, "post", `/v1/platform/invoices/${invoiceId}/issue`)
      .expect(200);
    expect(i.body.status).toBe("issued");
    expect(i.body.number).toMatch(/^INV-\d{4}-\d{6}$/);
    invoiceNumber = i.body.number;
    dueAt = new Date(i.body.dueAt);
    expect(Math.round((dueAt.getTime() - new Date(i.body.issuedAt).getTime()) / DAY)).toBe(14);
    // Issued: it can't change any more.
    await api
      .send(platform, "post", `/v1/platform/invoices/${invoiceId}/lines`, { lines: [] })
      .expect(409);
    await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/invoices`, {
        year: last.y,
        month: last.m,
      })
      .expect(409);
    // The owner got it by email, and sees it in Settings → Plan & billing with a PDF.
    expect(
      stack.mail.sent.some(
        (m) => m.to === "owner@phase9.test" && m.subject.includes(invoiceNumber),
      ),
    ).toBe(true);
    const own2 = await api.get(owner, "/v1/billing").expect(200);
    expect(own2.body.invoices.map((x: { number: string }) => x.number)).toEqual([invoiceNumber]);
    const pdf = await api.get(owner, `/v1/billing/invoices/${invoiceId}/pdf`).expect(200);
    expect(pdf.headers["content-type"]).toMatch(/application\/pdf/);
    expect(pdf.body.subarray(0, 5).toString()).toBe("%PDF-");
    await api.get(platform, `/v1/platform/invoices/${invoiceId}/pdf`).expect(200);
    const list = await api.get(platform, "/v1/platform/invoices?status=issued").expect(200);
    expect(list.body[0]).toMatchObject({ number: invoiceNumber, companyName: "Freetown Guard Co" });
  });

  it("late payment: past due after the due date, paused after the grace days", async () => {
    const t1 = await runDunningTick(stack.platformDb, new Date(dueAt.getTime() + DAY));
    expect(t1.changes).toEqual([
      expect.objectContaining({ tenantId, to: "past_due", reason: "invoice_overdue" }),
    ]);
    expect(t1.mails.some((m) => m.to === "owner@phase9.test")).toBe(true);
    forget();
    expect((await api.get(owner, "/v1/auth/me").expect(200)).body.company.status).toBe("past_due");
    // Past due still works normally.
    await api
      .send(owner, "put", "/v1/company/onboarding/strictness", { strictness: "maximum" })
      .expect(200);

    const t2 = await runDunningTick(stack.platformDb, new Date(dueAt.getTime() + 8 * DAY));
    expect(t2.changes).toEqual([
      expect.objectContaining({ tenantId, to: "suspended", suspendedFor: "nonpayment" }),
    ]);
    forget();
    const me = await api.get(owner, "/v1/auth/me").expect(200);
    expect(me.body.company).toMatchObject({ status: "suspended", suspendedFor: "nonpayment" });
  });

  it("paused for non-payment: the office is read-only, guards keep working", async () => {
    await api.get(owner, "/v1/company").expect(200);
    const w = await api
      .send(owner, "put", "/v1/company/onboarding/strictness", { strictness: "standard" })
      .expect(403);
    expect(w.body.code).toBe("TENANT_SUSPENDED");
    await asPhone(stack.http, phone, "get", "/v1/me/today").expect(200);
  });

  it("paying in full brings the company back at once", async () => {
    await api
      .send(platform, "post", `/v1/platform/invoices/${invoiceId}/payments`, {
        amount: "500.00",
        method: "mobile_money",
        reference: "OM-123456",
        paidOn: now.toISOString().slice(0, 10),
      })
      .expect(409); // more than is owed
    const r = await api
      .send(platform, "post", `/v1/platform/invoices/${invoiceId}/payments`, {
        amount: "450.00",
        method: "mobile_money",
        reference: "OM-123456",
        paidOn: now.toISOString().slice(0, 10),
      })
      .expect(201);
    expect(r.body.invoice.status).toBe("paid");
    const me = await api.get(owner, "/v1/auth/me").expect(200);
    expect(me.body.company).toMatchObject({ status: "active", suspendedFor: null });
    await api
      .send(owner, "put", "/v1/company/onboarding/strictness", { strictness: "standard" })
      .expect(200);
    const c = await api.get(platform, `/v1/platform/tenants/${tenantId}/billing`).expect(200);
    expect(c.body.payments).toHaveLength(1);
    expect(c.body.statusHistory.map((h: { to: string }) => h.to)).toEqual([
      "active",
      "suspended",
      "past_due",
      "active",
    ]);
    // A paid invoice can't be cancelled.
    await api
      .send(platform, "post", `/v1/platform/invoices/${invoiceId}/void`, { reason: "Mistake" })
      .expect(409);
  });

  it("a pause made by hand still stops guards (and the late-payment tick leaves it alone)", async () => {
    await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/status`, {
        status: "suspended",
        reason: "Contract dispute",
      })
      .expect(200);
    const g = await asPhone(stack.http, phone, "get", "/v1/me/today").expect(403);
    expect(g.body.code).toBe("TENANT_SUSPENDED");
    const t = await runDunningTick(stack.platformDb, new Date());
    expect(t.changes).toHaveLength(0);
    await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/status`, {
        status: "active",
        reason: "Resolved",
      })
      .expect(200);
    await asPhone(stack.http, phone, "get", "/v1/me/today").expect(200);
  });

  it("refuses to issue an invoice with no price in the company's currency", async () => {
    const plan = await api
      .send(platform, "post", "/v1/platform/plans", {
        code: "naira-only",
        name: "Naira only",
        prices: { NGN: "150000" },
        features: FEATURES,
        limits: { maxGuards: 100, messageQuotaMonthly: 500, photoRetentionDaysMax: 90 },
      })
      .expect(201);
    expect(plan.body.prices).toEqual({ NGN: "150000" });
    const before = last.m === 1 ? { y: last.y - 1, m: 12 } : { y: last.y, m: last.m - 1 };
    await lastMonthUsage("naira-only", before.y, before.m);
    const d = await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/invoices`, {
        year: before.y,
        month: before.m,
      })
      .expect(201);
    expect(d.body.problem).toBe("no_price");
    expect(d.body.problemText).toMatch(/no price/);
    const r = await api
      .send(platform, "post", `/v1/platform/invoices/${d.body.id}/issue`)
      .expect(409);
    expect(r.body.detail).toMatch(/Fix the problem/);
    // A draft that shouldn't go out can be cancelled.
    const v = await api
      .send(platform, "post", `/v1/platform/invoices/${d.body.id}/void`, { reason: "Wrong plan" })
      .expect(200);
    expect(v.body.invoice.status).toBe("void");
  });

  it("support view: one-time link, read-only, recorded, and the owner is told", async () => {
    await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/support-view`, { reason: "short" })
      .expect(400); // a real reason is required
    const s = await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/support-view`, {
        reason: "Owner asked why the invoice changed",
        minutes: 15,
      })
      .expect(201);
    const code = (s.body.url as string).split("#")[1]!;
    expect(code.length).toBeGreaterThan(20);
    const viewer = new Actor();
    viewer.absorb(
      await request(stack.http).post("/v1/auth/support-view").send({ code }).expect(200),
    );
    // Single use.
    const again = await request(stack.http)
      .post("/v1/auth/support-view")
      .send({ code })
      .expect(410);
    expect(again.body.code).toBe("LINK_EXPIRED");

    const me = await api.get(viewer, "/v1/auth/me").expect(200);
    expect(me.body.impersonation).toMatchObject({
      sessionId: s.body.id,
      byName: "Founder",
      reason: "Owner asked why the invoice changed",
    });
    expect(me.body.user.role).toBe("OWNER");
    await api.get(viewer, "/v1/billing").expect(200);
    const w = await api
      .send(viewer, "put", "/v1/company/onboarding/strictness", { strictness: "maximum" })
      .expect(403);
    expect(w.body.code).toBe("SUPPORT_READ_ONLY");
    // The owner is told by email and sees it in their audit log.
    expect(
      stack.mail.sent.some(
        (m) => m.to === "owner@phase9.test" && /support is viewing/.test(m.subject),
      ),
    ).toBe(true);
    const audit = await api.get(owner, "/v1/audit?action=company.support_view_started").expect(200);
    expect(audit.body.items[0].data.reason).toBe("Owner asked why the invoice changed");
    // Every request in the view is in the platform audit log.
    const logged = await q(
      `select count(*)::int as n from platform_audit_logs where action = 'platform.impersonation_request' and target_tenant_id = $1`,
      [tenantId],
    );
    expect(logged.rows[0].n).toBeGreaterThanOrEqual(3);
    const refused = await q(
      `select count(*)::int as n from platform_audit_logs where action = 'platform.impersonation_request' and target_tenant_id = $1 and data->>'refused' = 'true'`,
      [tenantId],
    );
    expect(refused.rows[0].n).toBe(1);

    await api.send(viewer, "post", "/v1/auth/support-view/end").expect(200);
    await api.get(viewer, "/v1/auth/me").expect(401);
    const c = await api.get(platform, `/v1/platform/tenants/${tenantId}/billing`).expect(200);
    expect(c.body.supportSessions[0]).toMatchObject({ id: s.body.id, endedBy: "support" });
  });

  it("the console can end a support view early", async () => {
    const s = await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/support-view`, {
        reason: "Checking the alerts settings",
      })
      .expect(201);
    const viewer = new Actor();
    viewer.absorb(
      await request(stack.http)
        .post("/v1/auth/support-view")
        .send({ code: (s.body.url as string).split("#")[1] })
        .expect(200),
    );
    await api.get(viewer, "/v1/auth/me").expect(200);
    await api
      .send(platform, "post", `/v1/platform/tenants/${tenantId}/support-view/${s.body.id}/end`)
      .expect(200);
    await api.get(viewer, "/v1/auth/me").expect(401);
  });

  it("platform settings and health", async () => {
    await api
      .send(platform, "post", "/v1/platform/settings/billing", {
        fromName: "GuardOps Ltd",
        paymentInstructions: "Orange Money 076 000000, reference = invoice number",
      })
      .expect(200);
    const s = await api.get(platform, "/v1/platform/settings/billing").expect(200);
    expect(s.body.fromName).toBe("GuardOps Ltd");
    const h = await api.get(platform, "/v1/platform/health").expect(200);
    expect(h.body.minutes).toHaveLength(60);
    const total = h.body.minutes.reduce((n: number, m: { requests: number }) => n + m.requests, 0);
    expect(total).toBeGreaterThan(10);
    expect(h.body.queues).not.toBeUndefined();
    await api
      .get(owner, "/v1/platform/health")
      .expect((r) => expect([401, 403]).toContain(r.status));
  });
});
