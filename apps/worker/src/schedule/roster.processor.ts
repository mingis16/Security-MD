import { InjectQueue, Processor, WorkerHost } from "@nestjs/bullmq";
import { Injectable, Logger, type OnApplicationBootstrap } from "@nestjs/common";
import { topUpRosters, type TopUpResult } from "@guardops/db";
import { JOB_QUEUES } from "@guardops/shared";
import type { Job, Queue } from "bullmq";
import { Databases } from "../db/databases.js";

/** Nightly roster top-up: every pattern stays generated 4 weeks ahead (DECISIONS D-025). */
@Processor(JOB_QUEUES.roster)
export class RosterProcessor extends WorkerHost {
  private readonly logger = new Logger(RosterProcessor.name);

  constructor(private readonly dbs: Databases) {
    super();
  }

  async process(_job: Job): Promise<TopUpResult> {
    const r = await topUpRosters(this.dbs.platform, this.dbs.app);
    if (r.failedTenants.length)
      this.logger.error(
        { failedTenants: r.failedTenants },
        "roster top-up failed for some companies",
      );
    this.logger.log(r, "roster top-up done");
    return r;
  }
}

/** Registers the nightly job once; idempotent by scheduler id, so many worker copies still run it once. */
@Injectable()
export class RosterScheduler implements OnApplicationBootstrap {
  constructor(@InjectQueue(JOB_QUEUES.roster) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      "roster-top-up",
      { pattern: "15 1 * * *", tz: "UTC" },
      { name: "roster-top-up", data: {}, opts: { removeOnComplete: 30, removeOnFail: 100 } },
    );
  }
}
