import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import { sealMissedDays } from "@guardops/db";
import type { Job } from "bullmq";
import { Databases } from "../db/databases.js";
import { HeartbeatJob, QUEUES } from "../queues.js";

/**
 * The system queue:
 * - `heartbeat` (every minute) proves the worker ↔ Redis ↔ BullMQ path end to end and logs queue lag,
 *   the first signal of an overloaded worker.
 * - `integrity-seal` (nightly, Phase 10, D-116) seals yesterday's attendance events and activity logs
 *   for every company (and any day a stopped worker missed).
 */
@Processor(QUEUES.system)
export class HeartbeatProcessor extends WorkerHost {
  private readonly logger = new Logger(HeartbeatProcessor.name);

  constructor(private readonly dbs: Databases) {
    super();
  }

  async process(job: Job): Promise<unknown> {
    if (job.name === "integrity-seal") {
      const runs = await sealMissedDays(this.dbs.platform, new Date());
      const sealed = runs.reduce((n, r) => n + r.sealed, 0);
      this.logger.log({ days: runs.map((r) => r.day), sealed }, "integrity seals");
      return { days: runs.length, sealed };
    }
    const data = HeartbeatJob.parse(job.data);
    const lagMs = Date.now() - Date.parse(data.sentAt);
    this.logger.log({ jobId: job.id, lagMs }, "heartbeat");
    return { lagMs };
  }
}
