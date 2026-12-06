import { describe, expect, it } from "vitest";
import {
  AlertSettings,
  DEFAULT_LADDERS,
  EscalationLadder,
  planChannels,
  quotaState,
  rankReplacements,
  type Recipient,
  renderDigest,
  renderNotice,
  TenantSettings,
} from "../src";

const staff = (over: Partial<Recipient> = {}): Recipient => ({
  userId: "u1",
  role: "SUPERVISOR",
  locale: "en",
  phone: "+23276123456",
  email: "sup@example.test",
  order: ["whatsapp", "sms", "email"],
  whatsappOptIn: true,
  pushToken: null,
  webPushCount: 0,
  ...over,
});
const all = { push: true, webpush: true, whatsapp: true, sms: true, email: true };

describe("ladders", () => {
  it("defaults follow spec §14 for a guard who has not clocked in", () => {
    const late = EscalationLadder.parse(DEFAULT_LADDERS.late);
    expect(late.steps).toEqual([
      { afterMinutes: 0, to: ["guard"] },
      { afterMinutes: 10, to: ["site_supervisors"] },
      { afterMinutes: 30, to: ["ops_managers", "owners"] },
    ]);
    expect(EscalationLadder.parse(DEFAULT_LADDERS.sos).repeatEveryMinutes).toBe(5);
  });

  it("company settings get every ladder and wellness off by default", () => {
    const s = TenantSettings.parse({});
    expect(Object.keys(s.alerts.ladders)).toHaveLength(10);
    expect(s.alerts.wellness.enabled).toBe(false);
    expect(s.alerts.ladders.left_site.steps[0]!.to).toEqual(["site_supervisors"]);
  });

  it("refuses steps out of order", () => {
    const r = AlertSettings.safeParse({
      ladders: {
        late: {
          steps: [
            { afterMinutes: 10, to: ["guard"] },
            { afterMinutes: 5, to: ["owners"] },
          ],
        },
      },
    });
    expect(r.success).toBe(false);
  });
});

describe("channels", () => {
  it("uses the person's order, then email as the last resort, plus free browser alerts", () => {
    const p = planChannels(staff({ order: ["sms"], webPushCount: 2 }), all, {
      emergency: false,
      quotaLeft: true,
    });
    expect(p).toEqual({ primary: ["sms", "email"], extra: ["webpush"] });
  });

  it("skips WhatsApp without consent, phone channels without a phone", () => {
    expect(
      planChannels(staff({ whatsappOptIn: false }), all, { emergency: false, quotaLeft: true })
        .primary,
    ).toEqual(["sms", "email"]);
    expect(
      planChannels(staff({ phone: null }), all, { emergency: false, quotaLeft: true }).primary,
    ).toEqual(["email"]);
  });

  it("drops paid channels when the allowance is used up — except for emergencies", () => {
    expect(planChannels(staff(), all, { emergency: false, quotaLeft: false }).primary).toEqual([
      "email",
    ]);
    expect(planChannels(staff(), all, { emergency: true, quotaLeft: false }).primary).toEqual([
      "whatsapp",
      "sms",
      "email",
    ]);
  });

  it("leaves out providers that aren't set up (SMS until a company is chosen)", () => {
    const p = planChannels(staff(), { ...all, sms: false }, { emergency: false, quotaLeft: true });
    expect(p.primary).toEqual(["whatsapp", "email"]);
  });

  it("guards only get the app push, and only with a token", () => {
    expect(
      planChannels(staff({ role: "GUARD", pushToken: "ExponentPushToken[x]" }), all, {
        emergency: true,
        quotaLeft: true,
      }),
    ).toEqual({ primary: ["push"], extra: [] });
    expect(
      planChannels(staff({ role: "GUARD" }), all, { emergency: true, quotaLeft: true }).primary,
    ).toEqual([]);
  });

  it("warns at 80 % and stops at the cap", () => {
    expect(quotaState(799, 1000)).toMatchObject({ left: true, warn: false });
    expect(quotaState(800, 1000)).toMatchObject({ left: true, warn: true });
    expect(quotaState(1000, 1000)).toMatchObject({ left: false, warn: true });
  });
});

describe("messages", () => {
  const f = {
    alertId: "a1",
    kind: "late" as const,
    guardName: "Fatmata Kamara",
    siteName: "Aberdeen Bank 1",
    minutes: 15,
    at: "2026-12-06T07:20:00Z",
  };

  it("says who, where and how late, in the person's language", () => {
    expect(renderNotice(f, "en").body).toBe(
      "Fatmata Kamara has not clocked in at Aberdeen Bank 1 (15 min late)",
    );
    expect(renderNotice(f, "fr").body).toContain("n'a pas pointé");
    expect(renderNotice(f, "en", true).body).toBe(
      "Your shift at Aberdeen Bank 1 has started. Clock in now.",
    );
    expect(renderNotice({ ...f, kind: "sos" }, "en").title).toBe("🚨 SOS");
  });

  it("turns many alerts for one person into one message", () => {
    const d = renderDigest(
      [f, { ...f, alertId: "a2" }, { ...f, alertId: "a3", kind: "left_site" }],
      "en",
    );
    expect(d.body).toBe("3 new alerts: 2 × not clocked in, 1 × left site. Open the Alerts page.");
    expect(d.path).toBe("/alerts");
  });
});

describe("replacements", () => {
  it("nearest first; among close ones the guard who worked less", () => {
    const r = rankReplacements([
      { id: "far", distanceM: 9000, hoursThisWeek: 0 },
      { id: "near-busy", distanceM: 500, hoursThisWeek: 48 },
      { id: "near-rested", distanceM: 1500, hoursThisWeek: 12 },
      { id: "unknown", distanceM: null, hoursThisWeek: 0 },
    ]);
    expect(r.map((x) => x.id)).toEqual(["near-rested", "near-busy", "far", "unknown"]);
  });
});
