import { Logger, type OnApplicationShutdown } from "@nestjs/common";
import {
  JOB_QUEUE_PREFIX,
  JOB_QUEUES,
  type NotifyJob,
  type PatrolPhotoJob,
  type PatrolWatchJob,
  type ReferencePhotoJob,
  type SelfieStampJob,
  type StaffImportJob,
} from "@guardops/shared";
import { Queue } from "bullmq";

/** Adds background jobs for the worker (spec §4: BullMQ on Redis). */
export abstract class JobQueue {
  abstract enqueueImport(tenantId: string, importJobId: string): Promise<void>;
  abstract enqueueSelfieStamp(tenantId: string, eventId: string): Promise<void>;
  abstract enqueueReferencePhoto(job: ReferencePhotoJob): Promise<void>;
  abstract enqueuePatrolPhoto(job: PatrolPhotoJob): Promise<void>;
  abstract enqueuePatrolWatch(job: PatrolWatchJob): Promise<void>;
  /** Phase 7: messages that must not wait for the minute tick (SOS, guard pushes, fallbacks, tests). */
  abstract enqueueNotify(job: NotifyJob, jobId?: string): Promise<void>;
}

export class BullJobQueue extends JobQueue implements OnApplicationShutdown {
  private readonly imports: Queue<StaffImportJob>;
  private readonly selfies: Queue<SelfieStampJob | ReferencePhotoJob>;
  private readonly patrols: Queue<PatrolWatchJob>;
  private readonly notify: Queue<NotifyJob>;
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
    this.selfies = new Queue<SelfieStampJob | ReferencePhotoJob>(JOB_QUEUES.selfies, {
      prefix: JOB_QUEUE_PREFIX,
      connection,
    });
    this.patrols = new Queue<PatrolWatchJob>(JOB_QUEUES.patrols, {
      prefix: JOB_QUEUE_PREFIX,
      connection,
    });
    this.notify = new Queue<NotifyJob>(JOB_QUEUES.notify, { prefix: JOB_QUEUE_PREFIX, connection });
  }

  async enqueueNotify(job: NotifyJob, jobId?: string): Promise<void> {
    // The job id doubles as the de-duplication key of the messages it writes (retries tell nobody twice).
    await this.notify.add(job.type, job, {
      ...(jobId && { jobId }),
      attempts: 5,
      backoff: { type: "exponential", delay: 3_000 },
      removeOnComplete: 1000,
      removeOnFail: 1000,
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

  async enqueueReferencePhoto(job: ReferencePhotoJob): Promise<void> {
    await this.selfies.add("reference-photo", job, {
      jobId: `ref-${job.photoId}`,
      attempts: 5,
      backoff: { type: "exponential", delay: 10_000 },
      removeOnComplete: 1000,
      removeOnFail: 1000,
    });
  }

  async enqueuePatrolPhoto(job: PatrolPhotoJob): Promise<void> {
    await this.selfies.add("patrol-photo", job, {
      jobId: `patrol-${job.photoId}`,
      attempts: 5,
      backoff: { type: "exponential", delay: 10_000 },
      removeOnComplete: 1000,
      removeOnFail: 1000,
    });
  }

  async enqueuePatrolWatch(job: PatrolWatchJob): Promise<void> {
    await this.patrols.add("watch", job, {
      attempts: 10,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: 1000,
      removeOnFail: 1000,
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.all([
      this.imports.close(),
      this.selfies.close(),
      this.patrols.close(),
      this.notify.close(),
    ]);
  }
}

/** Tests: remembers jobs instead of sending them (the test then runs them like the worker would). */
export class MemoryJobQueue extends JobQueue {
  readonly imports: StaffImportJob[] = [];
  readonly selfies: SelfieStampJob[] = [];
  readonly referencePhotos: ReferencePhotoJob[] = [];

  async enqueueImport(tenantId: string, importJobId: string): Promise<void> {
    this.imports.push({ tenantId, importJobId });
  }

  async enqueueSelfieStamp(tenantId: string, eventId: string): Promise<void> {
    this.selfies.push({ tenantId, eventId });
  }

  async enqueueReferencePhoto(job: ReferencePhotoJob): Promise<void> {
    this.referencePhotos.push(job);
  }

  readonly patrolPhotos: PatrolPhotoJob[] = [];
  readonly patrolWatches: PatrolWatchJob[] = [];

  async enqueuePatrolPhoto(job: PatrolPhotoJob): Promise<void> {
    this.patrolPhotos.push(job);
  }

  async enqueuePatrolWatch(job: PatrolWatchJob): Promise<void> {
    this.patrolWatches.push(job);
  }

  readonly notify: { job: NotifyJob; jobId?: string }[] = [];

  async enqueueNotify(job: NotifyJob, jobId?: string): Promise<void> {
    this.notify.push({ job, jobId });
  }
}
