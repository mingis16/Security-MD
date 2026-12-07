/**
 * Alerts and escalation ladders (spec §14; Phase 7). Run by the worker's minute scheduler, per
 * company, inside `withTenant`:
 *
 * 1. `detectAttendanceAlerts` — shifts past `lateAfterMinutes` with no clock-in get a "late" alert;
 *    past `absentAfterMinutes` (or the shift end) the booking becomes no-show with an "absent" alert.
 *    A unique index makes each happen at most once per shift.
 * 2. `detectWellness` — "Are you safe?" not answered in time → "wellness_missed" (emergency).
 * 3. `advanceDueAlerts` — every alert whose next step is due: work out who to tell, move the alert to
 *    the next step (or the next repeat), write the timeline.
 * 4. `queueNotifications` — for those people, choose channels and write `notifications_log` rows
 *    (one per person, channel and step: `dedupKey` is unique, so a retry or a second worker can never
 *    tell anyone twice), grouping several alerts for one person into one message.
 *
 * Steps 3 and 4 run in ONE transaction: a step is either fully queued or not at all. Sending happens
 * after commit (the worker); a crash between commit and send leaves `queued` rows that the next run
 * sends (`pendingOutgoing`).
 */
import {
  type AlertKind,
  type ChannelAvailability,
  dedupKey,
  EMERGENCY_KINDS,
  EscalationLadder,
  GROUP_ROLES,
  type NoticeFacts,
  type NotifyChannel,
  PAID_CHANNELS,
  planChannels,
  quotaState,
  type Recipient,
  type RecipientGroup,
  renderDigest,
  renderGuardPush,
  renderNotice,
  renderSystem,
  type RenderedNotice,
  type ShiftRules,
  type StaffChannel,
  TenantSettings,
  type WellnessSettings,
} from "@guardops/shared";
import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import type { z } from "zod";
import { type Db, newId, type Tx, withTenant } from "../client";
import { loadEffectivePlan } from "./billing";
import {
  alerts,
  devices,
  notificationsLog,
  platformAuditLogs,
  shiftAssignments,
  shiftPresence,
  shifts,
  sites,
  tenants,
  users,
  userSiteScopes,
  webPushSubscriptions,
} from "../schema";

type Rules = z.infer<typeof ShiftRules>;
const MIN = 60_000;
/** Shifts that started longer ago than this are never looked at (old data, imports). */
const LOOKBACK_MS = 26 * 3600_000;
/** Queued messages older than this were left behind by a crash: send them again. */
export const STALE_QUEUED_MS = 2 * MIN;

const entry = (type: string, at: Date, extra: Record<string, unknown> = {}) => ({
  at: at.toISOString(),
  type,
  ...extra,
});
const appendTimeline = (e: Record<string, unknown>) =>
  sql`${alerts.timeline} || ${JSON.stringify([e])}::jsonb`;

// ── 0. which companies have work (platform role) ───────────────────────────────────────────────

/**
 * Companies with something due: an alert step, a shift not clocked in yet, an open shift (wellness), or
 * messages left queued. Reads only company ids (cross-tenant role; the caller audits once a day).
 */
export async function tenantsWithAlertWork(platformDb: Db, now: Date): Promise<string[]> {
  const since = new Date(now.getTime() - LOOKBACK_MS);
  const stale = new Date(now.getTime() - STALE_QUEUED_MS);
  const rows = await platformDb.execute<{ tenant_id: string }>(sql`
    SELECT tenant_id FROM alerts WHERE next_step_at <= ${now}
    UNION SELECT tenant_id FROM shift_assignments
      WHERE status IN ('scheduled', 'confirmed') AND start_at <= ${now} AND start_at > ${since}
    UNION SELECT tenant_id FROM shift_presence WHERE clocked_out_at IS NULL
    UNION SELECT tenant_id FROM notifications_log WHERE status = 'queued' AND created_at <= ${stale}
  `);
  return rows.rows.map((r) => r.tenant_id);
}

export async function auditSchedulerDay(platformDb: Db, day: string, tenants: number) {
  await platformDb.insert(platformAuditLogs).values({
    id: newId(),
    actorType: "system",
    actorId: null,
    actorName: "worker",
    action: "alerts.scheduler_day",
    data: {
      day,
      tenantsWithWork: tenants,
      note: "reads company ids with due alert work, every minute",
    },
  });
}

// ── 1. late and absent ───────────────────────────────────────────────────────────────────────────

export interface AttendanceAlertCounts {
  late: number;
  absent: number;
  resolved: number;
}

export async function detectAttendanceAlerts(
  tx: Tx,
  tenantId: string,
  rules: Pick<Rules, "lateAfterMinutes" | "absentAfterMinutes">,
  now: Date,
): Promise<AttendanceAlertCounts> {
  const since = new Date(now.getTime() - LOOKBACK_MS);
  const lateAt = sql`${shiftAssignments.startAt} + make_interval(mins => ${rules.lateAfterMinutes})`;
  const absentAt = sql`least(${shiftAssignments.startAt} + make_interval(mins => ${rules.absentAfterMinutes}), ${shiftAssignments.endAt})`;
  const open = and(
    inArray(shiftAssignments.status, ["scheduled", "confirmed"]),
    gte(shiftAssignments.startAt, since),
  );
  const rows = await tx
    .select({
      id: shiftAssignments.id,
      guardId: shiftAssignments.guardId,
      siteId: shifts.siteId,
      startAt: shiftAssignments.startAt,
      absent: sql<boolean>`${absentAt} <= ${now}`,
    })
    .from(shiftAssignments)
    .innerJoin(shifts, eq(shifts.id, shiftAssignments.shiftId))
    .where(and(open, sql`${lateAt} <= ${now}`));
  const counts: AttendanceAlertCounts = { late: 0, absent: 0, resolved: 0 };
  for (const r of rows) {
    const minutes = Math.floor((now.getTime() - r.startAt.getTime()) / MIN);
    if (r.absent) {
      await tx
        .update(shiftAssignments)
        .set({ status: "no_show" })
        .where(
          and(
            eq(shiftAssignments.id, r.id),
            inArray(shiftAssignments.status, ["scheduled", "confirmed"]),
          ),
        );
      const ins = await tx
        .insert(alerts)
        .values({
          id: newId(),
          tenantId,
          createdAt: now,
          nextStepAt: now,
          kind: "absent",
          priority: "high",
          siteId: r.siteId,
          guardId: r.guardId,
          assignmentId: r.id,
          data: { minutes, startAt: r.startAt.toISOString() },
          timeline: [entry("raised", now)],
        })
        .onConflictDoNothing()
        .returning({ id: alerts.id });
      counts.absent += ins.length;
      counts.resolved += await closeAlerts(
        tx,
        { assignmentId: r.id, kinds: ["late"] },
        now,
        "absent",
      );
    } else {
      const ins = await tx
        .insert(alerts)
        .values({
          id: newId(),
          tenantId,
          createdAt: now,
          nextStepAt: now,
          kind: "late",
          // Amber while only the guard is told; red once the supervisor is (advanceDueAlerts).
          priority: "low",
          siteId: r.siteId,
          guardId: r.guardId,
          assignmentId: r.id,
          data: { minutes, startAt: r.startAt.toISOString() },
          timeline: [entry("raised", now)],
        })
        .onConflictDoNothing()
        .returning({ id: alerts.id });
      counts.late += ins.length;
    }
  }
  // Safety net (the API closes them at clock-in): the guard arrived, or the shift was given away.
  const gone = await tx
    .select({ id: alerts.id, status: shiftAssignments.status })
    .from(alerts)
    .innerJoin(shiftAssignments, eq(shiftAssignments.id, alerts.assignmentId))
    .where(
      and(
        inArray(alerts.kind, ["late", "absent"]),
        sql`${alerts.status} <> 'resolved'`,
        inArray(shiftAssignments.status, [
          "on_duty",
          "completed",
          "cancelled",
          "replaced",
          "on_leave",
        ]),
      ),
    );
  for (const g of gone) {
    counts.resolved += await closeAlerts(
      tx,
      { alertId: g.id },
      now,
      g.status === "on_duty" || g.status === "completed" ? "clocked_in" : g.status,
    );
  }
  return counts;
}

/**
 * Closes open alerts by the system (no person): the guard clocked in, answered, was replaced…
 * Returns how many were closed. Used by the API too (at clock-in, at once).
 */
export async function closeAlerts(
  tx: Tx,
  where: { alertId?: string; assignmentId?: string; kinds?: AlertKind[] },
  now: Date,
  reason: string,
): Promise<number> {
  const conds = [sql`${alerts.status} <> 'resolved'`];
  if (where.alertId) conds.push(eq(alerts.id, where.alertId));
  if (where.assignmentId) conds.push(eq(alerts.assignmentId, where.assignmentId));
  if (where.kinds) conds.push(inArray(alerts.kind, where.kinds));
  if (!where.alertId && !where.assignmentId)
    throw new Error("closeAlerts needs an alert or a shift");
  const r = await tx
    .update(alerts)
    .set({
      status: "resolved",
      resolvedAt: now,
      nextStepAt: null,
      data: sql`${alerts.data} || ${JSON.stringify({ closedBy: reason })}::jsonb`,
      timeline: appendTimeline(entry("auto_resolved", now, { note: reason })),
    })
    .where(and(...conds))
    .returning({ id: alerts.id });
  return r.length;
}

// ── 2. wellness checks ──────────────────────────────────────────────────────────────────────────

export async function detectWellness(
  tx: Tx,
  tenantId: string,
  w: WellnessSettings,
  now: Date,
): Promise<number> {
  if (!w.enabled) return 0;
  const limit = w.everyMinutes + w.answerMinutes;
  const due = await tx
    .select({
      assignmentId: shiftPresence.assignmentId,
      guardId: shiftPresence.guardId,
      siteId: shiftPresence.siteId,
      lastAt: sql<Date>`coalesce(${shiftPresence.wellnessLastAt}, ${shiftPresence.clockedInAt})`,
    })
    .from(shiftPresence)
    .where(
      and(
        isNull(shiftPresence.clockedOutAt),
        sql`${shiftPresence.endAt} > ${now}`,
        sql`coalesce(${shiftPresence.wellnessLastAt}, ${shiftPresence.clockedInAt}) + make_interval(mins => ${limit}) <= ${now}`,
        sql`NOT EXISTS (SELECT 1 FROM alerts a WHERE a.assignment_id = ${shiftPresence.assignmentId}
              AND a.kind = 'wellness_missed' AND a.status <> 'resolved')`,
      ),
    );
  for (const d of due) {
    await tx.insert(alerts).values({
      id: newId(),
      tenantId,
      createdAt: now,
      nextStepAt: now,
      kind: "wellness_missed",
      priority: "high",
      siteId: d.siteId,
      guardId: d.guardId,
      assignmentId: d.assignmentId,
      data: { lastAnsweredAt: new Date(d.lastAt).toISOString() },
      timeline: [entry("raised", now)],
    });
    // The next check counts from now, so one silence raises one alert.
    await tx
      .update(shiftPresence)
      .set({ wellnessLastAt: now })
      .where(eq(shiftPresence.assignmentId, d.assignmentId));
  }
  return due.length;
}

/** The guard said "I'm safe": the next check counts from then; an open wellness alert closes. */
export async function wellnessAnswered(tx: Tx, assignmentId: string, at: Date, now: Date) {
  await tx
    .update(shiftPresence)
    .set({ wellnessLastAt: at })
    .where(eq(shiftPresence.assignmentId, assignmentId));
  return closeAlerts(tx, { assignmentId, kinds: ["wellness_missed"] }, now, "guard_answered");
}

// ── 3. ladder steps ─────────────────────────────────────────────────────────────────────────────

export interface DueNotice {
  alertId: string;
  kind: AlertKind;
  /** Step number for de-duplication (ladder index, then ladder length + repeat number). */
  step: number;
  emergency: boolean;
  /** For the live "alerts changed" event: supervisors only hear about their own sites. */
  siteId: string | null;
  userIds: string[];
  facts: NoticeFacts;
}

interface AlertRow {
  id: string;
  kind: AlertKind;
  priority: "high" | "low";
  siteId: string | null;
  guardId: string | null;
  assignmentId: string | null;
  createdAt: Date;
  step: number;
  repeats: number;
  data: Record<string, unknown>;
  guardName: string | null;
  siteName: string | null;
  homeSiteId: string | null;
}

/** Who is in each group for one alert (supervisors of its site — or the guard's home site). */
async function groupMembers(
  tx: Tx,
  a: AlertRow,
  groups: readonly RecipientGroup[],
): Promise<string[]> {
  const ids = new Set<string>();
  const active = and(eq(users.status, "active"), isNull(users.deletedAt));
  for (const g of groups) {
    if (g === "guard") {
      if (a.guardId) ids.add(a.guardId);
    } else if (g === "site_supervisors") {
      const site = a.siteId ?? a.homeSiteId;
      if (!site) continue;
      const rows = await tx
        .select({ id: users.id })
        .from(userSiteScopes)
        .innerJoin(users, eq(users.id, userSiteScopes.userId))
        .where(and(eq(userSiteScopes.siteId, site), eq(users.role, "SUPERVISOR"), active));
      for (const r of rows) ids.add(r.id);
    } else {
      const rows = await tx
        .select({ id: users.id })
        .from(users)
        .where(
          and(inArray(users.role, GROUP_ROLES[g] as ("OPS_MANAGER" | "OWNER" | "ADMIN")[]), active),
        );
      for (const r of rows) ids.add(r.id);
    }
  }
  return [...ids];
}

/**
 * Runs every due step: who to tell, then moves the alert on. Returns the notices to queue (in the same
 * transaction). Each call runs at most ONE step per alert; an alert that is several steps behind (the
 * worker was down) catches up one step per minute.
 */
export async function advanceDueAlerts(
  tx: Tx,
  settings: TenantSettings,
  now: Date,
  opts: { limit?: number; alertId?: string } = {},
): Promise<DueNotice[]> {
  const due = (await tx
    .select({
      id: alerts.id,
      kind: alerts.kind,
      priority: alerts.priority,
      siteId: alerts.siteId,
      guardId: alerts.guardId,
      assignmentId: alerts.assignmentId,
      createdAt: alerts.createdAt,
      step: alerts.step,
      repeats: alerts.repeats,
      data: alerts.data,
      guardName: users.fullName,
      siteName: sites.name,
      homeSiteId: users.homeSiteId,
    })
    .from(alerts)
    .leftJoin(users, eq(users.id, alerts.guardId))
    .leftJoin(sites, eq(sites.id, alerts.siteId))
    .where(
      and(
        lte(alerts.nextStepAt, now),
        eq(alerts.status, "open"),
        opts.alertId ? eq(alerts.id, opts.alertId) : undefined,
      ),
    )
    .orderBy(alerts.nextStepAt)
    .limit(opts.limit ?? 500)
    .for("update", { of: alerts, skipLocked: true })) as AlertRow[];

  const out: DueNotice[] = [];
  for (const a of due) {
    const ladder = EscalationLadder.parse(settings.alerts.ladders[a.kind]);
    const quiet =
      !ladder.enabled ||
      (a.kind === "patrol_issue" &&
        a.priority === "low" &&
        !settings.alerts.lowPriorityIssuesNotify);
    if (quiet) {
      await tx
        .update(alerts)
        .set({ nextStepAt: null, timeline: appendTimeline(entry("no_messages", now)) })
        .where(eq(alerts.id, a.id));
      continue;
    }
    const n = ladder.steps.length;
    const repeating = a.step >= n;
    const stepDef = ladder.steps[Math.min(a.step, n - 1)]!;
    const stepNo = repeating ? n + a.repeats : a.step;
    const userIds = await groupMembers(tx, a, stepDef.to);

    let nextStep = a.step;
    let repeats = a.repeats;
    let nextAt: Date | null = null;
    if (!repeating) {
      nextStep = a.step + 1;
      if (nextStep < n) {
        nextAt = new Date(a.createdAt.getTime() + ladder.steps[nextStep]!.afterMinutes * MIN);
      }
    } else {
      repeats = a.repeats + 1;
    }
    if (nextAt === null && ladder.repeatEveryMinutes && repeats < ladder.maxRepeats) {
      nextAt = new Date(now.getTime() + ladder.repeatEveryMinutes * MIN);
    }
    // "Late" turns red once someone other than the guard is told (spec §14 step 2).
    const priority =
      a.kind === "late" && stepDef.to.some((g) => g !== "guard") ? "high" : a.priority;
    await tx
      .update(alerts)
      .set({
        step: nextStep,
        repeats,
        nextStepAt: nextAt,
        priority,
        timeline: appendTimeline(
          entry(repeating ? "repeat" : "step", now, { step: stepNo, told: userIds.length }),
        ),
      })
      .where(eq(alerts.id, a.id));
    const minutes =
      typeof a.data.startAt === "string"
        ? Math.max(0, Math.floor((now.getTime() - Date.parse(a.data.startAt)) / MIN))
        : null;
    out.push({
      alertId: a.id,
      kind: a.kind,
      step: stepNo,
      emergency: EMERGENCY_KINDS.has(a.kind),
      siteId: a.siteId,
      userIds,
      facts: {
        alertId: a.id,
        kind: a.kind,
        guardName: a.guardName,
        siteName: a.siteName,
        minutes:
          a.kind === "absent" ? ((a.data.minutes as number | undefined) ?? minutes) : minutes,
        at: now.toISOString(),
      },
    });
  }
  return out;
}

// ── 4. channels, de-duplication, digests, allowance ─────────────────────────────────────────────

export interface RecipientWithAddress extends Recipient {
  name: string;
  webPush: { id: string; endpoint: string; p256dh: string; auth: string }[];
}

export async function loadRecipients(
  tx: Tx,
  userIds: string[],
): Promise<Map<string, RecipientWithAddress>> {
  const out = new Map<string, RecipientWithAddress>();
  if (!userIds.length) return out;
  const rows = await tx
    .select({
      id: users.id,
      role: users.role,
      name: users.fullName,
      locale: users.preferredLanguage,
      phone: users.phone,
      email: users.email,
      order: users.notifyChannels,
      optIn: users.whatsappOptInAt,
    })
    .from(users)
    .where(inArray(users.id, userIds));
  const tokens = await tx
    .select({ userId: devices.userId, token: devices.pushToken, at: devices.pushTokenAt })
    .from(devices)
    .where(
      and(
        inArray(devices.userId, userIds),
        isNull(devices.revokedAt),
        sql`${devices.pushToken} IS NOT NULL`,
      ),
    );
  const subs = await tx
    .select()
    .from(webPushSubscriptions)
    .where(inArray(webPushSubscriptions.userId, userIds));
  for (const r of rows) {
    const t = tokens
      .filter((x) => x.userId === r.id)
      .sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))[0];
    const wp = subs.filter((s) => s.userId === r.id);
    out.set(r.id, {
      userId: r.id,
      role: r.role,
      name: r.name,
      locale: r.locale,
      phone: r.phone,
      email: r.email,
      order: r.order as StaffChannel[],
      whatsappOptIn: !!r.optIn,
      pushToken: t?.token ?? null,
      webPushCount: wp.length,
      webPush: wp.map((s) => ({ id: s.id, endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth })),
    });
  }
  return out;
}

/** One message to send after commit (several log rows when it is a digest). */
export interface Outgoing {
  digestId: string;
  logIds: string[];
  userId: string;
  channel: NotifyChannel;
  message: RenderedNotice;
  /** Phone (E.164), email, push token — never stored in full. */
  to: string;
  webPush?: RecipientWithAddress["webPush"];
  emergency: boolean;
  /** The person's language (WhatsApp picks the template language from it). */
  locale: string;
}

export function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export async function messagesUsed(tx: Tx, now: Date): Promise<number> {
  const [r] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(notificationsLog)
    .where(
      and(eq(notificationsLog.billable, true), gte(notificationsLog.createdAt, monthStart(now))),
    );
  return r?.n ?? 0;
}

export function maskAddress(channel: NotifyChannel, to: string): string {
  if (channel === "email") {
    const [u, d] = to.split("@");
    return `${(u ?? "").slice(0, 1)}…@${d ?? ""}`;
  }
  if (channel === "whatsapp" || channel === "sms") return `…${to.slice(-4)}`;
  return channel;
}

function addressFor(r: RecipientWithAddress, c: NotifyChannel): string | null {
  if (c === "push") return r.pushToken;
  if (c === "whatsapp" || c === "sms") return r.phone;
  if (c === "email") return r.email;
  if (c === "webpush") return r.webPush.length ? "browser" : null;
  return null;
}

/**
 * WhatsApp and SMS only when the company's plan includes them (Phase 9, D-105). The server-wide
 * availability (is a provider set up?) still applies on top.
 */
export async function withPlanChannels(
  tx: Tx,
  tenantId: string,
  available: ChannelAvailability,
): Promise<ChannelAvailability> {
  const plan = await loadEffectivePlan(tx, tenantId);
  if (!plan) return available;
  return {
    ...available,
    whatsapp: available.whatsapp && plan.features.whatsapp,
    sms: available.sms && plan.features.sms,
  };
}

/**
 * Writes the log rows for the due notices and returns what to send. Rows that already exist (same
 * dedup key) are skipped — that is the "told once" guarantee. Non-emergency notices to the same person
 * on the same channel in this run become one digest message.
 */
export async function queueNotifications(
  tx: Tx,
  tenantId: string,
  notices: DueNotice[],
  available: ChannelAvailability,
  now: Date,
): Promise<{ outgoing: Outgoing[]; skipped: number; quota: { used: number; cap: number } }> {
  available = await withPlanChannels(tx, tenantId, available);
  const allIds = [...new Set(notices.flatMap((n) => n.userIds))];
  const people = await loadRecipients(tx, allIds);
  const [t] = await tx
    .select({ cap: tenants.messageQuotaMonthly })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  const cap = t?.cap ?? 0;
  let used = await messagesUsed(tx, now);
  const usedBefore = used;

  type Item = { notice: DueNotice; logId: string };
  const groups = new Map<
    string,
    { r: RecipientWithAddress; channel: NotifyChannel; items: Item[]; emergency: boolean }
  >();
  let skipped = 0;

  for (const notice of notices) {
    for (const uid of notice.userIds) {
      const r = people.get(uid);
      if (!r) continue;
      const q = quotaState(used, cap);
      const plan = planChannels(r, available, { emergency: notice.emergency, quotaLeft: q.left });
      const channels = [...plan.primary.slice(0, 1), ...plan.extra];
      if (!channels.length) {
        // Nobody to reach this way: recorded so the timeline shows it (and the admin sees why).
        const ins = await tx
          .insert(notificationsLog)
          .values({
            id: newId(),
            tenantId,
            createdAt: now,
            userId: uid,
            alertId: notice.alertId,
            step: notice.step,
            channel: r.role === "GUARD" ? "push" : "email",
            template: notice.kind,
            dedupKey: dedupKey(notice.alertId, notice.step, uid, "email") + ":none",
            status: "skipped",
            skipReason: q.left || notice.emergency ? "no_contact" : "quota",
          })
          .onConflictDoNothing()
          .returning({ id: notificationsLog.id });
        skipped += ins.length;
        continue;
      }
      for (const channel of channels) {
        const billable = PAID_CHANNELS.has(channel);
        const to = addressFor(r, channel);
        const ins = await tx
          .insert(notificationsLog)
          .values({
            id: newId(),
            tenantId,
            createdAt: now,
            userId: uid,
            alertId: notice.alertId,
            step: notice.step,
            channel,
            template: notice.kind,
            dedupKey: dedupKey(notice.alertId, notice.step, uid, channel),
            toMasked: to ? maskAddress(channel, to) : null,
            billable,
          })
          .onConflictDoNothing()
          .returning({ id: notificationsLog.id });
        if (!ins.length) continue; // already told: never twice
        if (billable) used++;
        const key = notice.emergency ? `${uid}:${channel}:${notice.alertId}` : `${uid}:${channel}`;
        const g = groups.get(key) ?? { r, channel, items: [], emergency: notice.emergency };
        g.items.push({ notice, logId: ins[0]!.id });
        groups.set(key, g);
      }
    }
  }

  const outgoing: Outgoing[] = [];
  for (const g of groups.values()) {
    const digestId = newId();
    const logIds = g.items.map((i) => i.logId);
    const forGuard = g.r.role === "GUARD";
    const message = forGuard
      ? renderNotice(g.items[0]!.notice.facts, g.r.locale, true)
      : renderDigest(
          g.items.map((i) => i.notice.facts),
          g.r.locale,
        );
    await tx
      .update(notificationsLog)
      .set({ digestId, template: g.items.length > 1 ? "digest" : g.items[0]!.notice.kind })
      .where(inArray(notificationsLog.id, logIds));
    outgoing.push({
      digestId,
      logIds,
      userId: g.r.userId,
      channel: g.channel,
      message,
      to: addressFor(g.r, g.channel) ?? "",
      webPush: g.channel === "webpush" ? g.r.webPush : undefined,
      emergency: g.emergency,
      locale: g.r.locale,
    });
  }

  outgoing.push(...(await quotaNotices(tx, tenantId, usedBefore, used, cap, now)));
  return { outgoing, skipped, quota: { used, cap } };
}

/** Owners are emailed once a month at 80 % and once at 100 % of the allowance. */
async function quotaNotices(
  tx: Tx,
  tenantId: string,
  before: number,
  after: number,
  cap: number,
  now: Date,
): Promise<Outgoing[]> {
  const crossed: ("quota_warning" | "quota_over")[] = [];
  if (!quotaState(before, cap).warn && quotaState(after, cap).warn) crossed.push("quota_warning");
  if (quotaState(before, cap).left && !quotaState(after, cap).left) crossed.push("quota_over");
  if (!crossed.length) return [];
  const owners = await tx
    .select({ id: users.id, email: users.email, locale: users.preferredLanguage })
    .from(users)
    .where(and(eq(users.role, "OWNER"), eq(users.status, "active"), isNull(users.deletedAt)));
  const month = monthStart(now).toISOString().slice(0, 7);
  const out: Outgoing[] = [];
  for (const key of crossed) {
    for (const o of owners) {
      if (!o.email) continue;
      const ins = await tx
        .insert(notificationsLog)
        .values({
          id: newId(),
          tenantId,
          createdAt: now,
          userId: o.id,
          channel: "email",
          template: key,
          dedupKey: `${key}:${month}:${o.id}`,
          toMasked: maskAddress("email", o.email),
        })
        .onConflictDoNothing()
        .returning({ id: notificationsLog.id });
      if (!ins.length) continue;
      out.push({
        digestId: newId(),
        logIds: [ins[0]!.id],
        userId: o.id,
        channel: "email",
        message: renderSystem(key, o.locale, { used: after, cap }),
        to: o.email,
        emergency: false,
        locale: o.locale,
      });
    }
  }
  return out;
}

/** Records the result of sending one message (all rows of a digest share it). */
export async function markSent(
  tx: Tx,
  logIds: string[],
  result: { ok: true; providerId: string | null } | { ok: false; error: string; skip?: string },
  now: Date,
) {
  if (!logIds.length) return;
  await tx
    .update(notificationsLog)
    .set(
      result.ok
        ? { status: "sent", providerId: result.providerId, sentAt: now }
        : result.skip
          ? {
              status: "skipped",
              skipReason: result.skip,
              error: result.error.slice(0, 500),
              billable: false,
            }
          : { status: "failed", error: result.error.slice(0, 500) },
    )
    .where(and(inArray(notificationsLog.id, logIds), eq(notificationsLog.status, "queued")));
}

/**
 * The next channel for a person after one failed (e.g. WhatsApp → SMS → email). Writes the new log
 * row (its own dedup key) and returns the message to send, or null when there is nothing left.
 */
export async function fallbackFor(
  tx: Tx,
  tenantId: string,
  failedLogId: string,
  available: ChannelAvailability,
  now: Date,
): Promise<Outgoing | null> {
  const [row] = await tx
    .select()
    .from(notificationsLog)
    .where(eq(notificationsLog.id, failedLogId));
  if (!row?.userId || !row.alertId || row.step === null || row.status !== "failed") return null;
  available = await withPlanChannels(tx, tenantId, available);
  const people = await loadRecipients(tx, [row.userId]);
  const r = people.get(row.userId);
  if (!r) return null;
  const [a] = await tx
    .select({
      id: alerts.id,
      kind: alerts.kind,
      status: alerts.status,
      data: alerts.data,
      guardName: users.fullName,
      siteName: sites.name,
    })
    .from(alerts)
    .leftJoin(users, eq(users.id, alerts.guardId))
    .leftJoin(sites, eq(sites.id, alerts.siteId))
    .where(eq(alerts.id, row.alertId));
  if (!a || a.status === "resolved") return null;
  const emergency = EMERGENCY_KINDS.has(a.kind);
  const [t] = await tx
    .select({ cap: tenants.messageQuotaMonthly })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  const q = quotaState(await messagesUsed(tx, now), t?.cap ?? 0);
  const plan = planChannels(r, available, { emergency, quotaLeft: q.left });
  const i = plan.primary.indexOf(row.channel);
  const tried = await tx
    .select({ channel: notificationsLog.channel })
    .from(notificationsLog)
    .where(
      and(
        eq(notificationsLog.alertId, row.alertId),
        eq(notificationsLog.step, row.step),
        eq(notificationsLog.userId, row.userId),
      ),
    );
  const done = new Set(tried.map((x) => x.channel));
  const next = plan.primary.slice(i + 1).find((c) => !done.has(c));
  if (!next) return null;
  const to = addressFor(r, next);
  if (!to) return null;
  const ins = await tx
    .insert(notificationsLog)
    .values({
      id: newId(),
      tenantId,
      createdAt: now,
      userId: r.userId,
      alertId: row.alertId,
      step: row.step,
      channel: next,
      template: row.template,
      dedupKey: dedupKey(row.alertId, row.step, r.userId, next),
      toMasked: maskAddress(next, to),
      billable: PAID_CHANNELS.has(next),
    })
    .onConflictDoNothing()
    .returning({ id: notificationsLog.id });
  if (!ins.length) return null;
  const minutes =
    typeof a.data.startAt === "string"
      ? Math.max(0, Math.floor((now.getTime() - Date.parse(a.data.startAt)) / MIN))
      : null;
  return {
    digestId: newId(),
    logIds: [ins[0]!.id],
    userId: r.userId,
    channel: next,
    message: renderNotice(
      {
        alertId: a.id,
        kind: a.kind,
        guardName: a.guardName,
        siteName: a.siteName,
        minutes,
        at: now.toISOString(),
      },
      r.locale,
    ),
    to,
    emergency,
    locale: r.locale,
  };
}

/**
 * Messages left `queued` by a crash between commit and send: rebuilt and sent again (each row is one
 * message here; the digest grouping is lost, which is fine for a rare retry).
 */
export async function pendingOutgoing(tx: Tx, now: Date): Promise<Outgoing[]> {
  const stale = new Date(now.getTime() - STALE_QUEUED_MS);
  const rows = await tx
    .select()
    .from(notificationsLog)
    .where(and(eq(notificationsLog.status, "queued"), lte(notificationsLog.createdAt, stale)))
    .limit(200);
  if (!rows.length) return [];
  const people = await loadRecipients(tx, [...new Set(rows.map((r) => r.userId!).filter(Boolean))]);
  const alertIds = [...new Set(rows.map((r) => r.alertId).filter((x): x is string => !!x))];
  const facts = new Map<string, NoticeFacts>();
  if (alertIds.length) {
    const as = await tx
      .select({
        id: alerts.id,
        kind: alerts.kind,
        data: alerts.data,
        guardName: users.fullName,
        siteName: sites.name,
      })
      .from(alerts)
      .leftJoin(users, eq(users.id, alerts.guardId))
      .leftJoin(sites, eq(sites.id, alerts.siteId))
      .where(inArray(alerts.id, alertIds));
    for (const a of as) {
      facts.set(a.id, {
        alertId: a.id,
        kind: a.kind,
        guardName: a.guardName,
        siteName: a.siteName,
        minutes: (a.data.minutes as number | undefined) ?? null,
        at: now.toISOString(),
      });
    }
  }
  const out: Outgoing[] = [];
  for (const row of rows) {
    const r = row.userId ? people.get(row.userId) : undefined;
    const to = r ? addressFor(r, row.channel) : null;
    const f = row.alertId ? facts.get(row.alertId) : undefined;
    if (!r || !to || !f) {
      await markSent(tx, [row.id], { ok: false, error: "nothing to resend", skip: "stale" }, now);
      continue;
    }
    out.push({
      digestId: row.digestId ?? newId(),
      logIds: [row.id],
      userId: r.userId,
      channel: row.channel,
      message: renderNotice(f, r.locale, r.role === "GUARD"),
      to,
      webPush: row.channel === "webpush" ? r.webPush : undefined,
      emergency: EMERGENCY_KINDS.has(f.kind),
      locale: r.locale,
    });
  }
  return out;
}

/** One scheduler pass for one company, in one transaction (detect → advance → queue). */
export async function runAlertTick(
  tx: Tx,
  tenantId: string,
  settings: TenantSettings,
  available: ChannelAvailability,
  now: Date,
  opts: { alertId?: string } = {},
) {
  const attendance = opts.alertId
    ? { late: 0, absent: 0, resolved: 0 }
    : await detectAttendanceAlerts(tx, tenantId, settings.shiftRules, now);
  const wellness = opts.alertId
    ? 0
    : await detectWellness(tx, tenantId, settings.alerts.wellness, now);
  const notices = await advanceDueAlerts(tx, settings, now, { alertId: opts.alertId });
  const queued = await queueNotifications(tx, tenantId, notices, available, now);
  const retry = opts.alertId ? [] : await pendingOutgoing(tx, now);
  return {
    attendance,
    wellness,
    steps: notices.length,
    notices,
    outgoing: [...queued.outgoing, ...retry],
    skipped: queued.skipped,
    quota: queued.quota,
  };
}

// ── outside the ladders: guard pushes, test messages, delivery reports ─────────────────────────

/** The company's settings with every default filled in. */
export async function tenantSettings(tx: Tx, tenantId: string): Promise<TenantSettings> {
  const [t] = await tx
    .select({ settings: tenants.settings })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  return TenantSettings.parse(t?.settings ?? {});
}

/**
 * App pushes to guards (shift changes, open shifts, "help is coming"…). One log row per guard; `key`
 * (the job id) makes a retried job tell nobody twice. Guards without a push token get a skipped row,
 * so the admin can see why nothing arrived.
 */
export async function queueGuardPush(
  tx: Tx,
  tenantId: string,
  p: { key: string; userIds: string[]; kind: string; data: Record<string, string> },
  available: ChannelAvailability,
  now: Date,
): Promise<Outgoing[]> {
  const people = await loadRecipients(tx, p.userIds);
  const out: Outgoing[] = [];
  for (const id of p.userIds) {
    const r = people.get(id);
    if (!r) continue;
    const to = available.push ? r.pushToken : null;
    const ins = await tx
      .insert(notificationsLog)
      .values({
        id: newId(),
        tenantId,
        createdAt: now,
        userId: id,
        channel: "push",
        template: `guard:${p.kind}`,
        dedupKey: `g:${p.key}:${id}`,
        toMasked: "push",
        ...(to
          ? {}
          : {
              status: "skipped" as const,
              skipReason: available.push ? "no_push_token" : "push_not_set_up",
            }),
      })
      .onConflictDoNothing()
      .returning({ id: notificationsLog.id });
    if (!ins.length || !to) continue;
    out.push({
      digestId: newId(),
      logIds: [ins[0]!.id],
      userId: id,
      channel: "push",
      message: renderGuardPush(p.kind, r.locale, p.data),
      to,
      emergency: p.kind === "sos_seen",
      locale: r.locale,
    });
  }
  return out;
}

/**
 * "Send me a test message": one message on every channel this person can get. Test WhatsApp/SMS count
 * towards the allowance like any other (and are refused once it is used up).
 */
export async function queueTestMessage(
  tx: Tx,
  tenantId: string,
  userId: string,
  key: string,
  available: ChannelAvailability,
  now: Date,
): Promise<Outgoing[]> {
  const r = (await loadRecipients(tx, [userId])).get(userId);
  if (!r) return [];
  available = await withPlanChannels(tx, tenantId, available);
  const [t] = await tx
    .select({ cap: tenants.messageQuotaMonthly })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  const q = quotaState(await messagesUsed(tx, now), t?.cap ?? 0);
  const plan = planChannels(r, available, { emergency: false, quotaLeft: q.left });
  const out: Outgoing[] = [];
  for (const channel of [...plan.primary, ...plan.extra]) {
    const to = addressFor(r, channel);
    if (!to) continue;
    const ins = await tx
      .insert(notificationsLog)
      .values({
        id: newId(),
        tenantId,
        createdAt: now,
        userId,
        channel,
        template: "test",
        dedupKey: `t:${key}:${channel}`,
        toMasked: maskAddress(channel, to),
        billable: PAID_CHANNELS.has(channel),
      })
      .onConflictDoNothing()
      .returning({ id: notificationsLog.id });
    if (!ins.length) continue;
    out.push({
      digestId: newId(),
      logIds: [ins[0]!.id],
      userId,
      channel,
      message: renderSystem("test", r.locale, { channel }),
      to,
      webPush: channel === "webpush" ? r.webPush : undefined,
      emergency: false,
      locale: r.locale,
    });
  }
  return out;
}

/** Browser subscriptions the push service says are gone (404/410) are removed. */
export async function pruneWebPush(tx: Tx, ids: string[]) {
  if (ids.length)
    await tx.delete(webPushSubscriptions).where(inArray(webPushSubscriptions.id, ids));
}

export async function touchWebPush(tx: Tx, ids: string[], now: Date) {
  if (ids.length)
    await tx
      .update(webPushSubscriptions)
      .set({ lastUsedAt: now })
      .where(inArray(webPushSubscriptions.id, ids));
}

/** Expo says the app was removed or the token replaced: stop sending to it. */
export async function forgetPushToken(tx: Tx, token: string) {
  await tx
    .update(devices)
    .set({ pushToken: null, pushTokenAt: null })
    .where(eq(devices.pushToken, token));
}

const DELIVERY_RANK = { queued: 0, sent: 1, delivered: 2, read: 3, failed: 9, skipped: 9 } as const;

/**
 * A delivery report from the provider (WhatsApp webhook): sent → delivered → read never goes back;
 * "failed" after "sent" is kept, and returns the row ids that the caller should fall back from.
 */
export async function recordDelivery(
  tx: Tx,
  logIds: string[],
  status: "sent" | "delivered" | "read" | "failed",
  error: string | null,
  now: Date,
): Promise<string[]> {
  if (!logIds.length) return [];
  const rows = await tx
    .select({ id: notificationsLog.id, status: notificationsLog.status })
    .from(notificationsLog)
    .where(inArray(notificationsLog.id, logIds));
  const failed: string[] = [];
  for (const r of rows) {
    if (r.status === "failed" || r.status === "skipped") continue;
    if (status !== "failed" && DELIVERY_RANK[status] <= DELIVERY_RANK[r.status]) continue;
    await tx
      .update(notificationsLog)
      .set(
        status === "failed"
          ? { status, error: (error ?? "failed").slice(0, 500) }
          : { status, ...(r.status === "queued" ? { sentAt: now } : {}) },
      )
      .where(eq(notificationsLog.id, r.id));
    if (status === "failed") failed.push(r.id);
  }
  return failed;
}

// ── raised by the API (guard app events) ────────────────────────────────────────────────────────

const SOS_MERGE_MS = 15 * MIN;

/**
 * The guard pressed SOS. A second press within 15 minutes while the first is still open joins it
 * (timeline "pressed_again") instead of starting a second ladder. The caller then queues an
 * immediate run of the ladder (notify job "alert_now") so the first step does not wait a minute.
 */
export async function raiseSos(
  tx: Tx,
  tenantId: string,
  s: { guardId: string; siteId: string | null; assignmentId: string | null; eventId: string },
  now: Date,
): Promise<{ alertId: string; created: boolean }> {
  const [open] = await tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.guardId, s.guardId),
        eq(alerts.kind, "sos"),
        sql`${alerts.status} <> 'resolved'`,
        gte(alerts.createdAt, new Date(now.getTime() - SOS_MERGE_MS)),
      ),
    )
    .limit(1);
  if (open) {
    await tx
      .update(alerts)
      .set({ timeline: appendTimeline(entry("pressed_again", now, { note: s.eventId })) })
      .where(eq(alerts.id, open.id));
    return { alertId: open.id, created: false };
  }
  const id = newId();
  await tx.insert(alerts).values({
    id,
    tenantId,
    createdAt: now,
    nextStepAt: now,
    kind: "sos",
    priority: "high",
    siteId: s.siteId,
    guardId: s.guardId,
    assignmentId: s.assignmentId,
    data: { eventId: s.eventId },
    timeline: [entry("raised", now)],
  });
  return { alertId: id, created: true };
}

/** A fake GPS app was seen: one open alert per guard and shift; more sightings join it. */
export async function raiseFakeGps(
  tx: Tx,
  tenantId: string,
  s: { guardId: string; siteId: string | null; assignmentId: string | null; source: string },
  now: Date,
): Promise<{ alertId: string; created: boolean }> {
  const [open] = await tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.guardId, s.guardId),
        eq(alerts.kind, "fake_gps"),
        sql`${alerts.status} <> 'resolved'`,
        s.assignmentId
          ? eq(alerts.assignmentId, s.assignmentId)
          : gte(alerts.createdAt, new Date(now.getTime() - 12 * 3600_000)),
      ),
    )
    .limit(1);
  if (open) {
    await tx
      .update(alerts)
      .set({
        timeline: appendTimeline(entry("seen_again", now, { note: s.source })),
        data: sql`jsonb_set(${alerts.data}, '{count}', to_jsonb(coalesce((${alerts.data}->>'count')::int, 1) + 1))`,
      })
      .where(eq(alerts.id, open.id));
    return { alertId: open.id, created: false };
  }
  const id = newId();
  await tx.insert(alerts).values({
    id,
    tenantId,
    createdAt: now,
    nextStepAt: now,
    kind: "fake_gps",
    priority: "high",
    siteId: s.siteId,
    guardId: s.guardId,
    assignmentId: s.assignmentId,
    data: { source: s.source, count: 1 },
    timeline: [entry("raised", now)],
  });
  return { alertId: id, created: true };
}

/** For the guard app: the guard's latest SOS in the last 12 h and whether someone has seen it. */
export async function guardSosState(
  tx: Tx,
  guardId: string,
  now: Date,
): Promise<{
  alertId: string;
  at: string;
  acknowledgedAt: string | null;
  acknowledgedByName: string | null;
} | null> {
  const [a] = await tx
    .select({
      id: alerts.id,
      at: alerts.createdAt,
      ackAt: alerts.acknowledgedAt,
      ackBy: users.fullName,
      status: alerts.status,
      resolvedAt: alerts.resolvedAt,
    })
    .from(alerts)
    .leftJoin(users, eq(users.id, alerts.acknowledgedBy))
    .where(
      and(
        eq(alerts.guardId, guardId),
        eq(alerts.kind, "sos"),
        gte(alerts.createdAt, new Date(now.getTime() - 12 * 3600_000)),
      ),
    )
    .orderBy(sql`${alerts.createdAt} DESC`)
    .limit(1);
  // Once resolved, the card goes away after an hour.
  if (!a || (a.resolvedAt && now.getTime() - a.resolvedAt.getTime() > 3600_000)) return null;
  return {
    alertId: a.id,
    at: a.at.toISOString(),
    acknowledgedAt: (a.ackAt ?? a.resolvedAt)?.toISOString() ?? null,
    acknowledgedByName: a.ackAt ? a.ackBy : null,
  };
}

// ── the whole minute tick (used by the worker and by the simulator) ─────────────────────────────

export interface TickTotals {
  tenants: number;
  steps: number;
  sent: number;
  failed: number;
  errors: number;
}

/**
 * One scheduler tick over every company with work: detect → step → queue (one transaction per
 * company), then `deliver` sends what was queued after commit. `audit` decides whether today's
 * cross-company read still needs its audit row (the worker remembers that in Redis).
 */
export async function runSchedulerTick(
  appDb: Db,
  platformDb: Db,
  available: ChannelAvailability,
  now: Date,
  deliver: (
    tenantId: string,
    outgoing: Outgoing[],
    notices: DueNotice[],
  ) => Promise<{ sent: number; failed: number }>,
  opts: {
    concurrency?: number;
    audit?: (day: string) => Promise<boolean>;
    onError?: (tenantId: string, err: Error) => void;
  } = {},
): Promise<TickTotals> {
  const ids = await tenantsWithAlertWork(platformDb, now);
  const day = now.toISOString().slice(0, 10);
  if (opts.audit && (await opts.audit(day))) await auditSchedulerDay(platformDb, day, ids.length);
  const totals: TickTotals = { tenants: ids.length, steps: 0, sent: 0, failed: 0, errors: 0 };
  let i = 0;
  const run = async () => {
    while (i < ids.length) {
      const tenantId = ids[i++]!;
      try {
        const r = await withTenant(appDb, tenantId, async (tx) =>
          runAlertTick(tx, tenantId, await tenantSettings(tx, tenantId), available, now),
        );
        totals.steps += r.steps;
        const d = await deliver(tenantId, r.outgoing, r.notices);
        totals.sent += d.sent;
        totals.failed += d.failed;
      } catch (err) {
        totals.errors++;
        opts.onError?.(tenantId, err as Error);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, opts.concurrency ?? 4), ids.length) }, run),
  );
  return totals;
}
