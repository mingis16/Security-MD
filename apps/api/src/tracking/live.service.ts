import { Inject, Injectable } from "@nestjs/common";
import { schema, type Tx } from "@guardops/db";
import {
  addDays,
  completionPercent,
  liveHashKey,
  type LiveDelta,
  type LiveGuard,
  livePin,
  type LiveRoute,
  type LiveSnapshot,
  type LiveSummary,
  localDateOf,
  type Position,
  SOS_PIN_MS,
  STARTING_MS,
  TenantSettings,
  type TodayPage,
  type TodayQuery,
  type TodayRow,
  type TrackingState,
  type UiStatus,
  type ZoneState,
  zonedToUtc,
} from "@guardops/shared";
import {
  and,
  asc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { Redis } from "ioredis";
import type { TenantPrincipal } from "../auth/principal.js";
import { AppProblem } from "../common/problem.filter.js";
import { SiteScope } from "../tenancy/site-scope.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { LIVE_REDIS } from "./live-redis.js";

const asg = schema.shiftAssignments;
const sh = schema.shifts;
const sp = schema.shiftPresence;
const ps = schema.patrolStatus;
const INACTIVE = ["cancelled", "replaced", "on_leave"] as const;
const TODAY_PAGE = 50;
/** A shift route is drawn with at most this many points (thinned evenly). */
const ROUTE_MAX_POINTS = 2000;

interface ShiftRow {
  assignmentId: string;
  guardId: string;
  guardName: string;
  siteId: string;
  siteName: string;
  clientId: string | null;
  postName: string | null;
  startAt: Date;
  endAt: Date;
  assignmentStatus: string;
  lateMinutes: number | null;
  siteAccuracyM: number | null;
  clockedInAt: Date | null;
  clockedOutAt: Date | null;
  zone: string | null;
  tracking: string | null;
  lastPingAt: Date | null;
  lastPoint: { coordinates: Position } | null;
  lastAccuracyM: number | null;
  lastBattery: number | null;
  lastSpeed: number | null;
  patrolDone: number | null;
  patrolExpected: number | null;
  patrolMissed: number | null;
}

/**
 * What the admin app shows live (spec §12.2, §15): the map's first load, the Home numbers, one shift's
 * route, and the Today list. Reads one summary row per shift (shift_presence, patrol_status) and the
 * latest positions from Redis — never the raw points, except for one shift's route.
 */
@Injectable()
export class LiveService {
  constructor(
    @Inject(LIVE_REDIS) private readonly redis: Redis,
    private readonly tenantDb: TenantDb,
    private readonly scope: SiteScope,
  ) {}

  private async company(tx: Tx) {
    const [t] = await tx
      .select({ settings: schema.tenants.settings, timezone: schema.tenants.timezone })
      .from(schema.tenants);
    if (!t) throw new AppProblem("NOT_FOUND");
    return { settings: TenantSettings.parse(t.settings ?? {}), timezone: t.timezone };
  }

  private shiftColumns() {
    return {
      assignmentId: asg.id,
      guardId: asg.guardId,
      guardName: schema.users.fullName,
      siteId: sh.siteId,
      siteName: schema.sites.name,
      clientId: schema.sites.clientId,
      postName: schema.posts.name,
      startAt: asg.startAt,
      endAt: asg.endAt,
      assignmentStatus: asg.status,
      lateMinutes: asg.lateMinutes,
      siteAccuracyM: schema.sites.accuracyThresholdM,
      clockedInAt: sp.clockedInAt,
      clockedOutAt: sp.clockedOutAt,
      zone: sp.zone,
      tracking: sp.tracking,
      lastPingAt: sp.lastPingAt,
      lastPoint: sql<{ coordinates: Position } | null>`ST_AsGeoJSON(${sp.lastPoint}, 7)::json`,
      lastAccuracyM: sp.lastAccuracyM,
      lastBattery: sp.lastBattery,
      lastSpeed: sp.lastSpeed,
      patrolDone: ps.completedCount,
      patrolExpected: ps.expectedCount,
      patrolMissed: ps.missedCount,
    };
  }

  private shiftQuery(tx: Tx) {
    return tx
      .select(this.shiftColumns())
      .from(asg)
      .innerJoin(sh, eq(sh.id, asg.shiftId))
      .innerJoin(schema.sites, eq(schema.sites.id, sh.siteId))
      .innerJoin(schema.users, eq(schema.users.id, asg.guardId))
      .leftJoin(schema.posts, eq(schema.posts.id, sh.postId))
      .leftJoin(sp, eq(sp.assignmentId, asg.id))
      .leftJoin(ps, eq(ps.assignmentId, asg.id));
  }

  /** Latest SOS per guard in the last hour (keeps the pin red, spec §12.2). */
  private async recentSos(tx: Tx, guardIds: string[], now: Date): Promise<Map<string, Date>> {
    if (!guardIds.length) return new Map();
    const rows = await tx
      .select({
        guardId: schema.attendanceEvents.guardId,
        at: sql<Date>`max(${schema.attendanceEvents.trustedTime})`,
      })
      .from(schema.attendanceEvents)
      .where(
        and(
          eq(schema.attendanceEvents.type, "SOS"),
          inArray(schema.attendanceEvents.guardId, guardIds),
          gte(schema.attendanceEvents.trustedTime, new Date(now.getTime() - SOS_PIN_MS)),
        ),
      )
      .groupBy(schema.attendanceEvents.guardId);
    return new Map(rows.map((r) => [r.guardId, new Date(r.at)]));
  }

  private async latest(tenantId: string): Promise<Map<string, LiveDelta>> {
    try {
      const all = await this.redis.hgetall(liveHashKey(tenantId));
      const out = new Map<string, LiveDelta>();
      for (const [guardId, json] of Object.entries(all)) {
        try {
          out.set(guardId, JSON.parse(json) as LiveDelta);
        } catch {
          /* ignore a damaged entry */
        }
      }
      return out;
    } catch {
      return new Map(); // Redis down: the database's last point is used instead.
    }
  }

  private toLive(
    r: ShiftRow,
    latest: Map<string, LiveDelta>,
    sos: Map<string, Date>,
    accuracyThresholdM: number,
  ): LiveGuard {
    const cached = latest.get(r.guardId);
    const fromCache = cached?.assignmentId === r.assignmentId ? cached.position : undefined;
    const position =
      fromCache ??
      (r.lastPoint && r.lastPingAt
        ? {
            lat: r.lastPoint.coordinates[1],
            lon: r.lastPoint.coordinates[0],
            accuracyM: r.lastAccuracyM ?? 0,
            at: r.lastPingAt.toISOString(),
            battery: r.lastBattery,
            speed: r.lastSpeed,
          }
        : null);
    return {
      guardId: r.guardId,
      guardName: r.guardName,
      assignmentId: r.assignmentId,
      siteId: r.siteId,
      siteName: r.siteName,
      clientId: r.clientId,
      startAt: r.startAt.toISOString(),
      endAt: r.endAt.toISOString(),
      clockedInAt: r.clockedInAt?.toISOString() ?? null,
      clockedOutAt: r.clockedOutAt?.toISOString() ?? null,
      position,
      zone: (r.zone as ZoneState | null) ?? null,
      tracking: (r.tracking as TrackingState | null) ?? null,
      sosAt: sos.get(r.guardId)?.toISOString() ?? null,
      accuracyThresholdM: r.siteAccuracyM ?? accuracyThresholdM,
    };
  }

  private pinOf(g: LiveGuard, now: Date) {
    return livePin({
      now,
      startAt: new Date(g.startAt),
      endAt: new Date(g.endAt),
      clockedInAt: g.clockedInAt ? new Date(g.clockedInAt) : null,
      clockedOutAt: g.clockedOutAt ? new Date(g.clockedOutAt) : null,
      zone: g.zone,
      tracking: g.tracking,
      accuracyM: g.position?.accuracyM ?? null,
      accuracyThresholdM: g.accuracyThresholdM,
      sosAt: g.sosAt ? new Date(g.sosAt) : null,
    });
  }

  /**
   * The map's first load: everyone on duty now, plus shifts starting within 30 minutes or late (not
   * clocked in, not over). Later changes come over the WebSocket.
   */
  async snapshot(p: TenantPrincipal): Promise<LiveSnapshot> {
    const now = new Date();
    const latest = await this.latest(p.tenantId);
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const { settings } = await this.company(tx);
      const ids = await this.scope.siteIds(tx, p);
      const rows = (await this.shiftQuery(tx).where(
        and(
          notInArray(asg.status, [...INACTIVE]),
          this.scope.siteCondition(sh.siteId, ids),
          or(
            and(isNull(sp.clockedOutAt), sql`${sp.clockedInAt} IS NOT NULL`),
            and(
              lt(asg.startAt, new Date(now.getTime() + STARTING_MS)),
              gt(asg.endAt, now),
              isNull(sp.clockedInAt),
            ),
          ),
        ),
      )) as ShiftRow[];
      const sos = await this.recentSos(
        tx,
        rows.map((r) => r.guardId),
        now,
      );
      const sites = await tx
        .select({
          id: schema.sites.id,
          name: schema.sites.name,
          clientId: schema.sites.clientId,
          center: sql<{ coordinates: Position }>`ST_AsGeoJSON(${schema.sites.center}, 7)::json`,
        })
        .from(schema.sites)
        .where(and(isNull(schema.sites.deletedAt), this.scope.siteCondition(schema.sites.id, ids)))
        .orderBy(asc(schema.sites.name));
      return {
        serverTime: now.toISOString(),
        guards: rows.map((r) =>
          this.toLive(r, latest, sos, settings.verification.accuracyThresholdM),
        ),
        sites: sites.map((s) => ({ ...s, center: s.center.coordinates })),
      };
    });
  }

  /** Numbers for the admin Home and the Live page header. */
  async summary(p: TenantPrincipal): Promise<LiveSummary> {
    const snap = await this.snapshot(p);
    const now = new Date(snap.serverTime);
    const pins = snap.guards.map((g) => ({ g, pin: this.pinOf(g, now) }));
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const { timezone } = await this.company(tx);
      const ids = await this.scope.siteIds(tx, p);
      const day = localDateOf(now, timezone);
      const from = zonedToUtc(day, "00:00", timezone);
      const to = zonedToUtc(addDays(day, 1), "00:00", timezone);
      const [counts] = await tx
        .select({
          expected: sql<number>`count(*)::int`,
          absent: sql<number>`count(*) FILTER (WHERE ${asg.status} = 'no_show')::int`,
          done: sql<number>`coalesce(sum(${ps.completedCount}), 0)::int`,
          missed: sql<number>`coalesce(sum(${ps.missedCount}), 0)::int`,
        })
        .from(asg)
        .innerJoin(sh, eq(sh.id, asg.shiftId))
        .leftJoin(ps, eq(ps.assignmentId, asg.id))
        .where(
          and(
            notInArray(asg.status, [...INACTIVE]),
            gte(asg.startAt, from),
            lt(asg.startAt, to),
            this.scope.siteCondition(sh.siteId, ids),
          ),
        );
      const [open] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.alerts)
        .where(
          and(
            isNull(schema.alerts.resolvedAt),
            this.scope.siteCondition(schema.alerts.siteId, ids),
          ),
        );
      // Patrol % so far today: done ÷ (done + missed) — rounds still open don't count against anyone.
      const done = counts?.done ?? 0;
      return {
        serverTime: snap.serverTime,
        onDuty: pins.filter(({ g }) => g.clockedInAt && !g.clockedOutAt).length,
        late: pins.filter(({ pin }) => pin.reason === "late").length,
        absent: counts?.absent ?? 0,
        leftSite: pins.filter(({ pin }) => pin.reason === "left_site").length,
        trackingLost: pins.filter(({ pin }) => pin.reason === "tracking_lost").length,
        expectedToday: counts?.expected ?? 0,
        patrolPercent: completionPercent(done, done + (counts?.missed ?? 0)),
        openAlerts: open?.n ?? 0,
      };
    });
  }

  /** One shift's route and timeline (map: click a guard). */
  async route(p: TenantPrincipal, assignmentId: string): Promise<LiveRoute> {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [a] = await tx
        .select({ siteId: sh.siteId })
        .from(asg)
        .innerJoin(sh, eq(sh.id, asg.shiftId))
        .where(eq(asg.id, assignmentId));
      if (!a) throw new AppProblem("NOT_FOUND");
      await this.scope.assertSite(tx, p, a.siteId);
      const lp = schema.locationPings;
      const [n] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(lp)
        .where(and(eq(lp.assignmentId, assignmentId), eq(lp.isMock, false)));
      const every = Math.max(1, Math.ceil((n?.n ?? 0) / ROUTE_MAX_POINTS));
      const points = await tx.execute<{
        lat: number;
        lon: number;
        at: Date;
        accuracy_m: number;
      }>(sql`
        SELECT ST_Y(point) AS lat, ST_X(point) AS lon, time AS at, accuracy_m FROM (
          SELECT point, time, accuracy_m, row_number() OVER (ORDER BY time) AS rn
          FROM location_pings
          WHERE assignment_id = ${assignmentId} AND NOT is_mock
        ) x WHERE (rn - 1) % ${every} = 0 ORDER BY time`);
      const clocks = await tx
        .select({ type: schema.attendanceEvents.type, at: schema.attendanceEvents.trustedTime })
        .from(schema.attendanceEvents)
        .where(
          and(
            eq(schema.attendanceEvents.assignmentId, assignmentId),
            notInArray(schema.attendanceEvents.decision, ["rejected"]),
          ),
        );
      const presence = await tx
        .select({ type: schema.presenceEvents.type, at: schema.presenceEvents.at })
        .from(schema.presenceEvents)
        .where(eq(schema.presenceEvents.assignmentId, assignmentId));
      const ticks = await tx
        .select({ at: schema.patrolLogs.time })
        .from(schema.patrolLogs)
        .where(
          and(
            eq(schema.patrolLogs.assignmentId, assignmentId),
            notInArray(schema.patrolLogs.decision, ["rejected"]),
          ),
        );
      const events = [
        ...clocks.map((c) => ({ type: c.type, at: c.at })),
        ...presence.map((e) => ({ type: e.type, at: e.at })),
        ...ticks.map((t) => ({ type: "PATROL", at: t.at })),
      ]
        .sort((x, y) => x.at.getTime() - y.at.getTime())
        .map((e) => ({ type: e.type, at: e.at.toISOString() }));
      return {
        assignmentId,
        points: points.rows.map((r) => ({
          lat: Number(r.lat),
          lon: Number(r.lon),
          at: new Date(r.at).toISOString(),
          accuracyM: Number(r.accuracy_m),
        })),
        events,
      };
    });
  }

  /**
   * Today (spec §12.2): every shift of the company's day, its live status and patrol %. Filtered by
   * colour, site and name; 50 per page. The colour is worked out per row with the shared `livePin`.
   */
  async today(p: TenantPrincipal, q: TodayQuery): Promise<TodayPage> {
    const now = new Date();
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const { settings, timezone } = await this.company(tx);
      const ids = await this.scope.siteIds(tx, p);
      const day = q.day ?? localDateOf(now, timezone);
      const from = zonedToUtc(day, "00:00", timezone);
      const to = zonedToUtc(addDays(day, 1), "00:00", timezone);
      const rows = (await this.shiftQuery(tx)
        .where(
          and(
            notInArray(asg.status, ["cancelled", "replaced"]),
            lt(asg.startAt, to),
            gt(asg.endAt, from),
            this.scope.siteCondition(sh.siteId, ids),
            q.siteId ? eq(sh.siteId, q.siteId) : undefined,
            q.q ? ilike(schema.users.fullName, `%${q.q.replace(/[%_\\]/g, "\\$&")}%`) : undefined,
          ),
        )
        .orderBy(asc(asg.startAt), asc(schema.users.fullName))) as ShiftRow[];
      const sos = await this.recentSos(
        tx,
        rows.map((r) => r.guardId),
        now,
      );
      const all: TodayRow[] = rows.map((r) => {
        const g = this.toLive(r, new Map(), sos, settings.verification.accuracyThresholdM);
        const pin =
          r.assignmentStatus === "on_leave"
            ? { status: "idle" as const, reason: "off_duty" as const }
            : this.pinOf(g, now);
        return {
          assignmentId: r.assignmentId,
          guardId: r.guardId,
          guardName: r.guardName,
          siteId: r.siteId,
          siteName: r.siteName,
          postName: r.postName,
          startAt: g.startAt,
          endAt: g.endAt,
          assignmentStatus: r.assignmentStatus,
          clockedInAt: g.clockedInAt,
          clockedOutAt: g.clockedOutAt,
          lateMinutes: r.lateMinutes,
          zone: g.zone,
          tracking: g.tracking,
          lastSeenAt: r.lastPingAt?.toISOString() ?? null,
          battery: r.lastBattery,
          status: pin.status,
          reason: pin.reason,
          patrol:
            r.patrolExpected !== null
              ? {
                  done: r.patrolDone ?? 0,
                  expected: r.patrolExpected,
                  percent: completionPercent(r.patrolDone ?? 0, r.patrolExpected),
                }
              : null,
        };
      });
      const counts: Record<UiStatus, number> = { ok: 0, warn: 0, danger: 0, idle: 0 };
      for (const r of all) counts[r.status]++;
      const filtered = q.status ? all.filter((r) => r.status === q.status) : all;
      // Problems first, then by start time.
      const rank: Record<UiStatus, number> = { danger: 0, warn: 1, ok: 2, idle: 3 };
      filtered.sort(
        (a, b) => rank[a.status] - rank[b.status] || a.startAt.localeCompare(b.startAt),
      );
      return {
        day,
        items: filtered.slice((q.page - 1) * TODAY_PAGE, q.page * TODAY_PAGE),
        total: filtered.length,
        pageSize: TODAY_PAGE,
        counts,
      };
    });
  }
}
