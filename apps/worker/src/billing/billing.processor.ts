import { InjectQueue, Processor, WorkerHost } from "@nestjs/bullmq";
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from "@nestjs/common";
import {
  type BillingMail,
  markMailSent,
  type ObjectStore,
  runDraftInvoices,
  runDunningTick,
  runUsageTick,
} from "@guardops/db";
import { JOB_QUEUES } from "@guardops/shared";
import type { Job, Queue } from "bullmq";
import { Redis } from "ioredis";
import { createTransport, type Transporter } from "nodemailer";
import { OBJECT_STORE } from "../attendance/selfie.processor.js";
import { loadWorkerEnv } from "../config/env.js";
import { Databases } from "../db/databases.js";

/**
 * The SaaS business layer's background work (spec §12.4, Phase 9 — DECISIONS D-098 … D-105):
 * - "usage" (hourly): one usage row per company per finished day (catch-up 7 days, idempotent);
 * - "drafts" (daily, 02:30 UTC): last month's draft invoice per company, refreshed until issued;
 * - "dunning" (hourly): overdue → past due → paused for non-payment → active again when paid, plus
 *   the trial reminders; the emails are queued in notifications_log inside the change and sent here
 *   after it commits (a crash resends nothing twice: each mail has its own dedup key).
 * Each tick reads company ids across companies, which is written to the platform audit log once a day.
 */
@Processor(JOB_QUEUES.billing, { concurrency: 1 })
export class BillingProcessor extends WorkerHost implements OnApplicationShutdown {
  private readonly logger = new Logger(BillingProcessor.name);
  private readonly env = loadWorkerEnv();
  private transport: Transporter | null = null;
  private redis: Redis | null = null;

  constructor(
    private readonly dbs: Databases,
    @Inject(OBJECT_STORE) private readonly store: ObjectStore | null,
  ) {
    super();
  }

  private audit = (kind: string) => async (day: string) => {
    this.redis ??= new Redis(this.env.REDIS_URL, { maxRetriesPerRequest: null });
    const key = `guardops:billing-${kind}:audit:${day}`;
    return (await this.redis.set(key, "1", "EX", 2 * 86400, "NX")) === "OK";
  };

  private onError = (what: string) => (tenantId: string, err: Error) =>
    this.logger.error({ tenantId, err: err.message }, `${what} failed for a company`);

  onApplicationShutdown(): void {
    this.redis?.disconnect();
  }

  async process(job: Job): Promise<unknown> {
    const now = new Date();
    switch (job.name) {
      case "usage": {
        const r = await runUsageTick(this.dbs.app, this.dbs.platform, now, {
          store: this.store,
          audit: this.audit("usage"),
          onError: this.onError("usage meter"),
        });
        if (r.days) this.logger.log(r, "usage measured");
        return r;
      }
      case "drafts": {
        const r = await runDraftInvoices(this.dbs.platform, now, {
          audit: this.audit("drafts"),
          onError: this.onError("draft invoice"),
        });
        if (r.drafts) this.logger.log(r, "draft invoices refreshed");
        return r;
      }
      case "dunning": {
        const r = await runDunningTick(this.dbs.platform, now, {
          audit: this.audit("dunning"),
          onError: this.onError("late-payment step"),
        });
        const sent = await this.sendAll(r.mails);
        if (r.changes.length || r.mails.length)
          this.logger.log(
            {
              changes: r.changes.map((c) => ({ tenantId: c.tenantId, from: c.from, to: c.to })),
              ...sent,
            },
            "late-payment steps",
          );
        return { tenants: r.tenants, changes: r.changes.length, ...sent };
      }
      default:
        this.logger.warn({ name: job.name }, "unknown billing job");
        return null;
    }
  }

  private async sendAll(mails: BillingMail[]): Promise<{ sent: number; failed: number }> {
    let sent = 0;
    let failed = 0;
    for (const m of mails) {
      try {
        const providerId = await this.send(m);
        await markMailSent(this.dbs.app, m, { ok: true, providerId });
        sent++;
      } catch (err) {
        await markMailSent(this.dbs.app, m, { ok: false, error: (err as Error).message });
        failed++;
      }
    }
    return { sent, failed };
  }

  private async send(m: BillingMail): Promise<string | null> {
    if (this.env.MAIL_PROVIDER !== "smtp") {
      this.logger.log({ tenantId: m.tenantId }, `[console email] ${m.subject}`);
      return `console-${m.logId}`;
    }
    this.transport ??= createTransport({
      host: this.env.SMTP_HOST!,
      port: this.env.SMTP_PORT,
      secure: this.env.SMTP_PORT === 465,
    });
    const info = (await this.transport.sendMail({
      from: this.env.SMTP_FROM,
      to: m.to,
      subject: m.subject,
      text: m.text,
      ...(m.attachment && { attachments: [m.attachment] }),
    })) as { messageId?: string };
    return info.messageId ?? null;
  }
}

@Injectable()
export class BillingScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(BillingScheduler.name);

  constructor(@InjectQueue(JOB_QUEUES.billing) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    const opts = { removeOnComplete: 50, removeOnFail: 200 };
    await this.queue.upsertJobScheduler(
      "billing-usage",
      { pattern: "5 * * * *", tz: "UTC" },
      { name: "usage", data: {}, opts },
    );
    await this.queue.upsertJobScheduler(
      "billing-drafts",
      { pattern: "30 2 * * *", tz: "UTC" },
      { name: "drafts", data: {}, opts },
    );
    await this.queue.upsertJobScheduler(
      "billing-dunning",
      { pattern: "20 * * * *", tz: "UTC" },
      { name: "dunning", data: {}, opts },
    );
    this.logger.log(
      "billing scheduler registered (usage hourly, drafts daily 02:30 UTC, late payment hourly)",
    );
  }
}
