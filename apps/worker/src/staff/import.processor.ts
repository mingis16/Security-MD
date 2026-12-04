import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import { runStaffImportJob } from "@guardops/db";
import { JOB_QUEUES, StaffImportJob } from "@guardops/shared";
import type { Job } from "bullmq";
import { Databases } from "../db/databases.js";

/** Runs a staff spreadsheet import the admin confirmed (spec §12.6). Progress is saved after each batch. */
@Processor(JOB_QUEUES.imports, { concurrency: 2 })
export class StaffImportProcessor extends WorkerHost {
  private readonly logger = new Logger(StaffImportProcessor.name);

  constructor(private readonly dbs: Databases) {
    super();
  }

  async process(job: Job): Promise<void> {
    const data = StaffImportJob.parse(job.data);
    const started = Date.now();
    await runStaffImportJob(this.dbs.app, data.tenantId, data.importJobId);
    this.logger.log(
      { tenantId: data.tenantId, importJobId: data.importJobId, ms: Date.now() - started },
      "staff import finished",
    );
  }
}
