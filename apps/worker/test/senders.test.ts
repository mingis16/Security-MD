import "reflect-metadata";
import type { Outgoing } from "@guardops/db";
import { WebPushError } from "web-push";
import { describe, expect, it } from "vitest";
import { loadWorkerEnv, WorkerEnvSchema } from "../src/config/env.js";
import {
  AfricasTalkingSmsSender,
  buildSenders,
  ExpoPushSender,
  oneLine,
  smsText,
  TwilioSmsSender,
  WebPushSender,
  WhatsAppCloudSender,
} from "../src/notify/senders.js";

const msg = (over: Partial<Outgoing> = {}): Outgoing => ({
  digestId: "d1",
  logIds: ["l1"],
  userId: "u1",
  channel: "whatsapp",
  message: {
    title: "🚨 SOS",
    body: "Fatmata Kamara pressed SOS at\nAberdeen Bank",
    path: "/alerts/a1",
  },
  to: "+23276123456",
  emergency: true,
  locale: "fr",
  ...over,
});

/** Records requests and answers with the given JSON. */
function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const baseEnv = {
  REDIS_URL: "redis://localhost:6379",
  DATABASE_URL: "postgres://a@localhost/x",
  DATABASE_PLATFORM_URL: "postgres://b@localhost/x",
};

describe("WhatsApp Cloud API", () => {
  const cfg = {
    token: "t",
    phoneNumberId: "123",
    template: "guardops_alert",
    graphUrl: "https://g.test/v21.0",
  };

  it("sends the approved template in the person's language, one line per value", async () => {
    const { f, calls } = fakeFetch(200, { messages: [{ id: "wamid.X" }] });
    const r = await new WhatsAppCloudSender(cfg, f).send(msg());
    expect(r).toEqual({ ok: true, providerId: "wamid.X" });
    expect(calls[0]!.url).toBe("https://g.test/v21.0/123/messages");
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body.to).toBe("23276123456");
    expect(body.template.language.code).toBe("fr");
    expect(body.template.components[0].parameters[1].text).toBe(
      "Fatmata Kamara pressed SOS at Aberdeen Bank",
    );
  });

  it("Krio goes in the English template; errors are reported, not thrown", async () => {
    expect(WhatsAppCloudSender.language("kri")).toBe("en");
    const { f } = fakeFetch(400, { error: { code: 131026, message: "not on WhatsApp" } });
    const r = await new WhatsAppCloudSender(cfg, f).send(msg());
    expect(r).toMatchObject({ ok: false, permanent: true });
    expect(!r.ok && r.error).toContain("131026");
  });

  it("template values never hold new lines or long gaps", () => {
    expect(oneLine("a\n\tb      c")).toBe("a b   c");
  });
});

describe("Expo push", () => {
  it("emergencies use the loud 'sos' channel and high priority", async () => {
    const { f, calls } = fakeFetch(200, { data: { status: "ok", id: "r1" } });
    const r = await new ExpoPushSender(undefined, f).send(
      msg({ channel: "push", to: "ExponentPushToken[abc]" }),
    );
    expect(r).toEqual({ ok: true, providerId: "r1" });
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body).toMatchObject({
      channelId: "sos",
      priority: "high",
      data: { path: "/alerts/a1" },
    });
  });

  it("an uninstalled app is reported as gone", async () => {
    const { f } = fakeFetch(200, {
      data: { status: "error", message: "gone", details: { error: "DeviceNotRegistered" } },
    });
    const r = await new ExpoPushSender(undefined, f).send(msg({ channel: "push", to: "T" }));
    expect(r).toMatchObject({ ok: false, gone: ["T"] });
  });
});

describe("browser alerts", () => {
  const vapid = { subject: "mailto:x@y.test", publicKey: "p", privateKey: "k" };
  const subs = [
    { id: "s1", endpoint: "https://push.test/1", p256dh: "p".repeat(20), auth: "aaaa" },
    { id: "s2", endpoint: "https://push.test/2", p256dh: "p".repeat(20), auth: "bbbb" },
  ];

  it("every saved browser gets it; expired ones are reported for removal", async () => {
    const push = (async (s: { endpoint: string }) => {
      if (s.endpoint.endsWith("/2")) throw new WebPushError("gone", 410, {}, "", s.endpoint);
      return { statusCode: 201, body: "", headers: {} };
    }) as never;
    const r = await new WebPushSender(vapid, push).send(msg({ channel: "webpush", webPush: subs }));
    expect(r).toEqual({ ok: true, providerId: null, gone: ["s2"], used: ["s1"] });
  });
});

describe("SMS (Phase 10 adapters, D-079)", () => {
  it("text is one line, title first, at most 300 letters", () => {
    expect(smsText(msg())).toBe("🚨 SOS: Fatmata Kamara pressed SOS at Aberdeen Bank");
    const long = msg({ message: { title: "T", body: "x".repeat(1000), path: "/" } });
    expect(smsText(long).length).toBe(300);
  });

  describe("Africa's Talking", () => {
    const cfg = {
      username: "guardops",
      apiKey: "k",
      senderId: "GUARDOPS",
      baseUrl: "https://at.test",
    };
    it("posts the form with the API key and reads the recipient's status", async () => {
      const { f, calls } = fakeFetch(201, {
        SMSMessageData: {
          Message: "Sent to 1/1",
          Recipients: [{ statusCode: 101, status: "Success", messageId: "ATXid_1" }],
        },
      });
      const r = await new AfricasTalkingSmsSender(cfg, f).send(msg({ channel: "sms" }));
      expect(r).toEqual({ ok: true, providerId: "ATXid_1" });
      expect(calls[0]!.url).toBe("https://at.test/version1/messaging");
      expect((calls[0]!.init.headers as Record<string, string>).apiKey).toBe("k");
      const body = new URLSearchParams(calls[0]!.init.body as string);
      expect(body.get("username")).toBe("guardops");
      expect(body.get("to")).toBe("+23276123456");
      expect(body.get("from")).toBe("GUARDOPS");
      expect(body.get("message")).toMatch(/^🚨 SOS: Fatmata Kamara/);
    });
    it("a wrong number is permanent; no credit is worth retrying later", async () => {
      const bad = fakeFetch(201, {
        SMSMessageData: { Recipients: [{ statusCode: 403, status: "InvalidPhoneNumber" }] },
      });
      expect(await new AfricasTalkingSmsSender(cfg, bad.f).send(msg())).toMatchObject({
        ok: false,
        permanent: true,
      });
      const broke = fakeFetch(201, {
        SMSMessageData: { Recipients: [{ statusCode: 405, status: "InsufficientBalance" }] },
      });
      expect(await new AfricasTalkingSmsSender(cfg, broke.f).send(msg())).toMatchObject({
        ok: false,
        permanent: false,
      });
      const down = fakeFetch(503, {});
      expect(await new AfricasTalkingSmsSender(cfg, down.f).send(msg())).toMatchObject({
        ok: false,
        permanent: false,
      });
    });
  });

  describe("Twilio", () => {
    const cfg = {
      accountSid: "AC1",
      authToken: "secret",
      from: "+15005550006",
      baseUrl: "https://tw.test",
    };
    it("posts To / From / Body with basic sign-in", async () => {
      const { f, calls } = fakeFetch(201, { sid: "SM1", status: "queued" });
      const r = await new TwilioSmsSender(cfg, f).send(msg({ channel: "sms" }));
      expect(r).toEqual({ ok: true, providerId: "SM1" });
      expect(calls[0]!.url).toBe("https://tw.test/2010-04-01/Accounts/AC1/Messages.json");
      expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(
        `Basic ${Buffer.from("AC1:secret").toString("base64")}`,
      );
      const body = new URLSearchParams(calls[0]!.init.body as string);
      expect(body.get("To")).toBe("+23276123456");
      expect(body.get("From")).toBe("+15005550006");
    });
    it("a Messaging Service id is sent as MessagingServiceSid; errors are reported", async () => {
      const { f, calls } = fakeFetch(400, { code: 21211, message: "Invalid 'To' Phone Number" });
      const r = await new TwilioSmsSender({ ...cfg, from: "MG123" }, f).send(msg());
      expect(r).toEqual({
        ok: false,
        error: "twilio 21211: Invalid 'To' Phone Number",
        permanent: true,
      });
      const body = new URLSearchParams(calls[0]!.init.body as string);
      expect(body.get("MessagingServiceSid")).toBe("MG123");
      expect(body.get("From")).toBeNull();
    });
  });

  it("settings: the chosen company needs its keys; then SMS counts as set up in production", () => {
    expect(() => loadWorkerEnv({ ...baseEnv, SMS_PROVIDER: "twilio" })).toThrow(
      /TWILIO_ACCOUNT_SID: is required when SMS_PROVIDER=twilio/,
    );
    expect(() => loadWorkerEnv({ ...baseEnv, SMS_PROVIDER: "africastalking" })).toThrow(
      /AT_API_KEY/,
    );
    const s = buildSenders(
      WorkerEnvSchema.parse({
        ...baseEnv,
        NODE_ENV: "production",
        SMS_PROVIDER: "africastalking",
        AT_USERNAME: "u",
        AT_API_KEY: "k",
      }),
    );
    expect(s.available.sms).toBe(true);
    expect(s.senders.sms).toBeInstanceOf(AfricasTalkingSmsSender);
  });
});

describe("which channels are set up", () => {
  it("dev: console providers count, so the whole flow shows in the log; no VAPID keys → no browser alerts", () => {
    const s = buildSenders(WorkerEnvSchema.parse(baseEnv));
    expect(s.available).toEqual({
      push: true,
      webpush: false,
      whatsapp: true,
      sms: true,
      email: true,
    });
    expect(s.consoleChannels.sort()).toEqual(["email", "push", "sms", "whatsapp"]);
  });

  it("production: a console channel is left out (SMS until a company is chosen)", () => {
    const s = buildSenders(
      WorkerEnvSchema.parse({
        ...baseEnv,
        NODE_ENV: "production",
        PUSH_PROVIDER: "expo",
        WHATSAPP_PROVIDER: "cloud",
        WHATSAPP_TOKEN: "t",
        WHATSAPP_PHONE_NUMBER_ID: "1",
        MAIL_PROVIDER: "smtp",
        SMTP_HOST: "smtp.test",
        VAPID_PUBLIC_KEY: "p",
        VAPID_PRIVATE_KEY: "k",
      }),
    );
    expect(s.available).toEqual({
      push: true,
      webpush: true,
      whatsapp: true,
      sms: false,
      email: true,
    });
  });
});
