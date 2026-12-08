import { Inject, Injectable } from "@nestjs/common";
import { PING_DEAD_KEY } from "@guardops/db";
import { PING_STREAM_KEY } from "@guardops/shared";
import { sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { Principal, RequestCtx } from "../auth/principal.js";
import { REDIS } from "../infra/infra.module.js";
import { PlatformDb } from "../platform/platform-db.service.js";
import { JobQueue } from "../queue/job-queue.js";

const METRIC_TTL_S = 3 * 3600;

const minuteKey = (d: Date) => d.toISOString().slice(0, 16).replace(/[-:T]/g, "");

/**
 * Counts every API response per minute in Redis (all / 5xx) for the health page. Fire-and-forget:
 * a Redis hiccup never slows or fails a request.
 */
export function countResponse(redis: Redis, statusCode: number, now = new Date()): void {
  const k = minuteKey(now);
  const m = redis.multi().incr(`metrics:req:${k}`).expire(`metrics:req:${k}`, METRIC_TTL_S);
  if (statusCode >= 500) m.incr(`metrics:5xx:${k}`).expire(`metrics:5xx:${k}`, METRIC_TTL_S);
  m.exec().catch(() => undefined);
}

/**
 * Platform console → Health (spec §12.4): location uploads per minute, background queues, API errors
 * per minute and message spend this month. Reads across companies through PlatformDb (audited).
 */
@Injectable()
export class PlatformHealthService {
  constructor(
    private readonly db: PlatformDb,
    private readonly queue: JobQueue,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async health(p: Principal, ctx: RequestCtx, minutes = 60) {
    const now = new Date();
    const keys: string[] = [];
    for (let i = minutes - 1; i >= 0; i--)
      keys.push(minuteKey(new Date(now.getTime() - i * 60_000)));

    const db = await this.db.run(
      {
        actor: { type: "platform", id: p.userId, name: null },
        action: "platform.health.view",
        ctx,
      },
      async (tx) => {
        const pings = await tx.execute<{ minute: string; n: number }>(sql`
          SELECT to_char(date_trunc('minute', received_at) AT TIME ZONE 'UTC', 'YYYYMMDDHH24MI') AS minute,
                 count(*)::int AS n
            FROM location_pings
           WHERE time > now() - interval '3 hours'
             AND received_at > now() - (${minutes} * interval '1 minute')
           GROUP BY 1`);
        const spend = await tx.execute<{ channel: string; n: number }>(sql`
          SELECT channel, count(*)::int AS n FROM notifications_log
           WHERE billable AND created_at >= date_trunc('month', now())
           GROUP BY channel ORDER BY channel`);
        const top = await tx.execute<{ id: string; name: string; used: number; quota: number }>(sql`
          SELECT t.id, t.name, count(n.id)::int AS used, t.message_quota_monthly AS quota
            FROM notifications_log n JOIN tenants t ON t.id = n.tenant_id
           WHERE n.billable AND n.created_at >= date_trunc('month', now())
           GROUP BY t.id ORDER BY used DESC LIMIT 10`);
        const failed = await tx.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM notifications_log
           WHERE status = 'failed' AND created_at > now() - interval '24 hours'`);
        return {
          pings: pings.rows,
          spend: spend.rows,
          top: top.rows,
          failed: failed.rows[0]?.n ?? 0,
        };
      },
    );

    const byMinute = new Map(db.pings.map((r) => [r.minute, r.n]));
    let requests: (string | null)[] = [];
    let errors: (string | null)[] = [];
    let stream: { length: number | null; dead: number | null } = { length: null, dead: null };
    let queues: Record<string, unknown> | null;
    try {
      requests = await this.redis.mget(...keys.map((k) => `metrics:req:${k}`));
      errors = await this.redis.mget(...keys.map((k) => `metrics:5xx:${k}`));
      stream = {
        length: await this.redis.xlen(PING_STREAM_KEY).catch(() => null),
        dead: await this.redis.llen(PING_DEAD_KEY).catch(() => null),
      };
    } catch {
      // Redis down: the page still shows the database half.
    }
    try {
      queues = await this.queue.counts();
    } catch {
      queues = null;
    }

    return {
      at: now.toISOString(),
      minutes: keys.map((k, i) => ({
        minute: `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}T${k.slice(8, 10)}:${k.slice(10, 12)}:00Z`,
        locationPings: byMinute.get(k) ?? 0,
        requests: Number(requests[i] ?? 0),
        errors: Number(errors[i] ?? 0),
      })),
      pingStream: stream,
      queues,
      messages: {
        thisMonthByChannel: db.spend,
        topCompanies: db.top,
        failedLast24h: db.failed,
      },
    };
  }
}
