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
    this.logger.log("heartbeat scheduler registered (every 60 s)");
  }
}
