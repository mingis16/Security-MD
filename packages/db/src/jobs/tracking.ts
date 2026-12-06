/**
 * Live tracking jobs (spec §9.7, §15) — run by the worker.
 *
 * - `ingestPingBatches`: batches the API accepted (read from the Redis Stream) are bulk-inserted into
 *   `location_pings`, then each shift's summary row (`shift_presence`) is moved forward with the shared
 *   state machine: inside → outside (grace) → left site → came back; tracking lost → resumed.
 * - `checkPresence` / `processDuePresence`: time passing with no points (grace ends, silence, random
 *   presence checks). Like patrols, a sorted set ("due index") holds when each shift must be looked at,
 *   so the work grows with what is due, not with the number of guards.
 *
 * Both return what changed (live deltas, alerts) so the worker can push it to the admin map.
 */
import {
  applyClock,
  applyPoints,
  classifyPoint,
  distanceToPolygonM,
  type GeoPolygon,
  type LiveDelta,
  nextPresenceCheck,
  type PingStreamEntry,
  type PresenceEvent,
  type PresenceState,
  presenceDueBy,
  type TrackingState,
  type ZoneState,
} from "@guardops/shared";
import { eq, inArray, isNotNull, sql } from "drizzle-orm";
import { type Db, newId, type Tx, withTenant } from "../client";
import {
  alerts,
  locationPings,
  platformAuditLogs,
  presenceEvents,
  shiftPresence,
  sites,
  tenants,
} from "../schema";
import type { DueIndex } from "./patrols";

export const presenceMember = (tenantId: string, assignmentId: string) =>
  `${tenantId}:${assignmentId}`;

export interface TrackingAlert {
  alertId: string;
  tenantId: string;
  kind: "left_site" | "tracking_lost" | "presence_missed";
  priority: "high" | "low";
  assignmentId: string;
  guardId: string;
  siteId: string;
  createdAt: string;
}

export interface TrackingChanges {
  deltas: (LiveDelta & { tenantId: string })[];
  alerts: TrackingAlert[];
  /** Alerts closed because the guard came back / the phone was heard again. */
  resolved: (Omit<TrackingAlert, "createdAt"> & { resolvedAt: string })[];
  /** Due-index updates: when to look at a shift next (null = stop watching). */
  watch: { member: string; at: Date | null }[];
  /** Latest position per guard, for the Redis hash (null = remove: shift over). */
  latest: { tenantId: string; guardId: string; value: LiveDelta | null }[];
}

const emptyChanges = (): TrackingChanges => ({
  deltas: [],
  alerts: [],
  resolved: [],
  watch: [],
  latest: [],
});

type Row = typeof shiftPresence.$inferSelect;

const stateOf = (r: Row): PresenceState => ({
  zone: r.zone as ZoneState,
  outsideSince: r.outsideSince,
  lastPingAt: r.lastPingAt,
  tracking: r.tracking as TrackingState,
});

const timersOf = (r: Row) => ({
  graceMs: r.graceMin * 60_000,
  lostMs: r.lostMin * 60_000,
  since: r.clockedInAt,
});

/** The earliest of: grace end / silence limit, next planned presence check, open check's deadline. */
function nextLook(r: Row, s: PresenceState, plan: Date[], dueBy: Date | null): Date | null {
  if (r.clockedOutAt) return null;
  const at: number[] = [];
  const t = nextPresenceCheck(s, timersOf(r));
  if (t) at.push(t.getTime());
  if (plan[0]) at.push(plan[0].getTime());
  if (dueBy) at.push(dueBy.getTime());
  // Past the end of the shift nothing new is watched (clock-out ends tracking; the shift record stays).
  const end = r.endAt.getTime() + 6 * 3600_000;
  const next = at.filter((x) => x <= end);
  return next.length ? new Date(Math.min(...next)) : null;
}

const ALERT_FOR: Partial<Record<PresenceEvent["type"], TrackingAlert["kind"]>> = {
  ZONE_EXIT: "left_site",
  TRACKING_LOST: "tracking_lost",
};

/**
 * Writes the events, raises / closes alerts, and returns the alert ids to keep on the row.
 * Left site is red (high); tracking lost is amber (low) — the phone may just be off (spec §9.7).
 */
async function recordEvents(
  tx: Tx,
  r: Row,
  events: PresenceEvent[],
  ids: { left: string | null; lost: string | null },
  now: Date,
  out: TrackingChanges,
): Promise<{ left: string | null; lost: string | null }> {
  const next = { ...ids };
  for (const e of events) {
    await tx.insert(presenceEvents).values({
      id: newId(),
      tenantId: r.tenantId,
      assignmentId: r.assignmentId,
      guardId: r.guardId,
      siteId: r.siteId,
      type: e.type,
      at: e.at,
      point: r.lastPoint,
    });
    const kind = ALERT_FOR[e.type];
    if (kind) {
      const alertId = newId();
      const priority = kind === "left_site" ? "high" : "low";
      await tx.insert(alerts).values({
        id: alertId,
        tenantId: r.tenantId,
        kind,
        priority,
        siteId: r.siteId,
        guardId: r.guardId,
        assignmentId: r.assignmentId,
        data: { at: e.at.toISOString() },
        createdAt: now,
      });
      out.alerts.push({
        alertId,
        tenantId: r.tenantId,
        kind,
        priority,
        assignmentId: r.assignmentId,
        guardId: r.guardId,
        siteId: r.siteId,
        createdAt: now.toISOString(),
      });
      if (kind === "left_site") next.left = alertId;
      else next.lost = alertId;
    }
    const close =
      e.type === "ZONE_RETURN" ? next.left : e.type === "TRACKING_RESUMED" ? next.lost : null;
    if (close) {
      await tx
        .update(alerts)
        .set({
          resolvedAt: now,
          data: sql`${alerts.data} || ${JSON.stringify({ autoResolved: e.type, at: e.at.toISOString() })}::jsonb`,
        })
        .where(sql`${alerts.id} = ${close} AND ${alerts.resolvedAt} IS NULL`);
      out.resolved.push({
        alertId: close,
        tenantId: r.tenantId,
        kind: e.type === "ZONE_RETURN" ? "left_site" : "tracking_lost",
        priority: e.type === "ZONE_RETURN" ? "high" : "low",
        assignmentId: r.assignmentId,
        guardId: r.guardId,
        siteId: r.siteId,
        resolvedAt: now.toISOString(),
      });
      if (e.type === "ZONE_RETURN") next.left = null;
      else next.lost = null;
    }
  }
  return next;
}

const CHUNK = 2000;

/**
 * Stores a group of accepted batches (any companies) and moves each shift's live picture forward.
 * Safe to run twice on the same batches (stream re-delivery): duplicate points are ignored and points
 * not newer than the last one seen decide nothing.
 */
export async function ingestPingBatches(
  appDb: Db,
  batches: readonly PingStreamEntry[],
  now: Date = new Date(),
): Promise<TrackingChanges & { stored: number }> {
  const out = { ...emptyChanges(), stored: 0 };
  const byTenant = new Map<string, PingStreamEntry[]>();
  for (const b of batches) byTenant.set(b.tenantId, [...(byTenant.get(b.tenantId) ?? []), b]);

  for (const [tenantId, list] of byTenant) {
    await withTenant(appDb, tenantId, async (tx) => {
      const ids = [...new Set(list.map((b) => b.assignmentId))];
      const rows = await tx
        .select({
          row: shiftPresence,
          geofence: sql<GeoPolygon>`ST_AsGeoJSON(${sites.geofence}, 7)::json`,
        })
        .from(shiftPresence)
        .innerJoin(sites, eq(sites.id, shiftPresence.siteId))
        .where(inArray(shiftPresence.assignmentId, ids))
        .for("update", { of: shiftPresence });
      const byShift = new Map(rows.map((r) => [r.row.assignmentId, r]));

      // ── 1. store every point that belongs to an open part of a known shift ──
      const values: (typeof locationPings.$inferInsert)[] = [];
      for (const b of list) {
        const r = byShift.get(b.assignmentId)?.row;
        if (!r || r.guardId !== b.guardId) continue;
        for (const p of b.points) {
          const t = new Date(p.t);
          if (t < r.clockedInAt || (r.clockedOutAt && t > r.clockedOutAt)) continue;
          values.push({
            time: t,
            tenantId,
            guardId: b.guardId,
            assignmentId: b.assignmentId,
            batchId: b.batchId,
            seq: p.seq,
            point: sql`ST_SetSRID(ST_MakePoint(${p.lon}, ${p.lat}), 4326)` as unknown as string,
            accuracyM: p.acc,
            speed: p.speed,
            batteryPct: p.battery,
            isMock: p.mock,
            receivedAt: new Date(b.acceptedAt),
          });
        }
      }
      // Fake-GPS points counted from rows actually stored, so a re-delivered batch never counts twice.
      const mocksStored = new Map<string, number>();
      for (let i = 0; i < values.length; i += CHUNK) {
        const res = await tx
          .insert(locationPings)
          .values(values.slice(i, i + CHUNK))
          .onConflictDoNothing()
          .returning({ assignmentId: locationPings.assignmentId, isMock: locationPings.isMock });
        out.stored += res.length;
        for (const r of res)
          if (r.isMock) mocksStored.set(r.assignmentId, (mocksStored.get(r.assignmentId) ?? 0) + 1);
      }

      // ── 2. move each shift's live picture forward (one UPDATE for all of them, below) ──
      const updates: SummaryUpdate[] = [];
      for (const id of ids) {
        const found = byShift.get(id);
        if (!found) continue;
        const r = found.row;
        const mine = list.filter((b) => b.assignmentId === id && b.guardId === r.guardId);
        const pts = mine
          .flatMap((b) => b.points)
          .map((p) => ({ ...p, at: new Date(p.t) }))
          .filter((p) => p.at >= r.clockedInAt && (!r.clockedOutAt || p.at <= r.clockedOutAt));
        const real = pts.filter((p) => !p.mock);
        const mocks = mocksStored.get(id) ?? 0;
        if (!pts.length) continue;
        const before = stateOf(r);
        const { state, events } = applyPoints(
          before,
          real.map((p) => ({
            at: p.at,
            cls: classifyPoint(
              distanceToPolygonM([p.lon, p.lat], found.geofence),
              p.acc,
              r.bufferM,
            ),
          })),
          { graceMs: r.graceMin * 60_000 },
        );
        const newest = real
          .filter((p) => !before.lastPingAt || p.at > before.lastPingAt)
          .sort((a, b) => b.at.getTime() - a.at.getTime())[0];
        const alertIds = await recordEvents(
          tx,
          r,
          events,
          { left: r.leftAlertId, lost: r.lostAlertId },
          now,
          out,
        );
        const plan = r.presencePlan;
        const next = nextLook(r, state, plan, r.presenceDueBy);
        updates.push({
          id,
          zone: state.zone,
          outside_since: state.outsideSince?.toISOString() ?? null,
          tracking: state.tracking,
          last_ping_at: state.lastPingAt?.toISOString() ?? null,
          lon: newest?.lon ?? null,
          lat: newest?.lat ?? null,
          acc: newest?.acc ?? null,
          battery: newest?.battery ?? null,
          speed: newest?.speed ?? null,
          mocks,
          left_alert_id: alertIds.left,
          lost_alert_id: alertIds.lost,
          next_check_at: next?.toISOString() ?? null,
        });
        out.watch.push({ member: presenceMember(tenantId, id), at: next });

        const acceptedAt = mine.map((b) => b.acceptedAt).sort()[0];
        const delta: LiveDelta & { tenantId: string } = {
          tenantId,
          guardId: r.guardId,
          assignmentId: id,
          siteId: r.siteId,
          ...(newest && {
            position: {
              lat: newest.lat,
              lon: newest.lon,
              accuracyM: newest.acc,
              at: newest.at.toISOString(),
              battery: newest.battery,
              speed: newest.speed,
            },
          }),
          ...(state.zone !== before.zone && { zone: state.zone }),
          ...(state.tracking !== before.tracking && { tracking: state.tracking }),
          ...(acceptedAt && { acceptedAt }),
        };
        if (delta.position || delta.zone || delta.tracking) {
          out.deltas.push(delta);
          out.latest.push({
            tenantId,
            guardId: r.guardId,
            value: {
              guardId: r.guardId,
              assignmentId: id,
              siteId: r.siteId,
              ...(delta.position && { position: delta.position }),
              zone: state.zone,
              tracking: state.tracking,
            },
          });
        }
      }
      if (updates.length) await updateSummaries(tx, updates);
    });
  }
  return out;
}

/** New values for one shift's summary row; no new position ⇒ the stored one is kept. */
interface SummaryUpdate {
  id: string;
  zone: ZoneState;
  outside_since: string | null;
  tracking: TrackingState;
  last_ping_at: string | null;
  lon: number | null;
  lat: number | null;
  acc: number | null;
  battery: number | null;
  speed: number | null;
  mocks: number;
  left_alert_id: string | null;
  lost_alert_id: string | null;
  next_check_at: string | null;
}

/** One round trip for every shift in the group (a per-row UPDATE capped a burst at ~200 batches/s). */
async function updateSummaries(tx: Tx, rows: SummaryUpdate[]): Promise<void> {
  await tx.execute(sql`
    UPDATE shift_presence AS sp SET
      zone = v.zone,
      outside_since = v.outside_since,
      tracking = v.tracking,
      last_ping_at = v.last_ping_at,
      last_point = CASE WHEN v.lon IS NULL THEN sp.last_point
                        ELSE ST_SetSRID(ST_MakePoint(v.lon, v.lat), 4326) END,
      last_accuracy_m = CASE WHEN v.lon IS NULL THEN sp.last_accuracy_m ELSE v.acc END,
      last_battery = CASE WHEN v.lon IS NULL THEN sp.last_battery ELSE v.battery END,
      last_speed = CASE WHEN v.lon IS NULL THEN sp.last_speed ELSE v.speed END,
      mock_points = sp.mock_points + v.mocks,
      left_alert_id = v.left_alert_id,
      lost_alert_id = v.lost_alert_id,
      next_check_at = v.next_check_at
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS v(
      id uuid, zone text, outside_since timestamptz, tracking text, last_ping_at timestamptz,
      lon float8, lat float8, acc real, battery smallint, speed real, mocks integer,
      left_alert_id uuid, lost_alert_id uuid, next_check_at timestamptz)
    WHERE sp.assignment_id = v.id`);
}

/**
 * One shift, time passing (the sweep): grace end ⇒ left site; silence ⇒ tracking lost; a planned
 * presence check comes due ⇒ ask; an unanswered one passes its deadline ⇒ missed.
 */
export async function checkPresence(
  appDb: Db,
  tenantId: string,
  assignmentId: string,
  now: Date,
): Promise<TrackingChanges & { nextCheckAt: Date | null }> {
  const out = emptyChanges();
  return withTenant(appDb, tenantId, async (tx) => {
    const [r] = await tx
      .select()
      .from(shiftPresence)
      .where(eq(shiftPresence.assignmentId, assignmentId))
      .for("update");
    if (!r) return { ...out, nextCheckAt: null };
    if (r.clockedOutAt) {
      if (r.nextCheckAt) {
        await tx
          .update(shiftPresence)
          .set({ nextCheckAt: null })
          .where(eq(shiftPresence.assignmentId, assignmentId));
      }
      return { ...out, nextCheckAt: null };
    }
    const before = stateOf(r);
    const { state, events } = applyClock(before, now, timersOf(r));
    const alertIds = await recordEvents(
      tx,
      r,
      events,
      { left: r.leftAlertId, lost: r.lostAlertId },
      now,
      out,
    );

    // ── random presence checks ──
    let plan = [...r.presencePlan];
    let check = {
      id: r.presenceCheckId,
      requestedAt: r.presenceRequestedAt,
      dueBy: r.presenceDueBy,
    };
    let missed = r.presenceMissed;
    if (check.id && check.dueBy && now >= check.dueBy) {
      await tx.insert(presenceEvents).values({
        id: newId(),
        tenantId,
        assignmentId,
        guardId: r.guardId,
        siteId: r.siteId,
        type: "PRESENCE_MISSED",
        at: check.dueBy,
        data: { checkId: check.id },
      });
      const alertId = newId();
      await tx.insert(alerts).values({
        id: alertId,
        tenantId,
        kind: "presence_missed",
        priority: "low",
        siteId: r.siteId,
        guardId: r.guardId,
        assignmentId,
        data: { checkId: check.id, requestedAt: check.requestedAt?.toISOString() },
        createdAt: now,
      });
      out.alerts.push({
        alertId,
        tenantId,
        kind: "presence_missed",
        priority: "low",
        assignmentId,
        guardId: r.guardId,
        siteId: r.siteId,
        createdAt: now.toISOString(),
      });
      missed++;
      check = { id: null, requestedAt: null, dueBy: null };
    }
    // Checks whose time came while another was open (or the worker was down) are skipped, not stacked.
    const dueNow = plan.filter((t) => t <= now);
    if (dueNow.length && !check.id) {
      plan = plan.filter((t) => t > now);
      check = {
        id: newId(),
        requestedAt: now,
        dueBy: presenceDueBy(now, r.uploadS, r.answerMin),
      };
      await tx.insert(presenceEvents).values({
        id: newId(),
        tenantId,
        assignmentId,
        guardId: r.guardId,
        siteId: r.siteId,
        type: "PRESENCE_REQUESTED",
        at: now,
        data: { checkId: check.id, dueBy: check.dueBy!.toISOString() },
      });
    } else if (dueNow.length && check.id) {
      plan = plan.filter((t) => t > now);
    }
    const next = nextLook(r, state, plan, check.dueBy);
    await tx
      .update(shiftPresence)
      .set({
        zone: state.zone,
        outsideSince: state.outsideSince,
        tracking: state.tracking,
        leftAlertId: alertIds.left,
        lostAlertId: alertIds.lost,
        presencePlan: plan,
        presenceCheckId: check.id,
        presenceRequestedAt: check.requestedAt,
        presenceDueBy: check.dueBy,
        presenceMissed: missed,
        nextCheckAt: next,
      })
      .where(eq(shiftPresence.assignmentId, assignmentId));
    if (state.zone !== before.zone || state.tracking !== before.tracking) {
      out.deltas.push({
        tenantId,
        guardId: r.guardId,
        assignmentId,
        siteId: r.siteId,
        ...(state.zone !== before.zone && { zone: state.zone }),
        ...(state.tracking !== before.tracking && { tracking: state.tracking }),
      });
    }
    return { ...out, nextCheckAt: next };
  });
}

export interface PresenceSweepResult extends TrackingChanges {
  checked: number;
  failed: number;
}

/** One sweep: only the shifts that are due, a few at a time in parallel (same shape as patrols). */
export async function processDuePresence(
  appDb: Db,
  index: DueIndex,
  now: Date = new Date(),
  opts: { limit?: number; concurrency?: number } = {},
): Promise<PresenceSweepResult> {
  const out: PresenceSweepResult = { ...emptyChanges(), checked: 0, failed: 0 };
  const queue = await index.due(now, opts.limit ?? 1000);
  const one = async (member: string) => {
    const [tenantId, assignmentId] = member.split(":");
    if (!tenantId || !assignmentId) {
      await index.remove(member);
      return;
    }
    try {
      const r = await checkPresence(appDb, tenantId, assignmentId, now);
      out.checked++;
      out.deltas.push(...r.deltas);
      out.alerts.push(...r.alerts);
      out.resolved.push(...r.resolved);
      if (r.nextCheckAt) await index.add(member, r.nextCheckAt);
      else await index.remove(member);
    } catch {
      out.failed++; // stays in the index: retried next sweep
    }
  };
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, opts.concurrency ?? 8) }, async () => {
    while (next < queue.length) await one(queue[next++]!);
  });
  await Promise.all(lanes);
  return out;
}

/** On worker start: refill the presence due index from the database (Redis may have lost it). */
export async function rebuildPresenceIndex(
  platformDb: Db,
  appDb: Db,
  index: DueIndex,
): Promise<{ tenants: number; members: number }> {
  const all = await platformDb.transaction(async (tx) => {
    const rows = await tx.select({ id: tenants.id }).from(tenants);
    await tx.insert(platformAuditLogs).values({
      id: newId(),
      actorType: "system",
      actorId: null,
      actorName: "worker",
      action: "tracking.index_rebuild",
      data: { tenants: rows.length },
    });
    return rows;
  });
  let members = 0;
  for (const t of all) {
    const rows = await withTenant(appDb, t.id, (tx) =>
      tx
        .select({ id: shiftPresence.assignmentId, at: shiftPresence.nextCheckAt })
        .from(shiftPresence)
        .where(isNotNull(shiftPresence.nextCheckAt)),
    );
    for (const r of rows) {
      await index.add(presenceMember(t.id, r.id), r.at!);
      members++;
    }
  }
  return { tenants: all.length, members };
}
