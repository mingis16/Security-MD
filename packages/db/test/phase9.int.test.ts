/**
 * Phase 9 billing on a real database (spec §12.4, D-098 … D-105):
 * - the meter writes one row per company-day (catch-up 7 days, idempotent); trial days are not billable;
 * - the monthly draft = average active guards per day × the plan price in the company's currency;
 *   hand-added lines survive a rebuild; a missing price blocks issuing;
 * - issuing numbers the invoice and sets the due date from the company's terms;
 * - overdue → past due → paused for non-payment after the grace days; a manual pause is never touched;
 * - paying in full reactivates at once; trial reminders go out once each.
 */
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db, newId, withTenant } from "../src/client";
import {
  companyBillingState,
  generateDraftInvoice,
  InvoiceProblem,
  issueInvoice,
  measureUsage,
  meterCompany,
  monthUsage,
  recordInvoicePayment,
  runDraftInvoices,
  runDunningTick,
  setManualLines,
  voidInvoice,
  writeUsage,
} from "../src/jobs/billing";
import { withPlanChannels } from "../src/jobs/alerts";
import { tenantsWithClientContacts } from "../src/jobs/client-report";
import { hasDocker, startTestDb, type TestDb } from "./support/pg";

/** The database's own message (Drizzle wraps it as "Failed query: …" with the cause attached). */
const dbError = (p: Promise<unknown>) =>
  p.then(
    () => "no error",
    (e: Error & { cause?: Error }) => e.cause?.message ?? e.message,
  );

describe.skipIf(!hasDocker)("Phase 9 billing", () => {
  let db: TestDb;
  let appDb: Db;
  let platformDb: Db;
  const pools: pg.Pool[] = [];
  const q = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);
  const square = `ST_GeomFromText('POLYGON((-13.231 8.465, -13.230 8.465, -13.230 8.466, -13.231 8.466, -13.231 8.465))', 4326)`;

  interface Company {
    tenantId: string;
    siteId: string;
    ownerEmail: string;
    guards: string[];
  }

  async function company(
    slug: string,
    o: {
      plan?: string;
      status?: string;
      suspendedFor?: string | null;
      currency?: string;
      trialEndsAt?: Date | null;
      guards?: number;
    } = {},
  ): Promise<Company> {
    const c: Company = {
      tenantId: newId(),
      siteId: newId(),
      ownerEmail: `owner-${slug}@example.test`,
      guards: [],
    };
    await q(
      `insert into tenants (id, name, slug, country, timezone, currency, plan_code, status, suspended_for, trial_ends_at, created_at)
       values ($1, $2, $3, 'SL', 'Africa/Freetown', $4, $5, $6, $7, $8, '2026-10-01T00:00:00Z')`,
      [
        c.tenantId,
        `Company ${slug}`,
        `${slug}-${c.tenantId.slice(-6)}`,
        o.currency ?? "SLE",
        o.plan ?? "standard",
        o.status ?? "active",
        o.suspendedFor ?? null,
        o.trialEndsAt ?? null,
      ],
    );
    await q(
      `insert into sites (id, tenant_id, name, timezone, geofence, center)
       values ($1, $2, 'Aberdeen Bank', 'Africa/Freetown', ${square}, ST_SetSRID(ST_MakePoint(-13.2305, 8.4655), 4326))`,
      [c.siteId, c.tenantId],
    );
    await q(
      `insert into users (id, tenant_id, role, full_name, email) values ($1, $2, 'OWNER', 'Owner', $3)`,
      [newId(), c.tenantId, c.ownerEmail],
    );
    for (let i = 0; i < (o.guards ?? 3); i++) {
      const id = newId();
      await q(`insert into users (id, tenant_id, role, full_name) values ($1, $2, 'GUARD', $3)`, [
        id,
        c.tenantId,
        `Guard ${i + 1}`,
      ]);
      c.guards.push(id);
    }
    return c;
  }

  /** A 12-hour day shift (Freetown = UTC). */
  async function shift(c: Company, guard: string, date: string, status = "completed") {
    const start = new Date(`${date}T07:00:00Z`);
    const end = new Date(`${date}T19:00:00Z`);
    const shiftId = newId();
    await q(
      `insert into shifts (id, tenant_id, site_id, start_at, end_at) values ($1, $2, $3, $4, $5)`,
      [shiftId, c.tenantId, c.siteId, start, end],
    );
    await q(
      `insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at, status)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [newId(), c.tenantId, shiftId, guard, start, end, status],
    );
  }

  const nov = (d: number) => `2026-11-${String(d).padStart(2, "0")}`;

  /** Meter every day of November as the worker would have. */
  async function meterNovember(c: Company) {
    await withTenant(appDb, c.tenantId, async (tx) => {
      for (let d = 1; d <= 30; d++)
        await writeUsage(tx, c.tenantId, {
          ...(await measureUsage(tx, c.tenantId, nov(d))),
          storageBytes: null,
        });
    });
  }

  const tenant = async (c: Company) =>
    (
      await q(`select status, suspended_for, status_reason from tenants where id = $1`, [
        c.tenantId,
      ])
    ).rows[0] as { status: string; suspended_for: string | null; status_reason: string | null };

  let a: Company; // standard plan, SLE: the main story
  let ngn: Company; // standard plan, NGN: no price
  let trial: Company; // trial plan

  beforeAll(async () => {
    db = await startTestDb();
    const x = createDb({ connectionString: db.appUrl, max: 4 });
    const p = createDb({ connectionString: db.platformUrl, max: 2 });
    appDb = x.db;
    platformDb = p.db;
    pools.push(x.pool, p.pool);

    a = await company("bill-a");
    const [g1, g2, g3] = a.guards as [string, string, string];
    for (let d = 1; d <= 30; d++) await shift(a, g1, nov(d));
    for (let d = 1; d <= 15; d++) await shift(a, g2, nov(d));
    await shift(a, g3, nov(10), "cancelled"); // not counted
    await shift(a, g3, nov(11), "replaced"); // not counted
    await shift(a, g3, nov(12), "on_leave"); // not counted
    await shift(a, g2, nov(30), "no_show"); // booked: counts (g2 has a shift that day)

    ngn = await company("bill-ngn", { currency: "NGN" });
    await shift(ngn, ngn.guards[0]!, nov(3));

    trial = await company("bill-trial", {
      plan: "trial",
      status: "trial",
      trialEndsAt: new Date("2026-12-30T12:00:00Z"),
    });
    await shift(trial, trial.guards[0]!, nov(5));
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    await db?.stop();
  });

  describe("usage meter", () => {
    it("counts guards with a shift that day (not replaced, cancelled or on leave)", async () => {
      const u = await withTenant(appDb, a.tenantId, (tx) => measureUsage(tx, a.tenantId, nov(10)));
      expect(u).toMatchObject({
        activeGuards: 2,
        guardAccounts: 3,
        sites: 1,
        messages: 0,
        status: "active",
        planCode: "standard",
        billable: true,
      });
      const day30 = await withTenant(appDb, a.tenantId, (tx) =>
        measureUsage(tx, a.tenantId, nov(30)),
      );
      expect(day30.activeGuards).toBe(2);
    });

    it("trial days are measured but never billable", async () => {
      const u = await withTenant(appDb, trial.tenantId, (tx) =>
        measureUsage(tx, trial.tenantId, nov(5)),
      );
      expect(u).toMatchObject({ activeGuards: 1, billable: false, planCode: "trial" });
    });

    it("catches up at most 7 days, up to yesterday, and only once", async () => {
      const now = new Date("2026-12-01T03:00:00Z");
      const run = () =>
        withTenant(appDb, a.tenantId, (tx) =>
          meterCompany(tx, a.tenantId, now, {
            store: {
              get: async () => null,
              put: async () => {},
              delete: async () => {},
              sizeOfPrefix: async (prefix) => (prefix === `tenants/${a.tenantId}/` ? 4096 : -1),
            },
          }),
        );
      expect(await run()).toEqual([nov(24), nov(25), nov(26), nov(27), nov(28), nov(29), nov(30)]);
      expect(await run()).toEqual([]);
      const rows = (
        await q(
          `select date::text as date, storage_bytes from usage_daily where tenant_id = $1 order by date`,
          [a.tenantId],
        )
      ).rows;
      expect(rows).toHaveLength(7);
      // Storage is listed once, for the newest day only.
      expect(rows.at(-1)).toEqual({ date: nov(30), storage_bytes: "4096" });
      expect(rows[0].storage_bytes).toBeNull();
    });
  });

  describe("monthly invoice", () => {
    let invoiceId: string;

    it("drafts average active guards per day × the plan price (D-099)", async () => {
      await meterNovember(a);
      const inv = await platformDb.transaction((tx) =>
        generateDraftInvoice(tx, a.tenantId, 2026, 11),
      );
      // g1 30 days + g2 16 days (1–15 and the no-show on the 30th) = 46 guard-days over 30 days.
      expect(inv).toMatchObject({
        status: "draft",
        currency: "SLE",
        planCode: "standard",
        activeGuardDays: 46,
        problem: null,
        totalMinor: "7667", // 5000 × 46 ÷ 30 = 7666.67 → 7667
      });
      expect(inv!.lines).toHaveLength(1);
      expect(inv!.lines[0]).toMatchObject({
        kind: "guards",
        quantityHundredths: 153,
        unitMinor: "5000",
      });
      expect(inv!.lines[0]!.description).toContain(
        "average 1.53 active guards a day in November 2026",
      );
      invoiceId = inv!.id;
    });

    it("a rebuild changes nothing when nothing changed, and keeps lines added by hand", async () => {
      const same = await platformDb.transaction((tx) =>
        generateDraftInvoice(tx, a.tenantId, 2026, 11),
      );
      expect(same!.id).toBe(invoiceId);
      const edited = await platformDb.transaction((tx) =>
        setManualLines(tx, invoiceId, [{ description: "Pilot discount", amountMinor: -667n }]),
      );
      expect(edited.totalMinor).toBe("7000");
      const rebuilt = await platformDb.transaction((tx) =>
        generateDraftInvoice(tx, a.tenantId, 2026, 11),
      );
      expect(rebuilt!.lines.map((l) => l.kind)).toEqual(["guards", "manual"]);
      expect(rebuilt!.totalMinor).toBe("7000");
    });

    it("a company on trial all month gets no invoice", async () => {
      await meterNovember(trial);
      expect(
        await platformDb.transaction((tx) => generateDraftInvoice(tx, trial.tenantId, 2026, 11)),
      ).toBeNull();
    });

    it("no price in the company's currency → problem no_price, cannot be issued", async () => {
      await meterNovember(ngn);
      const inv = await platformDb.transaction((tx) =>
        generateDraftInvoice(tx, ngn.tenantId, 2026, 11),
      );
      expect(inv).toMatchObject({ currency: "NGN", problem: "no_price", totalMinor: "0" });
      await expect(
        platformDb.transaction((tx) => issueInvoice(tx, inv!.id, new Date())),
      ).rejects.toThrow(InvoiceProblem);
      // The founder adds an NGN price; the rebuild clears the problem.
      await q(`update plans set prices = prices || '{"NGN": "150000"}' where code = 'standard'`);
      const fixed = await platformDb.transaction((tx) =>
        generateDraftInvoice(tx, ngn.tenantId, 2026, 11),
      );
      expect(fixed).toMatchObject({ problem: null, totalMinor: "5000" }); // 150000 × 1 ÷ 30
      await q(`update plans set prices = prices - 'NGN' where code = 'standard'`);
    });

    it("the company can read its invoice but never change it", async () => {
      const r = await withTenant(appDb, a.tenantId, (tx) =>
        tx.execute(sql`select total_minor::text as t from invoices`),
      );
      expect(r.rows).toEqual([{ t: "7000" }]);
      expect(
        await dbError(
          withTenant(appDb, a.tenantId, (tx) =>
            tx.execute(sql`update invoices set total_minor = 1`),
          ),
        ),
      ).toMatch(/permission denied/);
    });

    it("issuing numbers it and sets the due date from the company's terms", async () => {
      await q(`update tenants set invoice_due_days = 10, grace_days = 5 where id = $1`, [
        a.tenantId,
      ]);
      const issued = await platformDb.transaction((tx) =>
        issueInvoice(tx, invoiceId, new Date("2026-12-02T09:00:00Z")),
      );
      expect(issued.number).toMatch(/^INV-2026-\d{6}$/);
      expect(issued.status).toBe("issued");
      expect(issued.dueAt).toEqual(new Date("2026-12-12T09:00:00Z"));
      // Issued once only, and never rebuilt.
      await expect(
        platformDb.transaction((tx) => issueInvoice(tx, invoiceId, new Date())),
      ).rejects.toThrow("not_draft");
      const again = await platformDb.transaction((tx) =>
        generateDraftInvoice(tx, a.tenantId, 2026, 11),
      );
      expect(again!.status).toBe("issued");
    });
  });

  describe("late payment (D-100, D-101)", () => {
    let manual: Company;
    let invoiceId: string;

    beforeAll(async () => {
      manual = await company("bill-manual", { status: "suspended", suspendedFor: "manual" });
      invoiceId = (
        await q(`select id from invoices where tenant_id = $1 and status = 'issued'`, [a.tenantId])
      ).rows[0].id;
    });

    it("before the due date nothing happens", async () => {
      const r = await runDunningTick(platformDb, new Date("2026-12-11T09:00:00Z"));
      expect(r.changes.filter((c) => c.tenantId === a.tenantId)).toEqual([]);
      expect((await tenant(a)).status).toBe("active");
    });

    it("overdue → past due, and the owner is told when the office will pause", async () => {
      const now = new Date("2026-12-13T09:00:00Z");
      const r = await runDunningTick(platformDb, now);
      expect(r.changes.find((c) => c.tenantId === a.tenantId)).toMatchObject({
        from: "active",
        to: "past_due",
        reason: "invoice_overdue",
      });
      const mail = r.mails.find((m) => m.tenantId === a.tenantId);
      expect(mail?.to).toBe(a.ownerEmail);
      expect(mail?.text).toContain("2026-12-17"); // due 12th + 5 grace days
      expect(mail?.text).toContain("Guards keep working");
      const state = await withTenant(appDb, a.tenantId, (tx) =>
        companyBillingState(tx, a.tenantId, now),
      );
      expect(state?.owed).toEqual({
        reason: "invoice_overdue",
        since: "2026-12-12T09:00:00.000Z",
        pauseOn: "2026-12-17T09:00:00.000Z",
      });
      // The same tick again changes and sends nothing.
      const again = await runDunningTick(platformDb, now);
      expect(again.changes.filter((c) => c.tenantId === a.tenantId)).toEqual([]);
      expect(again.mails.filter((m) => m.tenantId === a.tenantId)).toEqual([]);
    });

    it("after the grace days → paused for non-payment; a manual pause is never touched", async () => {
      const r = await runDunningTick(platformDb, new Date("2026-12-17T09:30:00Z"));
      expect(r.changes.find((c) => c.tenantId === a.tenantId)).toMatchObject({
        to: "suspended",
        suspendedFor: "nonpayment",
      });
      expect(await tenant(a)).toMatchObject({ status: "suspended", suspended_for: "nonpayment" });
      expect(await tenant(manual)).toMatchObject({ status: "suspended", suspended_for: "manual" });
      expect(r.changes.find((c) => c.tenantId === manual.tenantId)).toBeUndefined();
      const audit = await q(
        `select data from audit_logs where tenant_id = $1 and action = 'company.status_changed' order by created_at`,
        [a.tenantId],
      );
      expect(audit.rows.map((x) => x.data.to)).toEqual(["past_due", "suspended"]);
    });

    it("guards keep working: rosters and client reports still include the company", async () => {
      await q(`insert into clients (id, tenant_id, name) values ($1, $2, 'Bank')`, [
        newId(),
        a.tenantId,
      ]);
      const clientId = (await q(`select id from clients where tenant_id = $1`, [a.tenantId]))
        .rows[0].id;
      await q(
        `insert into users (id, tenant_id, role, full_name, email, client_id) values ($1, $2, 'CLIENT_VIEWER', 'Client', 'client@example.test', $3)`,
        [newId(), a.tenantId, clientId],
      );
      expect(await tenantsWithClientContacts(platformDb)).toContain(a.tenantId);
      // No client portal in the plan → no daily report.
      await q(
        `update tenants set plan_overrides = '{"features": {"clientPortal": false}, "limits": {}}' where id = $1`,
        [a.tenantId],
      );
      expect(await tenantsWithClientContacts(platformDb)).not.toContain(a.tenantId);
      await q(
        `update tenants set plan_overrides = '{"features": {}, "limits": {}}' where id = $1`,
        [a.tenantId],
      );
    });

    it("a payment must not exceed what is owed; a part payment keeps the pause", async () => {
      const now = new Date("2026-12-18T10:00:00Z");
      await expect(
        platformDb.transaction((tx) =>
          recordInvoicePayment(
            tx,
            {
              invoiceId,
              amountMinor: 7001n,
              method: "bank",
              reference: "TRX-1",
              paidOn: "2026-12-18",
            },
            now,
          ),
        ),
      ).rejects.toThrow("more_than_owed");
      const part = await platformDb.transaction((tx) =>
        recordInvoicePayment(
          tx,
          {
            invoiceId,
            amountMinor: 3000n,
            method: "mobile_money",
            reference: "OM-555",
            paidOn: "2026-12-18",
          },
          now,
        ),
      );
      expect(part.invoice).toMatchObject({ status: "issued", paidMinor: "3000" });
      expect(part.statusChange).toBeNull();
      expect((await tenant(a)).status).toBe("suspended");
    });

    it("paying the rest reactivates at once", async () => {
      const now = new Date("2026-12-19T10:00:00Z");
      const rest = await platformDb.transaction((tx) =>
        recordInvoicePayment(
          tx,
          {
            invoiceId,
            amountMinor: 4000n,
            method: "bank",
            reference: "TRX-2",
            paidOn: "2026-12-19",
          },
          now,
        ),
      );
      expect(rest.invoice).toMatchObject({ status: "paid", paidMinor: "7000" });
      expect(rest.statusChange).toMatchObject({ from: "suspended", to: "active", reason: "paid" });
      expect(await tenant(a)).toMatchObject({ status: "active", suspended_for: null });
      // Payments are append-only, even for the platform connection.
      expect(
        await dbError(platformDb.execute(sql`update invoice_payments set amount_minor = 1`)),
      ).toMatch(/append-only/);
    });

    it("paid invoices cannot be voided; a draft can", async () => {
      await expect(
        platformDb.transaction((tx) => voidInvoice(tx, invoiceId, "mistake", new Date())),
      ).rejects.toThrow("not_issued");
      const ngnDraft = (
        await q(`select id from invoices where tenant_id = $1 and status = 'draft'`, [ngn.tenantId])
      ).rows[0].id;
      const v = await platformDb.transaction((tx) =>
        voidInvoice(tx, ngnDraft, "Billed outside GuardOps", new Date()),
      );
      expect(v.invoice).toMatchObject({ status: "void", voidReason: "Billed outside GuardOps" });
    });
  });

  describe("trial", () => {
    it("reminds 7 days and 1 day before the end, once each", async () => {
      const at = (iso: string) => runDunningTick(platformDb, new Date(iso));
      const mine = (r: Awaited<ReturnType<typeof at>>) =>
        r.mails.filter((m) => m.tenantId === trial.tenantId).map((m) => m.subject);
      expect(mine(await at("2026-12-20T12:00:00Z"))).toEqual([]); // 10 days left
      expect(mine(await at("2026-12-24T12:00:00Z"))).toEqual([
        "Company bill-trial: your free trial ends in a week",
      ]);
      expect(mine(await at("2026-12-25T12:00:00Z"))).toEqual([]);
      expect(mine(await at("2026-12-29T13:00:00Z"))).toEqual([
        "Company bill-trial: your free trial ends tomorrow",
      ]);
    });

    it("trial ended on the trial plan → past due; moving to a paid plan → active", async () => {
      const r = await runDunningTick(platformDb, new Date("2026-12-30T13:00:00Z"));
      expect(r.changes.find((c) => c.tenantId === trial.tenantId)).toMatchObject({
        to: "past_due",
        reason: "trial_ended",
      });
      await q(`update tenants set plan_code = 'standard' where id = $1`, [trial.tenantId]);
      const r2 = await runDunningTick(platformDb, new Date("2026-12-30T14:00:00Z"));
      expect(r2.changes.find((c) => c.tenantId === trial.tenantId)).toMatchObject({
        to: "active",
        reason: "paid",
      });
    });
  });

  describe("worker drafts and plan switches", () => {
    it("drafts last month once the meter has its last day", async () => {
      const c = await company("bill-worker");
      await shift(c, c.guards[0]!, nov(30));
      const now = new Date("2026-12-01T05:00:00Z");
      // No usage yet for 30 Nov → waits (it is only the 1st).
      expect((await runDraftInvoices(platformDb, now)).drafts).toBeGreaterThanOrEqual(0);
      expect((await q(`select 1 from invoices where tenant_id = $1`, [c.tenantId])).rowCount).toBe(
        0,
      );
      await withTenant(appDb, c.tenantId, (tx) => meterCompany(tx, c.tenantId, now));
      await runDraftInvoices(platformDb, now);
      const inv = await q(
        `select status, total_minor::text as total from invoices where tenant_id = $1`,
        [c.tenantId],
      );
      expect(inv.rows).toEqual([{ status: "draft", total: "167" }]); // 5000 × 1 ÷ 30
    });

    it("WhatsApp and SMS only when the plan includes them", async () => {
      const all = { push: true, webpush: true, whatsapp: true, sms: true, email: true };
      expect(
        await withTenant(appDb, a.tenantId, (tx) => withPlanChannels(tx, a.tenantId, all)),
      ).toEqual(all);
      await q(
        `update tenants set plan_overrides = '{"features": {"sms": false}, "limits": {}}' where id = $1`,
        [a.tenantId],
      );
      expect(
        await withTenant(appDb, a.tenantId, (tx) => withPlanChannels(tx, a.tenantId, all)),
      ).toEqual({ ...all, sms: false });
    });
  });

  it("the meter reads only the company's own rows (RLS) and leaves days apart", async () => {
    const u = await withTenant(appDb, a.tenantId, (tx) => monthUsage(tx, a.tenantId, 2026, 11));
    expect(u.days).toHaveLength(30);
    expect(u.billableGuardDays).toBe(46);
    expect(u.averageHundredths).toBe(153);
    const other = await withTenant(appDb, ngn.tenantId, (tx) =>
      monthUsage(tx, a.tenantId, 2026, 11),
    );
    expect(other.days).toEqual([]);
  });
});
