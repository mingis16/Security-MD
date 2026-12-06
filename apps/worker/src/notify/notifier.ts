import { Logger } from "@nestjs/common";
import {
  type Db,
  fallbackFor,
  forgetPushToken,
  markSent,
  type Outgoing,
  pruneWebPush,
  touchWebPush,
  withTenant,
} from "@guardops/db";
import {
  type LiveAlertsChanged,
  LIVE_EVENTS,
  liveRooms,
  WHATSAPP_KEY_TTL_S,
  whatsappMessageKey,
} from "@guardops/shared";
import type { SenderSet, SendResult } from "./senders.js";

export interface KeyValueStore {
  set(key: string, value: string, mode: "EX", seconds: number): Promise<unknown>;
}
export interface LiveRoomsEmitter {
  emit(rooms: string[], event: string, data: unknown): void;
}

const FALLBACK_DEPTH = 4;
const PARALLEL = 8;

/**
 * Sends what the alert engine queued, after its transaction committed (spec §14):
 * - records each result on the log rows (sent / failed);
 * - a failed message goes to the person's next channel at once (WhatsApp → SMS → email);
 * - gone browsers and uninstalled apps are forgotten;
 * - WhatsApp message ids are remembered in Redis so delivery reports find the right company.
 */
export class Notifier {
  private readonly logger = new Logger("Notifier");

  constructor(
    private readonly db: Db,
    private readonly set: SenderSet,
    private readonly kv: KeyValueStore | null,
    private readonly live: LiveRoomsEmitter | null,
  ) {}

  get available() {
    return this.set.available;
  }

  async deliver(
    tenantId: string,
    outgoing: Outgoing[],
    depth = 0,
  ): Promise<{ sent: number; failed: number }> {
    let sent = 0;
    let failed = 0;
    for (let i = 0; i < outgoing.length; i += PARALLEL) {
      const batch = outgoing.slice(i, i + PARALLEL);
      const results = await Promise.all(batch.map((o) => this.sendOne(o)));
      const next: Outgoing[] = [];
      await withTenant(this.db, tenantId, async (tx) => {
        const now = new Date();
        for (const [k, o] of batch.entries()) {
          const r = results[k]!;
          if (r.gone?.length) {
            if (o.channel === "webpush") await pruneWebPush(tx, r.gone);
            if (o.channel === "push") for (const t of r.gone) await forgetPushToken(tx, t);
          }
          if (r.ok) {
            sent++;
            await markSent(tx, o.logIds, { ok: true, providerId: r.providerId }, now);
            if (o.channel === "webpush" && r.used?.length) await touchWebPush(tx, r.used, now);
            continue;
          }
          failed++;
          await markSent(tx, o.logIds, { ok: false, error: r.error }, now);
          if (depth >= FALLBACK_DEPTH) continue;
          for (const id of o.logIds) {
            const f = await fallbackFor(tx, tenantId, id, this.set.available, now);
            if (f) next.push(f);
          }
        }
      });
      await this.remember(tenantId, batch, results);
      if (next.length) {
        const r = await this.deliver(tenantId, next, depth + 1);
        sent += r.sent;
        failed += r.failed;
      }
    }
    return { sent, failed };
  }

  private async sendOne(o: Outgoing): Promise<SendResult> {
    const sender = this.set.senders[o.channel];
    if (!sender || !this.set.available[o.channel])
      return { ok: false, error: `${o.channel} is not set up`, permanent: true };
    try {
      return await sender.send(o);
    } catch (err) {
      return { ok: false, error: (err as Error).message.slice(0, 300), permanent: false };
    }
  }

  /** WhatsApp id → company and rows, for the delivery-report webhook. */
  private async remember(tenantId: string, batch: Outgoing[], results: SendResult[]) {
    if (!this.kv) return;
    for (const [k, o] of batch.entries()) {
      const r = results[k]!;
      if (o.channel !== "whatsapp" || !r.ok || !r.providerId) continue;
      try {
        await this.kv.set(
          whatsappMessageKey(r.providerId),
          `${tenantId}:${o.logIds.join(",")}`,
          "EX",
          WHATSAPP_KEY_TTL_S,
        );
      } catch (err) {
        this.logger.warn({ err: (err as Error).message }, "could not remember WhatsApp id");
      }
    }
  }

  /** Tells open admin pages to refresh their alerts (company room + each site's room). */
  alertsChanged(
    tenantId: string,
    items: { alertId: string; siteId: string | null; emergency: boolean }[],
  ): void {
    if (!this.live || !items.length) return;
    const at = new Date().toISOString();
    const pack = (list: typeof items): LiveAlertsChanged => ({
      alertIds: list.map((x) => x.alertId),
      emergency: list.some((x) => x.emergency),
      at,
    });
    this.live.emit([liveRooms.tenant(tenantId)], LIVE_EVENTS.alerts, pack(items));
    const bySite = new Map<string, typeof items>();
    for (const x of items) {
      if (!x.siteId) continue;
      bySite.set(x.siteId, [...(bySite.get(x.siteId) ?? []), x]);
    }
    for (const [siteId, list] of bySite)
      this.live.emit([liveRooms.site(tenantId, siteId)], LIVE_EVENTS.alerts, pack(list));
  }
}
