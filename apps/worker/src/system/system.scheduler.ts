import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger, type OnApplicationBootstrap } from "@nestjs/common";
import type { Queue } from "bullmq";
import { QUEUES } from "../queues.js";

/**
 * Registers repeatable jobs. BullMQ job schedulers are idempotent by id, so N worker replicas
 * registering the same scheduler still produce one job per tick (spec §14: restart-safe).
 */
@Injectable()
export class SystemScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(SystemScheduler.name);

  constructor(@InjectQueue(QUEUES.system) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      "heartbeat",
      { every: 60_000 },
      {
        name: "heartbeat",
        data: { sentAt: new Date().toISOString() },
        opts: { removeOnComplete: 100, removeOnFail: 500 },
      },
    );
    // Nightly seals (D-116) at 01:30 UTC, after the day's last writes have committed.
    await this.queue.upsertJobScheduler(
      "integrity-seal",
      { pattern: "30 1 * * *", tz: "UTC" },
      {
        name: "integrity-seal",
        data: {},
        opts: { removeOnComplete: 30, removeOnFail: 100, attempts: 3 },
      },
    );
    this.logger.log("heartbeat (every 60 s) and integrity seal (01:30 UTC) scheduled");
  }
}
