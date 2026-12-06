import { Inject, Injectable } from "@nestjs/common";
import { newId, schema, type Tx } from "@guardops/db";
import {
  channelAvailability,
  type ChannelAvailability,
  type MyNotifications,
  type MyNotificationsRequest,
  Phone,
  type StaffChannel,
  type WebPushSubscription,
} from "@guardops/shared";
import { and, eq, ne } from "drizzle-orm";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AuditService } from "../audit/audit.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { fieldError, pgError } from "../common/validation.js";
import { ENV, type Env } from "../config/env.js";
import { JobQueue } from "../queue/job-queue.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";

const u = schema.users;

/**
 * How each person wants to be told (spec §14): phone, WhatsApp consent (Meta requires an opt-in before
 * business-initiated messages), the order of channels, browser alerts, and a test message. Guards only
 * register their app's push token.
 */
@Injectable()
export class NotificationsService {
  readonly available: ChannelAvailability;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly tenantDb: TenantDb,
    private readonly audit: AuditService,
    private readonly queue: JobQueue,
  ) {
    this.available = channelAvailability({
      production: env.NODE_ENV === "production",
      push: env.PUSH_PROVIDER,
      whatsapp: env.WHATSAPP_PROVIDER,
      sms: env.SMS_PROVIDER,
      email: env.MAIL_PROVIDER,
      vapid: !!env.VAPID_PUBLIC_KEY,
    });
  }

  private staffOnly(p: TenantPrincipal) {
    if (p.role === "GUARD" || p.role === "CLIENT_VIEWER") throw new AppProblem("FORBIDDEN");
  }

  private async view(tx: Tx, p: TenantPrincipal): Promise<MyNotifications> {
    const [me] = await tx
      .select({
        phone: u.phone,
        email: u.email,
        optIn: u.whatsappOptInAt,
        order: u.notifyChannels,
      })
      .from(u)
      .where(eq(u.id, p.userId));
    if (!me) throw new AppProblem("NOT_FOUND");
    const subs = await tx
      .select({ id: schema.webPushSubscriptions.id })
      .from(schema.webPushSubscriptions)
      .where(eq(schema.webPushSubscriptions.userId, p.userId));
    return {
      phone: me.phone,
      email: me.email,
      whatsappOptIn: !!me.optIn,
      order: me.order as StaffChannel[],
      webPush: { publicKey: this.env.VAPID_PUBLIC_KEY ?? null, subscriptions: subs.length },
      available: this.available,
    };
  }

  get(p: TenantPrincipal): Promise<MyNotifications> {
    this.staffOnly(p);
    return this.tenantDb.run(p.tenantId, (tx) => this.view(tx, p));
  }

  async update(
    p: TenantPrincipal,
    body: MyNotificationsRequest,
    ctx: RequestCtx,
  ): Promise<MyNotifications> {
    this.staffOnly(p);
    let phone: string | null = null;
    if (body.phone) {
      const r = Phone.safeParse(body.phone);
      if (!r.success) throw fieldError(["phone"], "Check the phone number");
      phone = r.data;
    }
    if (body.whatsappOptIn && !phone)
      throw fieldError(["phone"], "Add your phone number to get WhatsApp messages");
    const order = [...new Set(body.order)];
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [before] = await tx
        .select({ phone: u.phone, optIn: u.whatsappOptInAt, order: u.notifyChannels })
        .from(u)
        .where(eq(u.id, p.userId));
      if (!before) throw new AppProblem("NOT_FOUND");
      const now = new Date();
      // Consent is kept with its date; a new phone number needs a new "yes".
      const optInAt = body.whatsappOptIn
        ? before.optIn && before.phone === phone
          ? before.optIn
          : now
        : null;
      try {
        await tx.transaction((sp) =>
          sp
            .update(u)
            .set({ phone, whatsappOptInAt: optInAt, notifyChannels: order })
            .where(eq(u.id, p.userId)),
        );
      } catch (err) {
        if (pgError(err).code === "23505")
          throw fieldError(["phone"], "Someone else in the company uses this phone number");
        throw err;
      }
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "user.notifications_updated",
        targetType: "user",
        targetId: p.userId,
        data: {
          order,
          phoneChanged: before.phone !== phone,
          whatsappOptIn: !!optInAt,
          ...(optInAt && optInAt !== before.optIn && { whatsappConsentAt: optInAt.toISOString() }),
        },
        ctx,
      });
      return this.view(tx, p);
    });
  }

  /** One test message on every channel the person can get (at most one test a minute). */
  async test(p: TenantPrincipal): Promise<{ queued: true }> {
    this.staffOnly(p);
    const minute = Math.floor(Date.now() / 60_000);
    await this.queue.enqueueNotify(
      { type: "test", tenantId: p.tenantId, userId: p.userId },
      `test-${p.userId}-${minute}`,
    );
    return { queued: true };
  }

  /** Saves this browser for alerts (one row per browser; a shared browser moves to whoever saved it last). */
  async subscribe(
    p: TenantPrincipal,
    sub: WebPushSubscription,
    userAgent: string | undefined,
  ): Promise<{ ok: true }> {
    this.staffOnly(p);
    if (!this.env.VAPID_PUBLIC_KEY)
      throw new AppProblem("CONFLICT", "Browser alerts are not set up on this server");
    await this.tenantDb.run(p.tenantId, (tx) =>
      tx
        .insert(schema.webPushSubscriptions)
        .values({
          id: newId(),
          tenantId: p.tenantId,
          userId: p.userId,
          endpoint: sub.endpoint,
          p256dh: sub.keys.p256dh,
          auth: sub.keys.auth,
          userAgent: userAgent?.slice(0, 300) ?? null,
        })
        .onConflictDoUpdate({
          target: [schema.webPushSubscriptions.tenantId, schema.webPushSubscriptions.endpoint],
          set: {
            userId: p.userId,
            p256dh: sub.keys.p256dh,
            auth: sub.keys.auth,
            userAgent: userAgent?.slice(0, 300) ?? null,
          },
        }),
    );
    return { ok: true };
  }

  async unsubscribe(p: TenantPrincipal, endpoint: string): Promise<{ ok: true }> {
    this.staffOnly(p);
    await this.tenantDb.run(p.tenantId, (tx) =>
      tx
        .delete(schema.webPushSubscriptions)
        .where(
          and(
            eq(schema.webPushSubscriptions.endpoint, endpoint),
            eq(schema.webPushSubscriptions.userId, p.userId),
          ),
        ),
    );
    return { ok: true };
  }

  /** The guard app's Expo push token, stored on the phone this session belongs to. */
  async pushToken(p: TenantPrincipal, token: string): Promise<{ ok: true }> {
    if (p.role !== "GUARD") throw new AppProblem("FORBIDDEN");
    await this.tenantDb.run(p.tenantId, async (tx) => {
      const [s] = await tx
        .select({ deviceId: schema.sessions.deviceId, revokedAt: schema.sessions.revokedAt })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, p.sessionId));
      if (!s || s.revokedAt) throw new AppProblem("UNAUTHENTICATED");
      if (!s.deviceId) throw new AppProblem("FORBIDDEN", "Use the guard app on your own phone");
      const now = new Date();
      // A token belongs to one app install: take it off any older phone row first.
      await tx
        .update(schema.devices)
        .set({ pushToken: null, pushTokenAt: null })
        .where(and(eq(schema.devices.pushToken, token), ne(schema.devices.id, s.deviceId)));
      await tx
        .update(schema.devices)
        .set({ pushToken: token, pushTokenAt: now })
        .where(and(eq(schema.devices.id, s.deviceId), eq(schema.devices.userId, p.userId)));
    });
    return { ok: true };
  }
}
