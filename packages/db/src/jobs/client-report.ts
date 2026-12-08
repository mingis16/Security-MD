/**
 * The daily client report (spec §12.3; Phase 8, D-095): yesterday at the client's sites — who was
 * booked, clock-in / out, lateness, patrols, and issues — as a PDF, emailed to each client contact in
 * the morning (company time, default 07:00). The portal offers the same PDF for any day.
 *
 * Guard names follow the company's portal setting; photos are never in the PDF.
 */
import { TenantSettings } from "@guardops/shared";
import { sql } from "drizzle-orm";
import { type Db, newId, type Tx, withTenant } from "../client";
import { dailyReportPdf, type DailyReportPdfInput } from "../pdf";
import { platformAuditLogs } from "../schema";

const STATUS_WORDS: Record<string, string> = {
  completed: "Completed",
  on_duty: "On duty",
  late: "Completed (late)",
  no_show: "Absent",
  on_leave: "On leave",
};

const ISSUE_WORDS: Record<string, string> = {
  late: "Guard late",
  absent: "Guard absent",
  sos: "Emergency (SOS) raised",
  wellness_missed: "Wellness check not answered",
  left_site: "Guard left the site",
  tracking_lost: "Tracking lost",
  presence_missed: "Presence check not answered",
  patrol_missed: "Patrol missed",
  patrol_issue: "Issue reported on patrol",
  fake_gps: "Location problem on the phone",
};

export function hhmm(d: Date, timezone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(d);
}

/** YYYY-MM-DD minus one day. */
export function dayBefore(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export async function buildDailyReport(
  tx: Tx,
  clientId: string,
  date: string,
  now: Date = new Date(),
): Promise<DailyReportPdfInput | null> {
  const meta = await tx.execute<{
    company: string;
    client: string;
    timezone: string;
    settings: unknown;
  }>(sql`
    SELECT t.name AS company, c.name AS client, t.timezone, t.settings
      FROM clients c JOIN tenants t ON t.id = c.tenant_id
     WHERE c.id = ${clientId}::uuid AND c.deleted_at IS NULL`);
  const m = meta.rows[0];
  if (!m) return null;
  const tz = m.timezone;
  const showNames = TenantSettings.parse(m.settings ?? {}).portal.showGuardNames;
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const nextDate = next.toISOString().slice(0, 10);
  const from = sql`(${date}::date)::timestamp AT TIME ZONE ${tz}::text`;
  const to = sql`(${nextDate}::date)::timestamp AT TIME ZONE ${tz}::text`;

  const sites = await tx.execute<{ id: string; name: string }>(sql`
    SELECT id, name FROM sites WHERE client_id = ${clientId}::uuid AND deleted_at IS NULL ORDER BY name`);
  if (!sites.rows.length)
    return { company: { name: m.company }, client: { name: m.client }, date, sites: [] };
  const ids = sql.join(
    sites.rows.map((s) => sql`${s.id}::uuid`),
    sql`, `,
  );
  const shifts = await tx.execute<{
    site_id: string;
    full_name: string;
    start_at: Date;
    end_at: Date;
    status: string;
    late_minutes: number | null;
    clocked_in_at: Date | null;
    clocked_out_at: Date | null;
    done: number | null;
    expected: number | null;
  }>(sql`
    SELECT sh.site_id, u.full_name, a.start_at, a.end_at, a.status, a.late_minutes,
           pr.clocked_in_at, pr.clocked_out_at, ps.completed_count AS done,
           ps.expected_count AS expected
      FROM shift_assignments a
      JOIN shifts sh ON sh.id = a.shift_id
      JOIN users u ON u.id = a.guard_id
      LEFT JOIN shift_presence pr ON pr.assignment_id = a.id
      LEFT JOIN patrol_status ps ON ps.assignment_id = a.id
     WHERE sh.site_id IN (${ids}) AND a.start_at >= ${from} AND a.start_at < ${to}
       AND a.status NOT IN ('replaced', 'cancelled')
     ORDER BY a.start_at, u.full_name`);
  const issues = await tx.execute<{
    site_id: string;
    kind: string;
    created_at: Date;
    status: string;
    data: Record<string, unknown>;
  }>(sql`
    SELECT site_id, kind, created_at, status, data FROM alerts
     WHERE site_id IN (${ids}) AND created_at >= ${from} AND created_at < ${to}
     ORDER BY created_at`);

  let n = 0;
  const alias = new Map<string, string>();
  const nameOf = (full: string) => {
    if (showNames) return full;
    if (!alias.has(full)) alias.set(full, `Guard ${++n}`);
    return alias.get(full)!;
  };
  return {
    company: { name: m.company },
    client: { name: m.client },
    date,
    sites: sites.rows.map((s) => ({
      name: s.name,
      shifts: shifts.rows
        .filter((x) => x.site_id === s.id)
        .map((x) => {
          const ended = new Date(x.end_at).getTime() <= now.getTime();
          const status =
            STATUS_WORDS[x.status] ??
            (ended ? (x.clocked_in_at ? "Completed" : "Not clocked in") : "Booked");
          return {
            guard: nameOf(x.full_name),
            planned: `${hhmm(new Date(x.start_at), tz)}–${hhmm(new Date(x.end_at), tz)}`,
            status,
            clockIn: x.clocked_in_at ? hhmm(new Date(x.clocked_in_at), tz) : null,
            clockOut: x.clocked_out_at ? hhmm(new Date(x.clocked_out_at), tz) : null,
            lateMinutes: x.late_minutes ?? 0,
            patrols: x.expected ? `${x.done ?? 0}/${x.expected}` : null,
          };
        }),
      issues: issues.rows
        .filter((i) => i.site_id === s.id)
        .map((i) => {
          const note = typeof i.data?.note === "string" ? `: ${i.data.note.slice(0, 200)}` : "";
          const done = i.status === "resolved" ? " (resolved)" : "";
          return {
            time: hhmm(new Date(i.created_at), tz),
            text: `${ISSUE_WORDS[i.kind] ?? i.kind}${note}${done}`,
          };
        }),
    })),
  };
}

export interface DailyReportMail {
  logId: string;
  tenantId: string;
  to: string;
  subject: string;
  text: string;
  filename: string;
  pdf: Buffer;
}

/** Companies with client contacts who have an email (a cross-company read; audited once a day). */
export async function tenantsWithClientContacts(platformDb: Db): Promise<string[]> {
  const r = await platformDb.execute<{ tenant_id: string }>(sql`
    SELECT DISTINCT u.tenant_id FROM users u JOIN tenants t ON t.id = u.tenant_id
     WHERE u.role = 'CLIENT_VIEWER' AND u.client_id IS NOT NULL AND u.email IS NOT NULL
       AND u.status = 'active' AND u.deleted_at IS NULL
       AND (t.status IN ('trial', 'active', 'past_due')
            OR (t.status = 'suspended' AND t.suspended_for = 'nonpayment'))
       -- Plan switch (D-105): no client portal in the plan, no daily report.
       AND coalesce((t.plan_overrides -> 'features' ->> 'clientPortal')::boolean,
                    (SELECT (p.features ->> 'clientPortal')::boolean FROM plans p WHERE p.code = t.plan_code),
                    false)`);
  return r.rows.map((x) => x.tenant_id);
}

/**
 * One company: if it is past the report hour (company time), queue yesterday's report for each
 * client contact once (`notifications_log`, template daily_report) and return the emails to send.
 */
export async function queueDailyReports(
  tx: Tx,
  tenantId: string,
  now: Date,
): Promise<DailyReportMail[]> {
  const t = await tx.execute<{ timezone: string; settings: unknown }>(
    sql`SELECT timezone, settings FROM tenants WHERE id = ${tenantId}::uuid`,
  );
  const row = t.rows[0];
  if (!row) return [];
  const cfg = TenantSettings.parse(row.settings ?? {}).portal.dailyReport;
  if (!cfg.enabled) return [];
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: row.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (k: string) => parts.find((p) => p.type === k)?.value ?? "";
  if (Number(get("hour")) < cfg.hour) return [];
  const date = dayBefore(`${get("year")}-${get("month")}-${get("day")}`);

  const contacts = await tx.execute<{ id: string; email: string; client_id: string }>(sql`
    SELECT id, email, client_id FROM users
     WHERE role = 'CLIENT_VIEWER' AND client_id IS NOT NULL AND email IS NOT NULL
       AND status = 'active' AND deleted_at IS NULL AND daily_report_off_at IS NULL
     ORDER BY client_id, id`);
  const out: DailyReportMail[] = [];
  const pdfs = new Map<string, { pdf: Buffer; client: string; company: string } | null>();
  for (const c of contacts.rows) {
    const logId = newId();
    const ins = await tx.execute<{ id: string }>(sql`
      INSERT INTO notifications_log (id, tenant_id, user_id, channel, template, dedup_key, status, to_masked)
      VALUES (${logId}::uuid, ${tenantId}::uuid, ${c.id}::uuid, 'email', 'daily_report',
              ${`daily_report:${c.id}:${date}`}, 'queued', ${maskEmail(c.email)})
      ON CONFLICT (tenant_id, dedup_key) DO NOTHING RETURNING id`);
    if (!ins.rows.length) continue;
    if (!pdfs.has(c.client_id)) {
      const input = await buildDailyReport(tx, c.client_id, date, now);
      pdfs.set(
        c.client_id,
        input
          ? {
              pdf: await dailyReportPdf(input),
              client: input.client.name,
              company: input.company.name,
            }
          : null,
      );
    }
    const p = pdfs.get(c.client_id);
    if (!p) {
      await tx.execute(sql`
        UPDATE notifications_log SET status = 'skipped', skip_reason = 'client_gone' WHERE id = ${logId}::uuid`);
      continue;
    }
    out.push({
      logId,
      tenantId,
      to: c.email,
      subject: `${p.client}: security report for ${date}`,
      text: `Hello,\n\nAttached is yesterday's security report for ${p.client} (${date}) from ${p.company}.\n\nTo stop these emails, sign in to the client portal and switch off "Morning report by email", or ask ${p.company}.`,
      filename: `report-${date}.pdf`,
      pdf: p.pdf,
    });
  }
  return out;
}

export function maskEmail(email: string): string {
  const [user = "", domain = ""] = email.split("@");
  return `${user.slice(0, 1)}…@${domain}`.slice(0, 80);
}

export async function markReportSent(
  appDb: Db,
  m: DailyReportMail,
  r: { ok: boolean; providerId?: string | null; error?: string },
): Promise<void> {
  await withTenant(appDb, m.tenantId, (tx) =>
    tx.execute(sql`
      UPDATE notifications_log
         SET status = ${r.ok ? "sent" : "failed"}, sent_at = ${r.ok ? new Date() : null},
             provider_id = ${r.providerId ?? null}, error = ${r.error?.slice(0, 500) ?? null}
       WHERE id = ${m.logId}::uuid`),
  );
}

/** The worker's report tick (every 15 minutes): queue, then send outside the transaction. */
export async function runDailyReports(
  appDb: Db,
  platformDb: Db,
  now: Date,
  send: (
    m: DailyReportMail,
  ) => Promise<{ ok: boolean; providerId?: string | null; error?: string }>,
  opts: {
    audit?: (day: string) => Promise<boolean>;
    onError?: (tenantId: string, err: Error) => void;
  } = {},
): Promise<{ tenants: number; sent: number; failed: number }> {
  const ids = await tenantsWithClientContacts(platformDb);
  const day = now.toISOString().slice(0, 10);
  if (opts.audit && (await opts.audit(day))) {
    await platformDb.insert(platformAuditLogs).values({
      id: newId(),
      actorType: "system",
      actorId: null,
      actorName: "worker",
      action: "portal.daily_reports_day",
      data: { day, tenants: ids.length, note: "reads company ids with client contacts" },
    });
  }
  const totals = { tenants: ids.length, sent: 0, failed: 0 };
  for (const tenantId of ids) {
    try {
      const mails = await withTenant(appDb, tenantId, (tx) => queueDailyReports(tx, tenantId, now));
      for (const m of mails) {
        let r: { ok: boolean; providerId?: string | null; error?: string };
        try {
          r = await send(m);
        } catch (err) {
          r = { ok: false, error: (err as Error).message };
        }
        await markReportSent(appDb, m, r);
        if (r.ok) totals.sent++;
        else totals.failed++;
      }
    } catch (err) {
      opts.onError?.(tenantId, err as Error);
    }
  }
  return totals;
}
