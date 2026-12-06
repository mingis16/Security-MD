import { InjectQueue, Processor, WorkerHost } from "@nestjs/bullmq";
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type Provider,
} from "@nestjs/common";
import {
  auditSchedulerDay,
  type DueNotice,
  fallbackFor,
  type Outgoing,
  queueGuardPush,
  queueTestMessage,
  runAlertTick,
  tenantSettings,
  tenantsWithAlertWork,
  withTenant,
} from "@guardops/db";
import { JOB_QUEUES, LIVE_SOCKET_KEY, NotifyJob } from "@guardops/shared";
import { Emitter } from "@socket.io/redis-emitter";
import type { Job, Queue } from "bullmq";
import { Redis } from "ioredis";
import { randomUUID } from "node:crypto";
import { loadWorkerEnv } from "../config/env.js";
import { Databases } from "../db/databases.js";
import { Notifier } from "../notify/notifier.js";
import { buildSenders } from "../notify/senders.js";

export const TICK_LOCK_KEY = "guardops:alerts:tick-lock";
const TICK_LOCK_MS = 55_000;
const auditKey = (day: string) => `guardops:alerts:audit:${day}`;

/** The notifier plus its own Redis connection (WhatsApp ids, tick lock, live events). */
export class AlertsRuntime {
  readonly redis: Redis;
  readonly notifier: Notifier;

  constructor(dbs: Databases) {
    const env = loadWorkerEnv();
    this.redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
    const set = buildSenders(env);
    const emitter = new Emitter(this.redis, { key: LIVE_SOCKET_KEY });
    this.notifier = new Notifier(dbs.app, set, this.redis, {
      emit: (rooms, event, data) => emitter.to(rooms).emit(event, data),
    });
    const log = new Logger("Notifier");
    const avail = Object.entries(set.available)
      .map(
        ([c, on]) =>
          `${c}=${on ? (set.consoleChannels.includes(c as never) ? "console" : "on") : "off"}`,
      )
      .join(" ");
    log.log(`message channels: ${avail}`);
    if (env.NODE_ENV === "production" && set.consoleChannels.length)
      log.warn(
        `not set up (left out in production): ${set.consoleChannels.join(", ")} — see RUNBOOK "Alert messages"`,
      );
  }

  close(): void {
    this.redis.disconnect();
  }
}

export const ALERTS_RUNTIME = Symbol("ALERTS_RUNTIME");
export const alertsRuntimeProvider: Provider = {
  provide: ALERTS_RUNTIME,
  inject: [Databases],
  useFactory: (dbs: Databases) => new AlertsRuntime(dbs),
};

/** Lua: delete the lock only if we still hold it. */
const UNLOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

const changed = (notices: DueNotice[]) =>
  notices.map((n) => ({ alertId: n.alertId, siteId: n.siteId, emergency: n.emergency }));

/**
 * The minute scheduler (spec §14): for every company with something due — detect late / absent /
 * missed wellness checks, move each due alert one ladder step, queue the messages (one transaction),
 * then send them. A Redis lock makes sure only one worker runs a tick at a time; the database's
 * unique keys make sure nobody is told twice even if two ever overlap.
 */
@Processor(JOB_QUEUES.alerts, { concurrency: 1 })
export class AlertsProcessor extends WorkerHost {
  private readonly logger = new Logger(AlertsProcessor.name);
  private readonly concurrency = Math.max(1, loadWorkerEnv().WORKER_CONCURRENCY);

  constructor(
    private readonly dbs: Databases,
    @Inject(ALERTS_RUNTIME) private readonly rt: AlertsRuntime,
  ) {
    super();
  }

  async process(job: Job): Promise<unknown> {
    if (job.name !== "tick") {
      this.logger.warn({ name: job.name }, "unknown alerts job");
      return null;
    }
    const token = randomUUID();
    const got = await this.rt.redis.set(TICK_LOCK_KEY, token, "PX", TICK_LOCK_MS, "NX");
    if (got !== "OK") return { skipped: "another worker is running the tick" };
    try {
      return await this.tick(new Date());
    } finally {
      await this.rt.redis.eval(UNLOCK, 1, TICK_LOCK_KEY, token).catch(() => undefined);
    }
  }

  async tick(now: Date) {
    const tenants = await tenantsWithAlertWork(this.dbs.platform, now);
    const day = now.toISOString().slice(0, 10);
    if ((await this.rt.redis.set(auditKey(day), "1", "EX", 2 * 86400, "NX")) === "OK")
      await auditSchedulerDay(this.dbs.platform, day, tenants.length);

    const totals = { tenants: tenants.length, steps: 0, sent: 0, failed: 0, errors: 0 };
    let i = 0;
    const run = async () => {
      while (i < tenants.length) {
        const tenantId = tenants[i++]!;
        try {
          const r = await withTenant(this.dbs.app, tenantId, async (tx) =>
            runAlertTick(
              tx,
              tenantId,
              await tenantSettings(tx, tenantId),
              this.rt.notifier.available,
              now,
            ),
          );
          totals.steps += r.steps;
          this.rt.notifier.alertsChanged(tenantId, changed(r.notices));
          const d = await this.rt.notifier.deliver(tenantId, r.outgoing);
          totals.sent += d.sent;
          totals.failed += d.failed;
        } catch (err) {
          totals.errors++;
          this.logger.error({ tenantId, err: (err as Error).message }, "alert tick failed");
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, tenants.length) }, run));
    if (totals.steps || totals.sent || totals.failed || totals.errors)
      this.logger.log(totals, "alert tick");
    return totals;
  }
}

/**
 * Messages that must not wait for the next minute:
 * - alert_now  — an SOS: its first step runs at once;
 * - guard_push — shift changes, open shifts, "help is coming";
 * - fallback   — WhatsApp said it could not deliver: try the next channel;
 * - test       — "send me a test message".
 */
@Processor(JOB_QUEUES.notify, { concurrency: 4 })
export class NotifyProcessor extends WorkerHost {
  private readonly logger = new Logger(NotifyProcessor.name);

  constructor(
    private readonly dbs: Databases,
    @Inject(ALERTS_RUNTIME) private readonly rt: AlertsRuntime,
  ) {
    super();
  }

  async process(job: Job): Promise<unknown> {
    const parsed = NotifyJob.safeParse(job.data);
    if (!parsed.success) {
      this.logger.warn({ name: job.name }, "bad notify job");
      return null;
    }
    const j = parsed.data;
    const now = new Date();
    const n = this.rt.notifier;
    const key = job.id ?? randomUUID();
    let outgoing: Outgoing[] = [];
    switch (j.type) {
      case "alert_now": {
        const r = await withTenant(this.dbs.app, j.tenantId, async (tx) =>
          runAlertTick(tx, j.tenantId, await tenantSettings(tx, j.tenantId), n.available, now, {
            alertId: j.alertId,
          }),
        );
        n.alertsChanged(j.tenantId, changed(r.notices));
        outgoing = r.outgoing;
        break;
      }
      case "guard_push":
        outgoing = await withTenant(this.dbs.app, j.tenantId, (tx) =>
          queueGuardPush(
            tx,
            j.tenantId,
            { key, userIds: j.userIds, kind: j.kind, data: j.data },
            n.available,
            now,
          ),
        );
        break;
      case "fallback": {
        const f = await withTenant(this.dbs.app, j.tenantId, (tx) =>
          fallbackFor(tx, j.tenantId, j.logId, n.available, now),
        );
        outgoing = f ? [f] : [];
        break;
      }
      case "test":
        outgoing = await withTenant(this.dbs.app, j.tenantId, (tx) =>
          queueTestMessage(tx, j.tenantId, j.userId, key, n.available, now),
        );
        break;
    }
    return n.deliver(j.tenantId, outgoing);
  }
}

@Injectable()
export class AlertsScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(AlertsScheduler.name);

  constructor(
    @InjectQueue(JOB_QUEUES.alerts) private readonly queue: Queue,
    @Inject(ALERTS_RUNTIME) private readonly rt: AlertsRuntime,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      "alerts-tick",
      { every: 60_000 },
      { name: "tick", data: {}, opts: { removeOnComplete: 100, removeOnFail: 500 } },
    );
    this.logger.log("alert scheduler registered (every 60 s)");
  }

  onApplicationShutdown(): void {
    this.rt.close();
  }
}
