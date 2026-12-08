import { Injectable, Logger } from "@nestjs/common";
import { rawSelfieKey, schema, type Tx } from "@guardops/db";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { AuditService } from "../audit/audit.service.js";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { SessionsService } from "../auth/sessions.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { Storage } from "../storage/storage.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";

const u = schema.users;

/** Links to photos and voice notes in the download work this long (a day to save them). */
const FILE_LINK_SECONDS = 24 * 3600;

/** What an erased guard is called from then on (`users.full_name` must be 2–120 letters). */
export const ERASED_NAME = "Erased person";

export const EraseInput = z.object({
  reason: z.string().trim().min(10, "Write at least 10 letters").max(300),
  /** The guard's badge number, typed again so nobody erases the wrong person by mistake. */
  confirm: z.string().trim().min(1).max(40),
});
export type EraseInput = z.infer<typeof EraseInput>;

const refuse = (message: string) =>
  new AppProblem("CONFLICT", message, [{ path: "", messageKey: "errors.field.custom", message }]);

type Row = Record<string, unknown>;

/**
 * A guard's personal data on request (SPEC §16 "export or delete a guard's personal data", DECISIONS
 * D-119). Owners and admins only (`privacy.manage`), every use in the activity log.
 *
 * - **Download**: one JSON file with everything stored about the guard, and 24-hour links to their
 *   photos and voice notes.
 * - **Erase** (switched-off guard, all their pay months closed): name, phone, badge, sign-in, payout
 *   account and every photo / voice note are removed; phones and sessions stop. Pay records, payslips,
 *   attendance records and the activity log stay as written (legal and pay-dispute records) under the
 *   person's id; location points delete themselves at 90 days like everyone's.
 */
@Injectable()
export class PrivacyService {
  private readonly logger = new Logger(PrivacyService.name);

  constructor(
    private readonly tenantDb: TenantDb,
    private readonly audit: AuditService,
    private readonly sessions: SessionsService,
    private readonly storage: Storage,
  ) {}

  private async guard(tx: Tx, id: string) {
    const [g] = await tx
      .select()
      .from(u)
      .where(and(eq(u.id, id), eq(u.role, "GUARD")));
    if (!g) throw new AppProblem("NOT_FOUND");
    return g;
  }

  private async rows(tx: Tx, query: ReturnType<typeof sql>): Promise<Row[]> {
    return (await tx.execute<Row>(query)).rows;
  }

  // ── Download ────────────────────────────────────────────────────────────────────────────────

  async exportData(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    const data = await this.tenantDb.run(p.tenantId, async (tx) => {
      const g = await this.guard(tx, id);
      const [company] = await this.rows(
        tx,
        sql`SELECT name, timezone, currency FROM tenants WHERE id = ${p.tenantId}::uuid`,
      );
      const q = (query: ReturnType<typeof sql>) => this.rows(tx, query);
      const [
        devices,
        salary,
        shifts,
        clock,
        corrections,
        patrols,
        presence,
        points,
        leave,
        adjustments,
        payslips,
        questions,
      ] = await Promise.all([
        q(sql`SELECT platform, model, os_version, app_version, bound_at, revoked_at, last_seen_at
                FROM devices WHERE user_id = ${id}::uuid ORDER BY bound_at`),
        q(sql`SELECT effective_from::text, amount_minor::text, currency, allowances, reason, created_at
                FROM staff_compensation WHERE user_id = ${id}::uuid ORDER BY effective_from, created_at`),
        q(sql`SELECT a.start_at, a.end_at, s.name AS site, a.status, a.late_minutes,
                     a.early_leave_minutes, a.final_outcome, a.is_overtime
                FROM shift_assignments a
                JOIN shifts sh ON sh.id = a.shift_id
                JOIN sites s ON s.id = sh.site_id
               WHERE a.guard_id = ${id}::uuid ORDER BY a.start_at`),
        q(sql`SELECT e.type, e.trusted_time, e.server_received_at, s.name AS site,
                     ST_Y(e.location::geometry) AS lat, ST_X(e.location::geometry) AS lon,
                     e.accuracy_m, e.distance_m, e.was_offline, e.decision, e.verification_reasons,
                     e.selfie_key
                FROM attendance_events e LEFT JOIN sites s ON s.id = e.site_id
               WHERE e.guard_id = ${id}::uuid ORDER BY e.server_received_at`),
        q(sql`SELECT kind, corrected_time, reason, created_at FROM attendance_overrides
               WHERE guard_id = ${id}::uuid ORDER BY created_at`),
        q(sql`SELECT l.time, s.name AS site, l.status, l.decision, l.issue_codes, l.comment,
                     ST_Y(l.point::geometry) AS lat, ST_X(l.point::geometry) AS lon,
                     l.photo_key, l.voice_key, l.voice_seconds
                FROM patrol_logs l LEFT JOIN sites s ON s.id = l.site_id
               WHERE l.guard_id = ${id}::uuid ORDER BY l.time`),
        q(sql`SELECT e.type, e.at, s.name AS site FROM presence_events e
                LEFT JOIN sites s ON s.id = e.site_id
               WHERE e.guard_id = ${id}::uuid ORDER BY e.at`),
        q(sql`SELECT time, ST_Y(point) AS lat, ST_X(point) AS lon, accuracy_m, speed, battery_pct,
                     is_mock
                FROM location_pings WHERE guard_id = ${id}::uuid ORDER BY time`),
        q(sql`SELECT start_date::text, end_date::text, kind, paid, reason, cancelled_at
                FROM leave_entries WHERE user_id = ${id}::uuid ORDER BY start_date`),
        q(sql`SELECT kind, direction, total_minor::text, currency, instalments, start_period,
                     description, created_at, cancelled_at, cancel_reason
                FROM pay_adjustments WHERE user_id = ${id}::uuid ORDER BY created_at`),
        q(sql`SELECT pp.year, pp.month, ps.currency, ps.base_minor::text, ps.added_minor::text,
                     ps.taken_off_minor::text, ps.gross_minor::text, ps.net_minor::text, ps.summary,
                     ps.created_at
                FROM payslips ps JOIN pay_periods pp ON pp.id = ps.period_id
               WHERE ps.user_id = ${id}::uuid ORDER BY pp.year, pp.month`),
        q(sql`SELECT period, message, created_at, answer, answered_at FROM pay_questions
               WHERE user_id = ${id}::uuid ORDER BY created_at`),
      ]);

      const link = async (key: unknown) =>
        typeof key === "string" && key ? this.storage.signedUrl(key, FILE_LINK_SECONDS) : null;
      const files: { what: string; at: unknown; link: string }[] = [];
      for (const [what, key] of [
        ["face photo", g.referencePhotoKey],
        ["new face photo waiting for a manager", g.pendingReferencePhotoKey],
      ] as const) {
        const l = await link(key);
        if (l) files.push({ what, at: g.referencePhotoUpdatedAt, link: l });
      }
      for (const e of clock) {
        const l = await link(e.selfie_key);
        if (l)
          files.push({ what: `clock-in photo (${String(e.type)})`, at: e.trusted_time, link: l });
        delete e.selfie_key;
      }
      for (const l of patrols) {
        const photo = await link(l.photo_key);
        const voice = await link(l.voice_key);
        if (photo) files.push({ what: "patrol photo", at: l.time, link: photo });
        if (voice) files.push({ what: "patrol voice note", at: l.time, link: voice });
        l.has_photo = Boolean(photo);
        l.has_voice_note = Boolean(voice);
        delete l.photo_key;
        delete l.voice_key;
      }

      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "privacy.exported",
        targetType: "user",
        targetId: id,
        data: { files: files.length, locationPoints: points.length },
        ctx,
      });

      return {
        about:
          "Everything this company keeps about this guard in GuardOps, made on request. Times are UTC. " +
          "Money is in minor units (cents) of the currency shown. File links work for 24 hours.",
        exportedAt: new Date().toISOString(),
        company: company ?? null,
        person: {
          id: g.id,
          fullName: g.fullName,
          badgeNumber: g.badgeNumber,
          phone: g.phone,
          email: g.email,
          status: g.status,
          preferredLanguage: g.preferredLanguage,
          employmentStart: g.employmentStart,
          employmentEnd: g.employmentEnd,
          createdAt: g.createdAt,
          lastLoginAt: g.lastLoginAt,
          removedAt: g.deletedAt,
          consent: {
            photos: { version: g.photoConsentVersion, at: g.photoConsentAt },
            locationTracking: { version: g.trackingConsentVersion, at: g.trackingConsentAt },
            whatsappAt: g.whatsappOptInAt,
          },
          messagesBy: g.notifyChannels,
          payout: { method: g.payoutMethod, provider: g.payoutProvider, account: g.payoutAccount },
        },
        phones: devices,
        salaryHistory: salary,
        shifts,
        clockInsAndOuts: clock,
        clockCorrections: corrections,
        patrols,
        siteBoundaryEvents: presence,
        locationPoints: points,
        leave,
        payAdjustments: adjustments,
        payslips,
        payQuestions: questions,
        files,
      };
    });
    return data;
  }

  // ── Erase ───────────────────────────────────────────────────────────────────────────────────

  async erase(p: TenantPrincipal, id: string, input: EraseInput, ctx: RequestCtx) {
    const { keys, cancelledShifts } = await this.tenantDb.run(p.tenantId, async (tx) => {
      // Lock the row: two clicks can't erase twice, and nobody edits the guard meanwhile.
      await tx.execute(sql`SELECT 1 FROM users WHERE id = ${id}::uuid FOR UPDATE`);
      const g = await this.guard(tx, id);
      if (g.erasedAt) throw refuse("This person's data was already erased.");
      if (g.status !== "disabled")
        throw refuse("Switch this guard off first. Then you can erase their data.");
      if (input.confirm !== (g.badgeNumber ?? ""))
        throw refuse("The badge number you typed does not match.");

      const open = await this.rows(
        tx,
        sql`SELECT DISTINCT to_char(a.start_at AT TIME ZONE t.timezone, 'YYYY-MM') AS month
              FROM shift_assignments a
              JOIN tenants t ON t.id = a.tenant_id
             WHERE a.guard_id = ${id}::uuid
               AND a.start_at <= now()
               AND a.status NOT IN ('cancelled', 'replaced')
               AND NOT EXISTS (
                 SELECT 1 FROM pay_periods pp
                  WHERE pp.year = extract(year FROM a.start_at AT TIME ZONE t.timezone)
                    AND pp.month = extract(month FROM a.start_at AT TIME ZONE t.timezone)
                    AND pp.status = 'locked')
             ORDER BY 1`,
      );
      if (open.length) {
        const months = open.map((r) => String(r.month)).join(", ");
        throw refuse(
          `Close the pay for ${months} first (Money → Pay). A guard's data can be erased once all their pay is final.`,
        );
      }

      // Files to delete after the database change commits.
      const keys = new Set<string>();
      const add = (k: unknown) => {
        if (typeof k !== "string" || !k) return;
        keys.add(k);
        const raw = rawSelfieKey(k);
        if (raw) keys.add(raw);
      };
      add(g.referencePhotoKey);
      add(g.pendingReferencePhotoKey);
      for (const r of await this.rows(
        tx,
        sql`SELECT selfie_key FROM attendance_events WHERE guard_id = ${id}::uuid AND selfie_key IS NOT NULL`,
      ))
        add(r.selfie_key);
      for (const r of await this.rows(
        tx,
        sql`SELECT photo_key, voice_key FROM patrol_logs
             WHERE guard_id = ${id}::uuid AND (photo_key IS NOT NULL OR voice_key IS NOT NULL)`,
      )) {
        add(r.photo_key);
        add(r.voice_key);
      }

      const cancelled = await tx
        .update(schema.shiftAssignments)
        .set({ status: "cancelled" })
        .where(
          and(
            eq(schema.shiftAssignments.guardId, id),
            sql`${schema.shiftAssignments.startAt} > now()`,
            sql`${schema.shiftAssignments.status} NOT IN ('cancelled', 'replaced')`,
          ),
        )
        .returning({ id: schema.shiftAssignments.id });
      await tx
        .update(schema.rosterTemplates)
        .set({ guardIds: sql`array_remove(${schema.rosterTemplates.guardIds}, ${id}::uuid)` })
        .where(sql`${id}::uuid = ANY(${schema.rosterTemplates.guardIds})`);

      const now = new Date();
      await tx
        .update(u)
        .set({
          fullName: ERASED_NAME,
          email: null,
          phone: null,
          badgeNumber: null,
          passwordHash: null,
          pinHash: null,
          mfaSecretEnc: null,
          mfaEnabledAt: null,
          mfaLastStep: null,
          referencePhotoKey: null,
          pendingReferencePhotoKey: null,
          referencePhotoStatus: "none",
          payoutMethod: null,
          payoutProvider: null,
          payoutAccount: null,
          whatsappOptInAt: null,
          homeSiteId: null,
          status: "disabled",
          deletedAt: g.deletedAt ?? now,
          erasedAt: now,
        })
        .where(eq(u.id, id));
      await tx
        .update(schema.devices)
        .set({ revokedAt: now, publicKey: null, model: null, osVersion: null })
        .where(eq(schema.devices.userId, id));
      await this.sessions.revokeAllForUser(tx, p.tenantId, id, "disabled");
      await tx.execute(sql`DELETE FROM auth_lookups WHERE user_id = ${id}::uuid`);
      await tx.execute(sql`DELETE FROM web_push_subscriptions WHERE user_id = ${id}::uuid`);
      await tx.execute(sql`DELETE FROM user_site_scopes WHERE user_id = ${id}::uuid`);

      // No name in the log entry: the log is permanent.
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "privacy.erased",
        targetType: "user",
        targetId: id,
        data: { reason: input.reason, files: keys.size, cancelledShifts: cancelled.length },
        ctx,
      });
      return { keys: [...keys], cancelledShifts: cancelled.length };
    });

    // Files go after the commit; one that fails is logged (and stays private, unreachable from the
    // app). Rare; run again from the RUNBOOK if the log shows any.
    let deleted = 0;
    for (const k of keys) {
      try {
        await this.storage.delete(k);
        deleted++;
      } catch (err) {
        this.logger.error({ err, tenantId: p.tenantId, key: k }, "privacy erase: file not deleted");
      }
    }
    return {
      erased: true,
      filesDeleted: deleted,
      filesFailed: keys.length - deleted,
      cancelledShifts,
    };
  }
}
