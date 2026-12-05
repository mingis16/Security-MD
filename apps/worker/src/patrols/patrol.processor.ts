import { InjectQueue, Processor, WorkerHost } from "@nestjs/bullmq";
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from "@nestjs/common";
import {
  type DueIndex,
  type ObjectStore,
  processDuePatrols,
  purgePatrolMedia,
  rebuildPatrolIndex,
  patrolMember,
} from "@guardops/db";
import { JOB_QUEUES, PatrolWatchJob } from "@guardops/shared";
import type { Job, Queue } from "bullmq";
import { OBJECT_STORE } from "../attendance/selfie.processor.js";
import { loadWorkerEnv } from "../config/env.js";
import { Databases } from "../db/databases.js";

const SWEEP_BATCH = 1000;

/** Redis key of the missed-patrol sorted set (namespaced like every key, spec §7). */
export const PATROL_DUE_KEY = "guardops:patrol:due";

/** The Redis commands the index needs (ioredis, via BullMQ's own connection). */
export interface SortedSetClient {
  zadd(key: string, ...args: (string | number)[]): Promise<unknown>;
  zrangebyscore(
    key: string,
    min: string | number,
    max: string | number,
    ...args: (string | number)[]
  ): Promise<string[]>;
  zrem(key: string, ...members: string[]): Promise<unknown>;
}

/**
 * The missed-patrol "due index" in Redis (spec §10.5): member `tenant:assignment`, score = when that
 * shift's current slot becomes missed (ms). The worker only ever reads the overdue end of the set.
 */
export class RedisDueIndex implements DueIndex {
  constructor(
    private readonly redis: SortedSetClient,
    private readonly key = PATROL_DUE_KEY,
  ) {}

  /** Set the time (used after a check, when the next look is later). */
  async add(member: string, at: Date): Promise<void> {
    await this.redis.zadd(this.key, at.getTime(), member);
  }

  /** Bring the time forward only (the API's "watch" jobs): never pushes a pending check later. */
  async watch(member: string, at: Date): Promise<void> {
    await this.redis.zadd(this.key, "LT", at.getTime(), member);
  }

  async due(now: Date, limit: number): Promise<string[]> {
    return this.redis.zrangebyscore(this.key, "-inf", now.getTime(), "LIMIT", 0, limit);
  }

  async remove(member: string): Promise<void> {
    await this.redis.zrem(this.key, member);
  }
}

/**
 * The patrols queue:
 * - "watch"  — the API created or moved a shift's patrol record: put it in the due index.
 * - "sweep"  — every minute: mark closed, unticked slots missed and raise missed-patrol alerts.
 * - "rebuild" — on start: refill the index from the database (Redis may have lost it).
 * - "media-purge" — nightly: delete patrol photos and voice notes older than 90 days (D-055).
 * Concurrency 1: sweeps never overlap (BullMQ also runs one job at a time per scheduler).
 */
@Processor(JOB_QUEUES.patrols, { concurrency: 1 })
export class PatrolProcessor extends WorkerHost {
  private readonly logger = new Logger(PatrolProcessor.name);
  private index: RedisDueIndex | null = null;
  /** Parallel checks per sweep: stays inside the app database pool (WORKER_CONCURRENCY + 2). */
  private readonly concurrency = Math.max(1, loadWorkerEnv().WORKER_CONCURRENCY);

  constructor(
    private readonly dbs: Databases,
    @InjectQueue(JOB_QUEUES.patrols) private readonly queue: Queue,
    @Inject(OBJECT_STORE) private readonly store: ObjectStore | null,
  ) {
    super();
  }

  private async dueIndex(): Promise<RedisDueIndex> {
    // BullMQ 6: the raw Redis connection lives on the Redis backend (ioredis underneath).
    this.index ??= new RedisDueIndex(
      (await this.queue.getBackend().client) as unknown as SortedSetClient,
    );
    return this.index;
  }

  async process(job: Job): Promise<unknown> {
    const index = await this.dueIndex();
    switch (job.name) {
      case "watch": {
        const w = PatrolWatchJob.parse(job.data);
        await index.watch(patrolMember(w.tenantId, w.assignmentId), new Date(w.at));
        return { ok: true };
      }
      case "sweep": {
        // More than one batch overdue (a big company, or the worker was down): keep going for up to
        // 45 s, then let the next minute's sweep carry on.
        const started = Date.now();
        const r: Awaited<ReturnType<typeof processDuePatrols>> = {
          checked: 0,
          missedSlots: 0,
          alerts: [],
          failed: 0,
        };
        for (;;) {
          const b = await processDuePatrols(this.dbs.app, index, new Date(), {
            limit: SWEEP_BATCH,
            concurrency: this.concurrency,
          });
          r.checked += b.checked;
          r.missedSlots += b.missedSlots;
          r.failed += b.failed;
          r.alerts.push(...b.alerts);
          if (b.checked + b.failed < SWEEP_BATCH || Date.now() - started > 45_000) break;
        }
        for (const a of r.alerts) {
          // STUB: real push to the site's managers arrives with the alert ladder in Phase 7. The
          // alert row is already stored and shows in the admin app.
          this.logger.warn(
            { tenantId: a.tenantId, guardId: a.guardId, siteId: a.siteId, streak: a.streak },
            "STUB push: missed patrols",
          );
        }
        if (r.checked || r.failed)
          this.logger.log({ ...r, alerts: r.alerts.length }, "patrol sweep");
        return { ...r, alerts: r.alerts.length };
      }
      case "rebuild": {
        const r = await rebuildPatrolIndex(this.dbs.platform, this.dbs.app, index);
        this.logger.log(r, "patrol due index rebuilt");
        return r;
      }
      case "media-purge": {
        if (!this.store) {
          this.logger.warn("Object storage is not set up; patrol media clean-up skipped");
          return null;
        }
        const r = await purgePatrolMedia(this.dbs.platform, this.dbs.app, this.store);
        if (r.failedTenants.length)
          this.logger.error(
            { failedTenants: r.failedTenants },
            "patrol media clean-up failed for some companies",
          );
        this.logger.log(r, "patrol media clean-up done");
        return r;
      }
      default:
        this.logger.warn({ name: job.name }, "unknown patrol job");
        return null;
    }
  }
}

@Injectable()
export class PatrolScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(PatrolScheduler.name);

  constructor(@InjectQueue(JOB_QUEUES.patrols) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      "patrol-sweep",
      { every: 60_000 },
      { name: "sweep", data: {}, opts: { removeOnComplete: 100, removeOnFail: 500 } },
    );
    await this.queue.upsertJobScheduler(
      "patrol-media-purge",
      { pattern: "15 3 * * *", tz: "UTC" },
      { name: "media-purge", data: {}, opts: { removeOnComplete: 30, removeOnFail: 100 } },
    );
    // One rebuild per start-up wave (same id within a minute = one job even with many replicas).
    await this.queue.add(
      "rebuild",
      {},
      {
        jobId: `rebuild-${Math.floor(Date.now() / 60_000)}`,
        removeOnComplete: 20,
        removeOnFail: 50,
      },
    );
    this.logger.log("patrol sweep (every 60 s), media clean-up and index rebuild registered");
  }
}
