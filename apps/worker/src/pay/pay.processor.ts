import { InjectQueue, Processor, WorkerHost } from "@nestjs/bullmq";
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from "@nestjs/common";
import { type DailyReportMail, runDailyReports, runPayTick } from "@guardops/db";
import { JOB_QUEUES } from "@guardops/shared";
import type { Job, Queue } from "bullmq";
import { Redis } from "ioredis";
import { createTransport, type Transporter } from "nodemailer";
import { loadWorkerEnv } from "../config/env.js";
import { Databases } from "../db/databases.js";

const PAY_TICK_MS = 15_000;
const REPORT_TICK_MS = 15 * 60_000;

type SendResult = { ok: boolean; providerId?: string | null; error?: string };

/**
 * Pay (spec §11.4) and the morning client reports (§12.3):
 * - "tick" (every 15 s): work out the guard-months waiting in the pay outbox → running totals, or a
 *   correction in the next open month when the month is already closed;
 * - "reports" (every 15 min): after the report hour (company time, default 07:00), yesterday's PDF
 *   to each client contact, once.
 * Both read company ids across companies, which is audited once a day.
 */
@Processor(JOB_QUEUES.pay, { concurrency: 1 })
export class PayProcessor extends WorkerHost implements OnApplicationShutdown {
  private readonly logger = new Logger(PayProcessor.name);
  private readonly env = loadWorkerEnv();
  private transport: Transporter | null = null;
  private redis: Redis | null = null;

  constructor(private readonly dbs: Databases) {
    super();
  }

  /** Once a day per kind (remembered in Redis). */
  private audit = (kind: string) => async (day: string) => {
    this.redis ??= new Redis(this.env.REDIS_URL, { maxRetriesPerRequest: null });
    const key = `guardops:${kind}:audit:${day}`;
    return (await this.redis.set(key, "1", "EX", 2 * 86400, "NX")) === "OK";
  };

  onApplicationShutdown(): void {
    this.redis?.disconnect();
  }

  async process(job: Job): Promise<unknown> {
    const now = new Date();
    if (job.name === "tick") {
      const t = await runPayTick(this.dbs.app, this.dbs.platform, now, {
        audit: this.audit("pay"),
        onError: (tenantId, err) =>
          this.logger.error({ tenantId, err: err.message }, "pay tick failed"),
      });
      if (t.updated || t.corrections || t.errors) this.logger.log(t, "pay tick");
      return t;
    }
    if (job.name === "reports") {
      const t = await runDailyReports(this.dbs.app, this.dbs.platform, now, (m) => this.send(m), {
        audit: this.audit("reports"),
        onError: (tenantId, err) =>
          this.logger.error({ tenantId, err: err.message }, "daily reports failed"),
      });
      if (t.sent || t.failed) this.logger.log(t, "daily client reports");
      return t;
    }
    this.logger.warn({ name: job.name }, "unknown pay job");
    return null;
  }

  private async send(m: DailyReportMail): Promise<SendResult> {
    if (this.env.MAIL_PROVIDER !== "smtp") {
      this.logger.log(
        { tenantId: m.tenantId },
        `[console email] ${m.subject} (${m.pdf.length} byte PDF)`,
      );
      return { ok: true, providerId: `console-${m.logId}` };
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
      attachments: [{ filename: m.filename, content: m.pdf, contentType: "application/pdf" }],
    })) as { messageId?: string };
    return { ok: true, providerId: info.messageId ?? null };
  }
}

@Injectable()
export class PayScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(PayScheduler.name);

  constructor(@InjectQueue(JOB_QUEUES.pay) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    const opts = { removeOnComplete: 100, removeOnFail: 500 };
    await this.queue.upsertJobScheduler(
      "pay-tick",
      { every: PAY_TICK_MS },
      { name: "tick", data: {}, opts },
    );
    await this.queue.upsertJobScheduler(
      "client-reports",
      { every: REPORT_TICK_MS },
      { name: "reports", data: {}, opts },
    );
    this.logger.log(
      "pay scheduler registered (running totals every 15 s, client reports every 15 min)",
    );
  }
}
