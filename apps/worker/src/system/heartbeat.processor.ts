import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import type { Job } from "bullmq";
import { HeartbeatJob, QUEUES } from "../queues.js";

/**
 * Example processor proving the worker ↔ Redis ↔ BullMQ path end to end. Runs every minute
 * (scheduled in SystemScheduler) and logs queue lag, which is the first signal of an overloaded worker.
 */
@Processor(QUEUES.system)
export class HeartbeatProcessor extends WorkerHost {
  private readonly logger = new Logger(HeartbeatProcessor.name);

  async process(job: Job): Promise<{ lagMs: number }> {
    const data = HeartbeatJob.parse(job.data);
    const lagMs = Date.now() - Date.parse(data.sentAt);
    this.logger.log({ jobId: job.id, lagMs }, "heartbeat");
    return { lagMs };
  }
}
