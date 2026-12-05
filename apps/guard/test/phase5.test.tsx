import { describe, expect, it } from "@jest/globals";
import { render, screen } from "@testing-library/react-native";
import { type GuardPatrolInfo, type GuardShiftCard, GuardEventPayload } from "@guardops/shared";
import "../src/i18n";
import en from "../messages/en.json";
import fr from "../messages/fr.json";
import kri from "../messages/kri.json";
import { PatrolCard } from "../src/components/patrol-card";
import { buildSignedEvent } from "../src/lib/events";
import { memoryStores } from "../src/lib/outbox";
import {
  localPatrolSlots,
  patrolView,
  reminderTimes,
  rememberPatrol,
  toggleIssue,
} from "../src/lib/patrol";
import { SyncEngine } from "../src/lib/sync";

const MIN = 60_000;
const START = Date.parse("2026-12-05T06:00:00Z");
// 8-hour shift, 30-minute rounds, open 5 min early, 10 min grace → 15 rounds (06:30 … 13:30).
const card = {
  assignmentId: "a1",
  startAt: new Date(START).toISOString(),
  endAt: new Date(START + 8 * 60 * MIN).toISOString(),
} as GuardShiftCard;
const info = (over: Partial<GuardPatrolInfo> = {}): GuardPatrolInfo => ({
  intervalMinutes: 30,
  earlyWindowMinutes: 5,
  graceMinutes: 10,
  mode: "tick",
  note: "optional",
  photoNotes: false,
  voiceNotes: false,
  first: 1,
  last: 15,
  completed: [],
  late: [],
  missed: [],
  checkpoints: [],
  ...over,
});
const at = (minutes: number) => START + minutes * MIN;

describe("patrol card state (spec §10.3)", () => {
  const view = (
    minutes: number,
    o: Partial<GuardPatrolInfo> = {},
    tooFar = false,
    local: number[] = [],
  ) => patrolView(card, info(o), { now: at(minutes), tooFar, localDone: local });

  it("before the first round: not time yet, with the minutes to wait", () => {
    expect(view(10)).toMatchObject({ state: "notYet", minutesToNext: 15, done: 0, total: 15 });
  });

  it("round open: PATROL DONE until the grace time, then PATROL LATE", () => {
    expect(view(26)).toMatchObject({ state: "due", slot: 1 });
    expect(view(40)).toMatchObject({ state: "due", slot: 1 });
    expect(view(41)).toMatchObject({ state: "late", slot: 1 });
  });

  it("too far from the site: go back (never a pressable button)", () => {
    expect(view(30, {}, true)).toMatchObject({ state: "outside", slot: 1 });
  });

  it("a round done (by the server or queued on this phone) waits for the next one", () => {
    expect(view(32, { completed: [1] })).toMatchObject({
      state: "notYet",
      minutesToNext: 23,
      done: 1,
    });
    expect(view(32, {}, false, [1])).toMatchObject({ state: "notYet", done: 1 });
  });

  it("rounds before the clock-in don't count; after the last round: all done", () => {
    expect(view(26, { first: 2 })).toMatchObject({ state: "notYet", total: 14 });
    expect(view(8 * 60 - 1)).toMatchObject({ state: "finished" });
  });

  it("reminders: one when each upcoming round opens, skipping rounds already done", () => {
    const r = reminderTimes(card, info({ completed: [2] }), at(20), [3]);
    expect(r[0]).toEqual({ slot: 1, at: new Date(at(25)) });
    expect(r.map((x) => x.slot)).not.toContain(2);
    expect(r.map((x) => x.slot)).not.toContain(3);
    expect(r).toHaveLength(13); // 15 rounds minus the 2 done (the 12-alarm cap is applied when scheduling)
  });

  it("remembers rounds done on this phone", async () => {
    const { kv } = memoryStores();
    await rememberPatrol(kv, "a1", 3);
    await rememberPatrol(kv, "a1", 3);
    await rememberPatrol(kv, "a1", 4);
    expect(await localPatrolSlots(kv, "a1")).toEqual([3, 4]);
    expect(await localPatrolSlots(kv, "other")).toEqual([]);
  });

  it("'All clear' is the default; a problem replaces it", () => {
    expect(toggleIssue([], "fire")).toEqual(["fire"]);
    expect(toggleIssue(["fire"], "door")).toEqual(["fire", "door"]);
    expect(toggleIssue(["fire", "door"], "fire")).toEqual(["door"]);
    expect(toggleIssue(["door"], "clear")).toEqual([]);
  });
});

describe("patrol events and the offline queue", () => {
  it("a patrol is signed with its details; other events sign exactly as before", async () => {
    const signer = { sign: async (d: string) => `sig:${d.length}` };
    const base = {
      id: "0b5a6f4e-8c1d-4f3e-9a2b-7c6d5e4f3a2b",
      deviceId: "1b5a6f4e-8c1d-4f3e-9a2b-7c6d5e4f3a2b",
      assignmentId: "2b5a6f4e-8c1d-4f3e-9a2b-7c6d5e4f3a2b",
      clock: { bootId: "b", elapsedMs: 5000 },
      location: null,
      selfie: null,
      offline: true,
      appVersion: "1.1.0",
      phoneNow: new Date(at(30)),
    };
    const patrol = await buildSignedEvent(signer, {
      ...base,
      type: "PATROL",
      patrol: {
        slotHint: 1,
        issues: ["door"],
        note: "Back gate open",
        checkpoints: [{ code: "GOPS1:abc", elapsedMs: 4000 }],
        photo: null,
        voice: null,
      },
    });
    const parsed = GuardEventPayload.parse(JSON.parse(patrol.payload));
    expect(parsed.patrol).toMatchObject({ slotHint: 1, issues: ["door"], note: "Back gate open" });
    const clock = await buildSignedEvent(signer, { ...base, type: "CLOCK_IN" });
    expect(clock.payload).not.toContain("patrol");
  });

  it("the voice note is uploaded before the event, and deleted once the server answered", async () => {
    const { outbox, kv } = memoryStores();
    await outbox.add({
      id: "e1",
      payload: "{}",
      signature: "s",
      photoId: "p1",
      photoUri: "file:///p1.jpg",
      sha256: "a".repeat(64),
      voiceId: "v1",
      voiceUri: "file:///v1.m4a",
      voiceSha256: "b".repeat(64),
      createdAt: 1,
    });
    const order: string[] = [];
    const deleted: string[] = [];
    const engine = new SyncEngine({
      outbox,
      kv,
      clock: () => ({ bootId: "b", elapsedMs: 10 }),
      isOnline: async () => true,
      uploadPhoto: async () => {
        order.push("photo");
        return "ok";
      },
      uploadVoice: async () => {
        order.push("voice");
        return "ok";
      },
      postBatch: async (b) => {
        order.push("post");
        return {
          serverTime: new Date().toISOString(),
          results: b.events.map(() => ({
            id: "e1",
            status: "accepted" as const,
            reasons: [],
            trustedTime: new Date().toISOString(),
          })),
        };
      },
      deletePhoto: (u) => deleted.push(u),
      onChange: () => undefined,
    });
    await engine.run();
    expect(order).toEqual(["photo", "voice", "post"]);
    expect(deleted.sort()).toEqual(["file:///p1.jpg", "file:///v1.m4a"]);
    expect(await outbox.count()).toBe(0);
  });

  it("no signal during the voice upload: the event stays queued, voice not marked sent", async () => {
    const { outbox, kv } = memoryStores();
    await outbox.add({
      id: "e2",
      payload: "{}",
      signature: "s",
      photoId: null,
      photoUri: null,
      sha256: null,
      voiceId: "v2",
      voiceUri: "file:///v2.m4a",
      voiceSha256: "c".repeat(64),
      createdAt: 1,
    });
    let posted = false;
    const engine = new SyncEngine({
      outbox,
      kv,
      clock: () => ({ bootId: "b", elapsedMs: 10 }),
      isOnline: async () => true,
      uploadPhoto: async () => "ok",
      uploadVoice: async () => {
        throw new TypeError("Network request failed");
      },
      postBatch: async () => {
        posted = true;
        throw new Error("should not post");
      },
      deletePhoto: () => undefined,
      onChange: () => undefined,
      setTimer: () => 0,
      clearTimer: () => undefined,
    });
    await engine.run();
    expect(posted).toBe(false);
    expect(outbox.items[0]).toMatchObject({ id: "e2", voiceUploaded: false, attempts: 1 });
  });
});

describe("patrol card and words", () => {
  it("all rounds done: says so and the button can't be pressed", async () => {
    await render(<PatrolCard done={15} total={15} minutesToNext={0} state="finished" />);
    expect(screen.getByText("All patrols done")).toBeTruthy();
    expect(screen.getByRole("button", { name: "No more patrols this shift" })).toBeDisabled();
  });

  it("French and Krio have every patrol word English has", () => {
    const keys = (o: object, p = ""): string[] =>
      Object.entries(o).flatMap(([k, v]) =>
        typeof v === "object" && v ? keys(v, `${p}${k}.`) : [`${p}${k}`],
      );
    const want = keys(en.patrol).sort();
    expect(keys(fr.patrol).sort()).toEqual(want);
    expect(keys(kri.patrol).sort()).toEqual(want);
  });
});
