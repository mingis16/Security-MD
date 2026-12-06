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
  type LiveEmitter,
  LivePublisher,
  PingConsumer,
  type PipelineRedis,
  processDuePresence,
  rebuildPresenceIndex,
  type TrackingAlert,
} from "@guardops/db";
import { JOB_QUEUES, LIVE_SOCKET_KEY, PRESENCE_DUE_KEY } from "@guardops/shared";
import { Emitter } from "@socket.io/redis-emitter";
import type { Job, Queue } from "bullmq";
import { Redis } from "ioredis";
import { hostname } from "node:os";
import { loadWorkerEnv } from "../config/env.js";
import { Databases } from "../db/databases.js";
import { RedisDueIndex, type SortedSetClient } from "../patrols/patrol.processor.js";

/**
 * The live pipeline's Redis side, shared by the point consumer and the presence sweep: one normal
 * connection (latest positions, due index, Socket.IO emitter) and one for the consumer's blocking read.
 */
export class LivePipeline {
  readonly redis: Redis;
  readonly reader: Redis;
  readonly index: RedisDueIndex;
  readonly publisher: LivePublisher;

  constructor(url: string) {
    this.redis = new Redis(url, { maxRetriesPerRequest: null });
    this.reader = new Redis(url, { maxRetriesPerRequest: null });
    this.index = new RedisDueIndex(this.redis as unknown as SortedSetClient, PRESENCE_DUE_KEY);
    // Same key as the API's Socket.IO Redis adapter, so these reach browsers on every API replica.
    const emitter = new Emitter(this.redis, { key: LIVE_SOCKET_KEY });
    const live: LiveEmitter = { emit: (rooms, event, data) => emitter.to(rooms).emit(event, data) };
    this.publisher = new LivePublisher(this.redis as unknown as PipelineRedis, live, this.index);
  }

  close(): void {
    this.reader.disconnect();
    this.redis.disconnect();
  }
}

export const LIVE_PIPELINE = Symbol("LIVE_PIPELINE");

export const livePipelineProvider: Provider = {
  provide: LIVE_PIPELINE,
  useFactory: () => new LivePipeline(loadWorkerEnv().REDIS_URL),
};

/** STUB: real pushes to managers arrive with the alert ladder in Phase 7; the alert row is stored. */
export function logStubPushes(logger: Logger, alerts: readonly TrackingAlert[]): void {
  for (const a of alerts)
    logger.warn(
      { tenantId: a.tenantId, kind: a.kind, guardId: a.guardId, siteId: a.siteId },
      `STUB push: ${a.kind}`,
    );
}

/**
 * Reads accepted location batches from the Redis Stream for as long as the worker runs (spec §15),
 * and sends held map updates once a second. Several workers can run this side by side.
 */
@Injectable()
export class PingIngestService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger("PingIngest");
  private consumer: PingConsumer | null = null;
  private running = false;
  private loop: Promise<void> | null = null;
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly dbs: Databases,
    @Inject(LIVE_PIPELINE) private readonly pipe: LivePipeline,
  ) {}

  onApplicationBootstrap(): void {
    const consumer = new PingConsumer(
      this.dbs.app,
      this.pipe.reader as unknown as PipelineRedis,
      this.pipe.redis as unknown as PipelineRedis,
      this.pipe.publisher,
      {
        consumer: `${hostname()}-${process.pid}`,
        onError: (err, what) => this.logger.warn({ err: err.message }, `live pipeline: ${what}`),
        onChanges: (c) => logStubPushes(this.logger, c.alerts),
      },
    );
    this.consumer = consumer;
    this.running = true;
    this.loop = this.run(consumer);
    this.timers.push(
      setInterval(() => this.pipe.publisher.flush(), 1000),
      setInterval(() => {
        const s = consumer.stats;
        if (s.batches || s.failed || s.dead) this.logger.log({ ...s }, "location batches");
        Object.assign(s, { batches: 0, stored: 0, failed: 0, dead: 0, maxLagMs: 0 });
      }, 60_000),
    );
    for (const t of this.timers) t.unref();
  }

  private async run(c: PingConsumer): Promise<void> {
    let lastClaim = 0;
    let groupReady = false;
    while (this.running) {
      try {
        if (!groupReady) {
          await c.ensureGroup();
          groupReady = true;
        }
        if (Date.now() - lastClaim > 30_000) {
          lastClaim = Date.now();
          await c.claimStale();
        }
        await c.readNew();
      } catch (err) {
        if (!this.running) break;
        this.logger.error({ err: (err as Error).message }, "location stream read failed");
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  async onApplicationShutdown(): Promise<void> {
    this.running = false;
    for (const t of this.timers) clearInterval(t);
    // Closing the connections ends the blocking read; unacknowledged batches are read again later.
    this.pipe.close();
    await this.loop;
  }
}

const SWEEP_BATCH = 1000;

/**
 * The tracking queue:
 * - "sweep"   — every 30 s: grace over with no new points ⇒ left site; silence ⇒ tracking lost;
 *               random presence checks come due or are missed. Only due shifts are read (sorted set).
 * - "rebuild" — on start: refill the presence due index from the database.
 */
@Processor(JOB_QUEUES.tracking, { concurrency: 1 })
export class TrackingProcessor extends WorkerHost {
  private readonly logger = new Logger(TrackingProcessor.name);
  private readonly concurrency = Math.max(1, loadWorkerEnv().WORKER_CONCURRENCY);

  constructor(
    private readonly dbs: Databases,
    @Inject(LIVE_PIPELINE) private readonly pipe: LivePipeline,
  ) {
    super();
  }

  async process(job: Job): Promise<unknown> {
    switch (job.name) {
      case "sweep": {
        const started = Date.now();
        let checked = 0;
        let failed = 0;
        let alerts = 0;
        for (;;) {
          const r = await processDuePresence(this.dbs.app, this.pipe.index, new Date(), {
            limit: SWEEP_BATCH,
            concurrency: this.concurrency,
          });
          await this.pipe.publisher.publish(r, Date.now(), (err, what) =>
            this.logger.warn({ err: err.message }, `presence sweep: ${what}`),
          );
          logStubPushes(this.logger, r.alerts);
          checked += r.checked;
          failed += r.failed;
          alerts += r.alerts.length;
          if (r.checked + r.failed < SWEEP_BATCH || Date.now() - started > 20_000) break;
        }
        if (checked || failed) this.logger.log({ checked, failed, alerts }, "presence sweep");
        return { checked, failed, alerts };
      }
      case "rebuild": {
        const r = await rebuildPresenceIndex(this.dbs.platform, this.dbs.app, this.pipe.index);
        this.logger.log(r, "presence due index rebuilt");
        return r;
      }
      default:
        this.logger.warn({ name: job.name }, "unknown tracking job");
        return null;
    }
  }
}

@Injectable()
export class TrackingScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(TrackingScheduler.name);

  constructor(@InjectQueue(JOB_QUEUES.tracking) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      "presence-sweep",
      { every: 30_000 },
      { name: "sweep", data: {}, opts: { removeOnComplete: 100, removeOnFail: 500 } },
    );
    await this.queue.add(
      "rebuild",
      {},
      {
        jobId: `rebuild-${Math.floor(Date.now() / 60_000)}`,
        removeOnComplete: 20,
        removeOnFail: 50,
      },
    );
    this.logger.log("presence sweep (every 30 s) and index rebuild registered");
  }
}
