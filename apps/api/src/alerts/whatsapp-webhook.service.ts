import { createHmac, timingSafeEqual } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { recordDelivery } from "@guardops/db";
import { whatsappMessageKey } from "@guardops/shared";
import type { Redis } from "ioredis";
import { z } from "zod";
import { AppProblem } from "../common/problem.filter.js";
import { ENV, type Env } from "../config/env.js";
import { JobQueue } from "../queue/job-queue.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { LIVE_REDIS } from "../tracking/live-redis.js";

/** The part of Meta's webhook body we read (everything else is ignored). */
const StatusUpdate = z.object({
  entry: z
    .array(
      z.object({
        changes: z
          .array(
            z.object({
              value: z
                .object({
                  statuses: z
                    .array(
                      z.object({
                        id: z.string().max(200),
                        status: z.string().max(20),
                        errors: z
                          .array(
                            z.object({
                              code: z.number().optional(),
                              title: z.string().optional(),
                            }),
                          )
                          .optional(),
                      }),
                    )
                    .optional(),
                })
                .optional(),
            }),
          )
          .default([]),
      }),
    )
    .default([]),
});

const KNOWN = new Set(["sent", "delivered", "read", "failed"]);

/** "sha256=<hex>" over the raw body with the Meta app secret, compared in constant time. */
export function validMetaSignature(secret: string, raw: Buffer, header: string | undefined) {
  if (!header?.startsWith("sha256=")) return false;
  const want = Buffer.from(createHmac("sha256", secret).update(raw).digest("hex"));
  const got = Buffer.from(header.slice(7));
  return want.length === got.length && timingSafeEqual(want, got);
}

/**
 * WhatsApp delivery reports (spec §14 "signed webhooks"). The report names only Meta's message id; the
 * worker stored "company:rows" under that id when it sent the message, so the right company's rows
 * are updated without searching across companies. "failed" sends the message by the next channel.
 */
@Injectable()
export class WhatsAppWebhookService {
  private readonly logger = new Logger("WhatsAppWebhook");

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(LIVE_REDIS) private readonly redis: Redis,
    private readonly tenantDb: TenantDb,
    private readonly queue: JobQueue,
  ) {}

  /** Meta's one-time "is this your webhook?" check. */
  verify(mode: unknown, token: unknown, challenge: unknown): string {
    if (
      mode === "subscribe" &&
      this.env.WHATSAPP_VERIFY_TOKEN &&
      typeof token === "string" &&
      token === this.env.WHATSAPP_VERIFY_TOKEN &&
      typeof challenge === "string"
    )
      return challenge;
    throw new AppProblem("FORBIDDEN");
  }

  async receive(raw: Buffer | undefined, signature: string | undefined): Promise<{ ok: true }> {
    const secret = this.env.WHATSAPP_APP_SECRET;
    if (!secret || !raw || !validMetaSignature(secret, raw, signature)) {
      this.logger.warn("WhatsApp webhook with a missing or wrong signature ignored");
      throw new AppProblem("UNAUTHENTICATED");
    }
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new AppProblem("VALIDATION_FAILED");
    }
    const parsed = StatusUpdate.safeParse(body);
    if (!parsed.success) return { ok: true }; // not a status report: acknowledge and ignore
    const now = new Date();
    for (const e of parsed.data.entry)
      for (const c of e.changes)
        for (const s of c.value?.statuses ?? []) {
          if (!KNOWN.has(s.status)) continue;
          const ref = await this.redis.get(whatsappMessageKey(s.id));
          if (!ref) continue; // older than 7 days, or not ours
          const [tenantId, list] = ref.split(":") as [string, string | undefined];
          const logIds = (list ?? "").split(",").filter(Boolean);
          if (!tenantId || !logIds.length) continue;
          const error = s.errors?.[0]
            ? `whatsapp ${s.errors[0].code ?? ""} ${s.errors[0].title ?? ""}`.trim()
            : null;
          const failed = await this.tenantDb.run(tenantId, (tx) =>
            recordDelivery(
              tx,
              logIds,
              s.status as "sent" | "delivered" | "read" | "failed",
              error,
              now,
            ),
          );
          for (const logId of failed)
            await this.queue.enqueueNotify({ type: "fallback", tenantId, logId }, `fb-${logId}`);
        }
    return { ok: true };
  }
}
