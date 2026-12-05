import { InjectQueue, Processor, WorkerHost } from "@nestjs/bullmq";
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from "@nestjs/common";
import {
  type ObjectStore,
  processPatrolPhoto,
  processReferencePhoto,
  purgeLeftGuardPhotos,
  purgeOldSelfies,
  type PurgeResult,
  S3ObjectStore,
  stampSelfie,
  type ReferenceOutcome,
  type StampOutcome,
} from "@guardops/db";
import { JOB_QUEUES, PatrolPhotoJob, ReferencePhotoJob, SelfieStampJob } from "@guardops/shared";
import type { Job, Queue } from "bullmq";
import { loadWorkerEnv } from "../config/env.js";
import { Databases } from "../db/databases.js";

export const SELFIE_PURGE_QUEUE = "selfie-purge";
export const OBJECT_STORE = Symbol("OBJECT_STORE");

/** null when S3 isn't configured: selfie jobs then fail loudly and retry once storage is set up. */
export const ObjectStoreProvider = {
  provide: OBJECT_STORE,
  useFactory: (): ObjectStore | null => {
    const env = loadWorkerEnv();
    if (!env.S3_ENDPOINT || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) return null;
    return new S3ObjectStore({
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
    });
  },
};

/**
 * Stamps each clock-in selfie (watermark + no EXIF) shortly after the event is stored (spec §9.4);
 * also cleans registered face photos (Phase 4) and patrol photos (Phase 5).
 */
@Processor(JOB_QUEUES.selfies, { concurrency: 4 })
export class SelfieStampProcessor extends WorkerHost {
  private readonly logger = new Logger(SelfieStampProcessor.name);

  constructor(
    private readonly dbs: Databases,
    @Inject(OBJECT_STORE) private readonly store: ObjectStore | null,
  ) {
    super();
  }

  async process(job: Job): Promise<StampOutcome | ReferenceOutcome> {
    if (!this.store) throw new Error("Object storage is not set up (S3_ENDPOINT); will retry");
    if (job.name === "reference-photo") {
      const ref = ReferencePhotoJob.parse(job.data);
      const r = await processReferencePhoto(this.store, ref);
      if (r === "missing" || r === "mismatch")
        this.logger.warn({ ...ref, outcome: r }, "registered photo could not be saved");
      return r;
    }
    if (job.name === "patrol-photo") {
      // A photo taken after a patrol (Phase 5): shrunk, EXIF removed, raw upload deleted.
      const ph = PatrolPhotoJob.parse(job.data);
      const r = await processPatrolPhoto(this.store, ph);
      if (r === "missing" || r === "mismatch")
        this.logger.warn({ ...ph, outcome: r }, "patrol photo could not be saved");
      return r;
    }
    const data = SelfieStampJob.parse(job.data);
    const outcome = await stampSelfie(this.dbs.app, this.store, data);
    if (outcome === "missing" || outcome === "mismatch")
      this.logger.warn({ ...data, outcome }, "selfie could not be stamped");
    return outcome;
  }
}

/** Nightly: deletes selfies older than each company's retention (default 90 days, D-031). */
@Processor(SELFIE_PURGE_QUEUE)
export class SelfiePurgeProcessor extends WorkerHost {
  private readonly logger = new Logger(SelfiePurgeProcessor.name);

  constructor(
    private readonly dbs: Databases,
    @Inject(OBJECT_STORE) private readonly store: ObjectStore | null,
  ) {
    super();
  }

  async process(_job: Job): Promise<PurgeResult | null> {
    if (!this.store) {
      this.logger.warn("Object storage is not set up; selfie clean-up skipped");
      return null;
    }
    const r = await purgeOldSelfies(this.dbs.platform, this.dbs.app, this.store);
    if (r.failedTenants.length)
      this.logger.error(
        { failedTenants: r.failedTenants },
        "selfie clean-up failed for some companies",
      );
    this.logger.log(r, "selfie clean-up done");
    // Registered photos of guards who left more than 30 days ago (D-041).
    const faces = await purgeLeftGuardPhotos(this.dbs.platform, this.dbs.app, this.store);
    if (faces.failedTenants.length)
      this.logger.error(
        { failedTenants: faces.failedTenants },
        "registered photo clean-up failed for some companies",
      );
    this.logger.log(faces, "registered photo clean-up done");
    return r;
  }
}

@Injectable()
export class SelfieScheduler implements OnApplicationBootstrap {
  constructor(@InjectQueue(SELFIE_PURGE_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      "selfie-purge",
      { pattern: "45 2 * * *", tz: "UTC" },
      { name: "selfie-purge", data: {}, opts: { removeOnComplete: 30, removeOnFail: 100 } },
    );
  }
}
