import { Logger } from "@nestjs/common";
import type { Outgoing } from "@guardops/db";
import type { ChannelAvailability, NotifyChannel } from "@guardops/shared";
import { createTransport, type Transporter } from "nodemailer";
import { sendNotification, WebPushError } from "web-push";
import { smtpTransportOptions, type WorkerEnv } from "../config/env.js";

/**
 * Message senders, one per channel (spec §14, §17: every outside service has a dev version).
 *
 * - push      — Expo push service (Android FCM / iPhone APNs behind it), or the console.
 * - webpush   — free browser alerts for the admin website (VAPID), only when keys are set.
 * - whatsapp  — Meta WhatsApp Cloud API with an approved template, or the console.
 * - sms       — Africa's Talking or Twilio (the founder picks one, D-079), or the console.
 * - email     — SMTP (Mailpit in dev), or the console.
 */
export type SendResult =
  | { ok: true; providerId: string | null; gone?: string[]; used?: string[] }
  | { ok: false; error: string; permanent: boolean; gone?: string[] };

export interface Sender {
  readonly channel: NotifyChannel;
  /** "console" prints instead of sending; in production that channel counts as not set up. */
  readonly kind: "console" | "real";
  send(o: Outgoing): Promise<SendResult>;
}

type FetchLike = typeof fetch;
const TIMEOUT_MS = 10_000;

/** One line of plain text: WhatsApp template values may not hold new lines, tabs or long gaps. */
export const oneLine = (s: string, max = 900) =>
  s
    .replace(/[\t\r\n]+/g, " ")
    .replace(/ {4,}/g, "   ")
    .trim()
    .slice(0, max);

export class ConsoleSender implements Sender {
  readonly kind = "console" as const;
  private readonly logger: Logger;
  readonly sent: Outgoing[] = [];

  constructor(readonly channel: NotifyChannel) {
    this.logger = new Logger(`Console${channel[0]!.toUpperCase()}${channel.slice(1)}`);
  }

  async send(o: Outgoing): Promise<SendResult> {
    this.sent.push(o);
    if (this.sent.length > 200) this.sent.shift();
    this.logger.log(
      { userId: o.userId, emergency: o.emergency },
      `[console ${this.channel}] ${o.message.title} — ${o.message.body}`,
    );
    return { ok: true, providerId: `console-${o.digestId}` };
  }
}

/** Expo push service: https://docs.expo.dev/push-notifications/sending-notifications/ */
export class ExpoPushSender implements Sender {
  readonly channel = "push" as const;
  readonly kind = "real" as const;

  constructor(
    private readonly accessToken: string | undefined,
    private readonly http: FetchLike = fetch,
  ) {}

  async send(o: Outgoing): Promise<SendResult> {
    const res = await this.http("https://exp.host/--/api/v2/push/send", {
      method: "POST",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(this.accessToken && { authorization: `Bearer ${this.accessToken}` }),
      },
      body: JSON.stringify({
        to: o.to,
        title: o.message.title,
        body: o.message.body,
        data: { path: o.message.path },
        sound: "default",
        priority: o.emergency ? "high" : "default",
        // The guard app makes these two Android channels; "sos" rings even on silent.
        channelId: o.emergency ? "sos" : "default",
        ttl: o.emergency ? 600 : 3600,
      }),
    });
    if (!res.ok)
      return { ok: false, error: `expo http ${res.status}`, permanent: res.status < 500 };
    const json = (await res.json()) as {
      data?: { status: string; id?: string; message?: string; details?: { error?: string } };
    };
    const d = json.data;
    if (d?.status === "ok") return { ok: true, providerId: d.id ?? null };
    const code = d?.details?.error ?? "unknown";
    return {
      ok: false,
      error: `expo ${code}: ${d?.message ?? ""}`.trim(),
      permanent: code !== "MessageRateExceeded",
      ...(code === "DeviceNotRegistered" && { gone: [o.to] }),
    };
  }
}

/** Meta WhatsApp Cloud API, business-initiated template message (needs the person's consent). */
export class WhatsAppCloudSender implements Sender {
  readonly channel = "whatsapp" as const;
  readonly kind = "real" as const;

  constructor(
    private readonly cfg: {
      token: string;
      phoneNumberId: string;
      template: string;
      graphUrl: string;
    },
    private readonly http: FetchLike = fetch,
  ) {}

  /** Meta language codes; Krio has none, so Krio text goes in the English template. */
  static language(locale: string): string {
    return locale === "fr" ? "fr" : "en";
  }

  async send(o: Outgoing): Promise<SendResult> {
    const res = await this.http(`${this.cfg.graphUrl}/${this.cfg.phoneNumberId}/messages`, {
      method: "POST",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "content-type": "application/json", authorization: `Bearer ${this.cfg.token}` },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: o.to.replace(/^\+/, ""),
        type: "template",
        template: {
          name: this.cfg.template,
          language: { code: WhatsAppCloudSender.language(o.locale) },
          components: [
            {
              type: "body",
              parameters: [
                { type: "text", text: oneLine(o.message.title, 60) },
                { type: "text", text: oneLine(o.message.body) },
              ],
            },
          ],
        },
      }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      messages?: { id: string }[];
      error?: { message?: string; code?: number };
    };
    if (res.ok && json.messages?.[0]?.id) return { ok: true, providerId: json.messages[0].id };
    return {
      ok: false,
      error: `whatsapp ${json.error?.code ?? res.status}: ${json.error?.message ?? "send failed"}`,
      // 429/5xx are worth retrying on the next channel anyway; everything else is permanent.
      permanent: res.status < 500 && res.status !== 429,
    };
  }
}

/** SMS text: one line, title first, short enough for two SMS parts (about 300 letters). */
export const smsText = (o: Outgoing) =>
  oneLine(`${o.message.title}: ${o.message.body}`, SMS_MAX_CHARS);
const SMS_MAX_CHARS = 300;
const form = (v: Record<string, string | undefined>) =>
  new URLSearchParams(
    Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""),
  ).toString();

/**
 * Africa's Talking SMS (strong in West and East Africa): https://developers.africastalking.com/docs/sms
 * Per-recipient status codes: 100–102 = accepted; 403/404/406 = this number can never get it;
 * 405 = the account has no credit (worth trying again after a top-up).
 */
export class AfricasTalkingSmsSender implements Sender {
  readonly channel = "sms" as const;
  readonly kind = "real" as const;

  constructor(
    private readonly cfg: { username: string; apiKey: string; senderId?: string; baseUrl: string },
    private readonly http: FetchLike = fetch,
  ) {}

  async send(o: Outgoing): Promise<SendResult> {
    const res = await this.http(`${this.cfg.baseUrl}/version1/messaging`, {
      method: "POST",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        apiKey: this.cfg.apiKey,
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form({
        username: this.cfg.username,
        to: o.to,
        message: smsText(o),
        from: this.cfg.senderId,
      }),
    });
    if (!res.ok)
      return {
        ok: false,
        error: `africastalking http ${res.status}`,
        permanent: res.status < 500 && res.status !== 429,
      };
    const json = (await res.json().catch(() => ({}))) as {
      SMSMessageData?: {
        Message?: string;
        Recipients?: { statusCode: number; status: string; messageId?: string }[];
      };
    };
    const r = json.SMSMessageData?.Recipients?.[0];
    if (r && r.statusCode >= 100 && r.statusCode <= 102)
      return { ok: true, providerId: r.messageId ?? null };
    const code = r?.statusCode ?? 0;
    return {
      ok: false,
      error: `africastalking ${code}: ${r?.status ?? json.SMSMessageData?.Message ?? "send failed"}`,
      permanent: code !== 405 && code < 500,
    };
  }
}

/** Twilio Programmable SMS: https://www.twilio.com/docs/messaging/api/message-resource */
export class TwilioSmsSender implements Sender {
  readonly channel = "sms" as const;
  readonly kind = "real" as const;

  constructor(
    /** `from` is a phone number (+232…), an approved sender name, or a Messaging Service id (MG…). */
    private readonly cfg: { accountSid: string; authToken: string; from: string; baseUrl: string },
    private readonly http: FetchLike = fetch,
  ) {}

  async send(o: Outgoing): Promise<SendResult> {
    const service = this.cfg.from.startsWith("MG");
    const res = await this.http(
      `${this.cfg.baseUrl}/2010-04-01/Accounts/${encodeURIComponent(this.cfg.accountSid)}/Messages.json`,
      {
        method: "POST",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          authorization: `Basic ${Buffer.from(`${this.cfg.accountSid}:${this.cfg.authToken}`).toString("base64")}`,
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: form({
          To: o.to,
          Body: smsText(o),
          ...(service ? { MessagingServiceSid: this.cfg.from } : { From: this.cfg.from }),
        }),
      },
    );
    const json = (await res.json().catch(() => ({}))) as {
      sid?: string;
      code?: number;
      message?: string;
    };
    if (res.ok && json.sid) return { ok: true, providerId: json.sid };
    return {
      ok: false,
      error: `twilio ${json.code ?? res.status}: ${json.message ?? "send failed"}`,
      permanent: res.status < 500 && res.status !== 429,
    };
  }
}

export class SmtpSender implements Sender {
  readonly channel = "email" as const;
  readonly kind = "real" as const;
  private readonly transport: Transporter;

  constructor(
    private readonly cfg: {
      host: string;
      port: number;
      user?: string;
      password?: string;
      from: string;
      adminUrl: string;
    },
    transport?: Transporter,
  ) {
    this.transport =
      transport ??
      createTransport(
        smtpTransportOptions({
          SMTP_HOST: cfg.host,
          SMTP_PORT: cfg.port,
          SMTP_USER: cfg.user,
          SMTP_PASSWORD: cfg.password,
        }),
      );
  }

  async send(o: Outgoing): Promise<SendResult> {
    const link = new URL(o.message.path, this.cfg.adminUrl).toString();
    const info = (await this.transport.sendMail({
      from: this.cfg.from,
      to: o.to,
      subject: o.message.title,
      text: `${o.message.body}\n\n${link}`,
      ...(o.emergency && { priority: "high" as const }),
    })) as { messageId?: string };
    return { ok: true, providerId: info.messageId ?? null };
  }
}

/** Browser alerts. Every saved browser of the person gets it; gone browsers (404/410) are reported. */
export class WebPushSender implements Sender {
  readonly channel = "webpush" as const;
  readonly kind = "real" as const;

  constructor(
    private readonly vapid: { subject: string; publicKey: string; privateKey: string },
    private readonly push: typeof sendNotification = sendNotification,
  ) {}

  async send(o: Outgoing): Promise<SendResult> {
    const subs = o.webPush ?? [];
    const payload = JSON.stringify({
      title: o.message.title,
      body: o.message.body,
      path: o.message.path,
      emergency: o.emergency,
    });
    const gone: string[] = [];
    const used: string[] = [];
    let lastError = "no browser saved";
    for (const s of subs) {
      try {
        await this.push(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          payload,
          {
            vapidDetails: this.vapid,
            TTL: o.emergency ? 600 : 3600,
            urgency: o.emergency ? "high" : "normal",
            timeout: TIMEOUT_MS,
          },
        );
        used.push(s.id);
      } catch (err) {
        const code = err instanceof WebPushError ? err.statusCode : 0;
        if (code === 404 || code === 410) gone.push(s.id);
        lastError = `webpush ${code || "error"}: ${(err as Error).message}`.slice(0, 300);
      }
    }
    if (used.length) return { ok: true, providerId: null, gone, used };
    return { ok: false, error: lastError, permanent: true, gone };
  }
}

export interface SenderSet {
  senders: Record<NotifyChannel, Sender | null>;
  available: ChannelAvailability;
  /** Channels printing to the log; in production these are left out (and warned about at start). */
  consoleChannels: NotifyChannel[];
}

/** Picks a sender per channel from the settings. */
export function buildSenders(env: WorkerEnv, http: FetchLike = fetch): SenderSet {
  const senders: Record<NotifyChannel, Sender | null> = {
    push:
      env.PUSH_PROVIDER === "expo"
        ? new ExpoPushSender(env.EXPO_ACCESS_TOKEN, http)
        : new ConsoleSender("push"),
    webpush:
      env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY
        ? new WebPushSender({
            subject: env.VAPID_SUBJECT,
            publicKey: env.VAPID_PUBLIC_KEY,
            privateKey: env.VAPID_PRIVATE_KEY,
          })
        : null,
    whatsapp:
      env.WHATSAPP_PROVIDER === "cloud"
        ? new WhatsAppCloudSender(
            {
              token: env.WHATSAPP_TOKEN!,
              phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID!,
              template: env.WHATSAPP_TEMPLATE,
              graphUrl: env.WHATSAPP_GRAPH_URL,
            },
            http,
          )
        : new ConsoleSender("whatsapp"),
    sms:
      env.SMS_PROVIDER === "africastalking"
        ? new AfricasTalkingSmsSender(
            {
              username: env.AT_USERNAME!,
              apiKey: env.AT_API_KEY!,
              senderId: env.AT_SENDER_ID,
              baseUrl: env.AT_BASE_URL,
            },
            http,
          )
        : env.SMS_PROVIDER === "twilio"
          ? new TwilioSmsSender(
              {
                accountSid: env.TWILIO_ACCOUNT_SID!,
                authToken: env.TWILIO_AUTH_TOKEN!,
                from: env.TWILIO_FROM!,
                baseUrl: env.TWILIO_BASE_URL,
              },
              http,
            )
          : new ConsoleSender("sms"),
    email:
      env.MAIL_PROVIDER === "smtp"
        ? new SmtpSender({
            host: env.SMTP_HOST!,
            port: env.SMTP_PORT,
            user: env.SMTP_USER,
            password: env.SMTP_PASSWORD,
            from: env.SMTP_FROM,
            adminUrl: env.ADMIN_WEB_URL,
          })
        : new ConsoleSender("email"),
  };
  const prod = env.NODE_ENV === "production";
  const consoleChannels = (Object.keys(senders) as NotifyChannel[]).filter(
    (c) => senders[c]?.kind === "console",
  );
  const usable = (c: NotifyChannel) => {
    const s = senders[c];
    return !!s && (s.kind === "real" || !prod);
  };
  return {
    senders,
    consoleChannels,
    available: {
      push: usable("push"),
      webpush: usable("webpush"),
      whatsapp: usable("whatsapp"),
      sms: usable("sms"),
      email: usable("email"),
    },
  };
}
