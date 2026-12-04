import { Logger, type OnApplicationShutdown } from "@nestjs/common";
import { JOB_QUEUE_PREFIX, JOB_QUEUES, type StaffImportJob } from "@guardops/shared";
import { Queue } from "bullmq";

/** Adds background jobs for the worker (spec §4: BullMQ on Redis). */
export abstract class JobQueue {
  abstract enqueueImport(tenantId: string, importJobId: string): Promise<void>;
}

export class BullJobQueue extends JobQueue implements OnApplicationShutdown {
  private readonly imports: Queue<StaffImportJob>;
  private readonly logger = new Logger("JobQueue");

  constructor(redisUrl: string) {
    super();
    const url = new URL(redisUrl);
    this.imports = new Queue<StaffImportJob>(JOB_QUEUES.imports, {
      prefix: JOB_QUEUE_PREFIX,
      connection: {
        host: url.hostname,
        port: Number(url.port || 6379),
        ...(url.password && { password: decodeURIComponent(url.password) }),
        ...(url.username && { username: decodeURIComponent(url.username) }),
        maxRetriesPerRequest: 1,
        lazyConnect: true,
      },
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

  async onApplicationShutdown(): Promise<void> {
    await this.imports.close();
  }
}

/** Tests: remembers jobs instead of sending them (the test then runs them like the worker would). */
export class MemoryJobQueue extends JobQueue {
  readonly imports: StaffImportJob[] = [];

  async enqueueImport(tenantId: string, importJobId: string): Promise<void> {
    this.imports.push({ tenantId, importJobId });
  }
}
