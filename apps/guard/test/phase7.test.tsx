import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen } from "@testing-library/react-native";
import type { GuardToday } from "@guardops/shared";
import "../src/i18n";
import en from "../messages/en.json";
import fr from "../messages/fr.json";
import kri from "../messages/kri.json";
import { SosBanner } from "../src/components/sos-banner";
import { WellnessCard } from "../src/components/wellness-card";
import {
  helpPhones,
  sosSmsText,
  sosSmsUrl,
  sosState,
  wellnessAsking,
  wellnessDue,
} from "../src/lib/alerts";
import { memoryStores } from "../src/lib/outbox";
import { registerPush } from "../src/lib/push";
import { planWellnessReminder } from "../src/lib/reminders";

const mockNotif = {
  setNotificationChannelAsync: jest.fn(async (_id: string, _c: unknown) => null),
  getPermissionsAsync: jest.fn(async () => ({ granted: true, canAskAgain: true })),
  requestPermissionsAsync: jest.fn(async () => ({ granted: true, canAskAgain: true })),
  getExpoPushTokenAsync: jest.fn(async (_o: unknown) => ({ data: "ExponentPushToken[abc123]" })),
  scheduleNotificationAsync: jest.fn(async (_r: unknown) => "n-1"),
  cancelScheduledNotificationAsync: jest.fn(async (_id: string) => undefined),
};
// Calls go through mockNotif at call time (the factory runs before the const above is set).
jest.mock("expo-notifications", () => ({
  setNotificationChannelAsync: (...a: unknown[]) =>
    (mockNotif.setNotificationChannelAsync as (...x: unknown[]) => unknown)(...a),
  getPermissionsAsync: () => mockNotif.getPermissionsAsync(),
  requestPermissionsAsync: () => mockNotif.requestPermissionsAsync(),
  getExpoPushTokenAsync: (...a: unknown[]) =>
    (mockNotif.getExpoPushTokenAsync as (...x: unknown[]) => unknown)(...a),
  scheduleNotificationAsync: (...a: unknown[]) =>
    (mockNotif.scheduleNotificationAsync as (...x: unknown[]) => unknown)(...a),
  cancelScheduledNotificationAsync: (...a: unknown[]) =>
    (mockNotif.cancelScheduledNotificationAsync as (...x: unknown[]) => unknown)(...a),
  AndroidImportance: { HIGH: 4, MAX: 5 },
  SchedulableTriggerInputTypes: { DATE: "date" },
}));
const mockConstants = { expoConfig: { extra: { eas: { projectId: "proj-1" } } } };
// Keep the real module (other Expo code reads it); only the app config is ours.
jest.mock("expo-constants", () => {
  const real = jest.requireActual("expo-constants") as { default: Record<string, unknown> };
  return {
    __esModule: true,
    ...real,
    default: new Proxy(real.default, {
      get: (target, key) =>
        key === "expoConfig" ? mockConstants.expoConfig : target[key as string],
    }),
  };
});

const MIN = 60_000;
const T0 = Date.parse("2026-12-06T08:00:00Z");

function today(over: Partial<GuardToday> = {}): GuardToday {
  return {
    serverTime: new Date(T0).toISOString(),
    company: { name: "Demo", logoUrl: null, primaryColor: null },
    guard: { id: "g1", fullName: "Abu Kamara", preferredLanguage: "en" },
    strictness: "standard",
    selfieRequired: false,
    qrRequired: false,
    referencePhoto: "approved",
    boundaryBufferM: 100,
    current: null,
    next: [],
    minAppVersion: "1.0.0",
    tracking: {} as GuardToday["tracking"],
    wellness: null,
    sos: null,
    ...over,
  } as GuardToday;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockConstants.expoConfig.extra.eas.projectId = "proj-1";
  mockNotif.getPermissionsAsync.mockImplementation(async () => ({
    granted: true,
    canAskAgain: true,
  }));
});

describe('"Are you safe?" timing (same rule as the server)', () => {
  const t = today({
    wellness: { everyMinutes: 60, answerMinutes: 5, lastAt: new Date(T0).toISOString() },
  });

  it("is due every N minutes after the last answer, only while clocked in", () => {
    expect(wellnessDue(t, false)).toBeNull();
    expect(wellnessDue(today(), true)).toBeNull(); // company has checks off
    expect(wellnessDue(t, true)).toEqual({ dueAt: T0 + 60 * MIN, answerBy: T0 + 65 * MIN });
  });

  it("asks from the due time until answered on this phone", () => {
    const due = wellnessDue(t, true);
    expect(wellnessAsking(due, T0 + 59 * MIN, null)).toBe(false);
    expect(wellnessAsking(due, T0 + 60 * MIN, null)).toBe(true);
    expect(wellnessAsking(due, T0 + 70 * MIN, null)).toBe(true); // late answers still count
    expect(wellnessAsking(due, T0 + 61 * MIN, T0 + 60.5 * MIN)).toBe(false);
    expect(wellnessAsking(due, T0 + 61 * MIN, T0 + 10 * MIN)).toBe(true); // an old answer
  });

  it("plans one loud alarm at the due time and replaces it when the time changes", async () => {
    const { kv } = memoryStores();
    expect(await planWellnessReminder(kv, wellnessDue(t, true), T0)).toBe(true);
    expect(mockNotif.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
    const call = mockNotif.scheduleNotificationAsync.mock.calls[0] as unknown as [
      {
        content: { title: string; data: { kind: string } };
        trigger: { date: Date; channelId: string };
      },
    ];
    expect(call[0].content.title).toBe("Are you safe?");
    expect(call[0].content.data.kind).toBe("wellness");
    expect(call[0].trigger.channelId).toBe("wellness");
    expect(call[0].trigger.date.getTime()).toBe(T0 + 60 * MIN);

    expect(await planWellnessReminder(kv, null, T0)).toBe(false);
    expect(mockNotif.cancelScheduledNotificationAsync).toHaveBeenCalledWith("n-1");
  });
});

describe("after an SOS", () => {
  it('"waiting" until the office presses I\'m on it, then "Help is coming"', async () => {
    const at = new Date(T0).toISOString();
    expect(sosState(today(), T0)).toBeNull();
    const waiting = today({
      sos: { alertId: "a", at, acknowledgedAt: null, acknowledgedByName: null },
    });
    expect(sosState(waiting, T0 + MIN)).toEqual({ kind: "waiting" });
    const seen = today({
      sos: { alertId: "a", at, acknowledgedAt: at, acknowledgedByName: "Aminata" },
    });
    expect(sosState(seen, T0 + MIN)).toEqual({ kind: "seen", by: "Aminata" });
    expect(sosState(seen, T0 + 121 * MIN)).toBeNull(); // old news after 2 hours

    await render(<SosBanner state={{ kind: "seen", by: "Aminata" }} />);
    expect(screen.getByText("Help is coming")).toBeTruthy();
    expect(screen.getByText("Aminata saw your SOS")).toBeTruthy();
    await render(<SosBanner state={{ kind: "waiting" }} />);
    expect(screen.getByText("Your SOS was sent. Waiting for an answer…")).toBeTruthy();
  });

  it("with no signal, a ready-made text to the supervisor and company with a map link", () => {
    const phones = helpPhones({
      supervisor: { name: "Aminata", phone: "+232 76 123-456" },
      companyPhone: "+23276123456",
    });
    expect(phones).toEqual(["+23276123456"]); // same number once
    expect(helpPhones({ supervisor: null, companyPhone: "+232 22 000 111" })).toEqual([
      "+23222000111",
    ]);
    expect(helpPhones(null)).toEqual([]);
    const body = sosSmsText("SOS! Abu Kamara needs help at Wharf Gate.", {
      lat: 8.4657,
      lon: -13.2317,
      accuracyM: 12,
      fixTime: null,
      mocked: false,
    });
    expect(body).toBe(
      "SOS! Abu Kamara needs help at Wharf Gate. https://maps.google.com/?q=8.465700,-13.231700",
    );
    const url = sosSmsUrl(["+23276123456", "+23222000111"], body)!;
    expect(url.startsWith("sms:+23276123456,+23222000111?body=SOS!%20Abu")).toBe(true);
    expect(decodeURIComponent(url.split("body=")[1]!)).toBe(body);
    expect(sosSmsUrl([], body)).toBeNull();
  });
});

describe("I'M SAFE card", () => {
  it("one giant button", async () => {
    const onSafe = jest.fn();
    await render(<WellnessCard answerBy="09:05" busy={false} onSafe={onSafe} />);
    expect(screen.getByText(/before 09:05/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId("wellness-safe"));
    expect(onSafe).toHaveBeenCalledTimes(1);
  });
});

describe("push registration", () => {
  it("sends the token once, makes the loud channels, and is a logged STUB without an EAS project", async () => {
    const { kv } = memoryStores();
    const sent: string[] = [];
    const post = async (tk: string) => {
      sent.push(tk);
    };
    expect(await registerPush(kv, post)).toBe("sent");
    expect(await registerPush(kv, post)).toBe("same");
    expect(sent).toEqual(["ExponentPushToken[abc123]"]);
    const channels = mockNotif.setNotificationChannelAsync.mock.calls.map(
      (c) => (c as unknown[])[0],
    );
    expect(channels).toEqual(expect.arrayContaining(["default", "sos", "wellness"]));

    mockNotif.getPermissionsAsync.mockImplementation(async () => ({
      granted: false,
      canAskAgain: false,
    }));
    expect(await registerPush(memoryStores().kv, post)).toBe("no_permission");

    mockNotif.getPermissionsAsync.mockImplementation(async () => ({
      granted: true,
      canAskAgain: true,
    }));
    mockConstants.expoConfig.extra.eas.projectId = "";
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await registerPush(memoryStores().kv, post)).toBe("stub");
    expect(String(warn.mock.calls[0]?.[0])).toContain("STUB");
    warn.mockRestore();
    expect(sent).toHaveLength(1);
  });
});

describe("translations", () => {
  it("French and Krio have every Phase 7 word", () => {
    for (const lang of [fr, kri]) {
      for (const ns of ["sos", "wellness", "push"] as const) {
        expect(Object.keys(lang[ns]).sort()).toEqual(Object.keys(en[ns]).sort());
      }
    }
  });
});
