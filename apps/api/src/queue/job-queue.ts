import { Logger, type OnApplicationShutdown } from "@nestjs/common";
import {
  JOB_QUEUE_PREFIX,
  JOB_QUEUES,
  type SelfieStampJob,
  type StaffImportJob,
} from "@guardops/shared";
import { Queue } from "bullmq";

/** Adds background jobs for the worker (spec §4: BullMQ on Redis). */
export abstract class JobQueue {
  abstract enqueueImport(tenantId: string, importJobId: string): Promise<void>;
  abstract enqueueSelfieStamp(tenantId: string, eventId: string): Promise<void>;
}

export class BullJobQueue extends JobQueue implements OnApplicationShutdown {
  private readonly imports: Queue<StaffImportJob>;
  private readonly selfies: Queue<SelfieStampJob>;
  private readonly logger = new Logger("JobQueue");

  constructor(redisUrl: string) {
    super();
    const url = new URL(redisUrl);
    const connection = {
      host: url.hostname,
      port: Number(url.port || 6379),
      ...(url.password && { password: decodeURIComponent(url.password) }),
      ...(url.username && { username: decodeURIComponent(url.username) }),
      maxRetriesPerRequest: 1,
      lazyConnect: true,
    };
    this.imports = new Queue<StaffImportJob>(JOB_QUEUES.imports, {
      prefix: JOB_QUEUE_PREFIX,
      connection,
    });
    this.selfies = new Queue<SelfieStampJob>(JOB_QUEUES.selfies, {
      prefix: JOB_QUEUE_PREFIX,
      connection,
    });
  }

  async enqueueImport(tenantId: string, importJobId: string): Promise<void> {
    // jobId = the import id, so pressing Run twice can never queue it twice.
    await this.imports.add(
      "staff-import",
      { tenantId, importJobId },
      {
        jobId: importJobId,
        attempts: 3,
        backoff: { type: "exponential", delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    );
    this.logger.log({ tenantId, importJobId }, "staff import queued");
  }

  async enqueueSelfieStamp(tenantId: string, eventId: string): Promise<void> {
    await this.selfies.add(
      "selfie-stamp",
      { tenantId, eventId },
      {
        jobId: eventId,
        attempts: 5,
        backoff: { type: "exponential", delay: 10_000 },
        removeOnComplete: 1000,
        removeOnFail: 1000,
      },
    );
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.all([this.imports.close(), this.selfies.close()]);
  }
}

/** Tests: remembers jobs instead of sending them (the test then runs them like the worker would). */
export class MemoryJobQueue extends JobQueue {
  readonly imports: StaffImportJob[] = [];
  readonly selfies: SelfieStampJob[] = [];

  async enqueueImport(tenantId: string, importJobId: string): Promise<void> {
    this.imports.push({ tenantId, importJobId });
  }

  async enqueueSelfieStamp(tenantId: string, eventId: string): Promise<void> {
    this.selfies.push({ tenantId, eventId });
  }
}
