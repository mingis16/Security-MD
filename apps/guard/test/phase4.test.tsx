import { describe, expect, it, jest } from "@jest/globals";
import { GuardEventPayload, INTEGRITY_RECHECK_MS, IntegrityReport } from "@guardops/shared";
import en from "../messages/en.json";
import fr from "../messages/fr.json";
import kri from "../messages/kri.json";
import { buildSignedEvent } from "../src/lib/events";
import { checkIntegrity, INTEGRITY_LAST_KEY, type IntegrityDeps } from "../src/lib/integrity";
import { memoryStores } from "../src/lib/outbox";

const NONCE = "n".repeat(43);

function deps(over: Partial<IntegrityDeps> = {}) {
  const { kv } = memoryStores();
  const reports: IntegrityReport[] = [];
  let now = 1_000_000;
  const d: IntegrityDeps = {
    kv,
    now: () => now,
    getNonce: async () => ({ nonce: NONCE, stub: false }),
    requestToken: async () => "google-token",
    report: async (b) => {
      reports.push(b);
      return { status: "passed", checkedAt: new Date(now).toISOString(), stub: false };
    },
    ...over,
  };
  return { d, kv, reports, advance: (ms: number) => (now += ms) };
}

describe("phone safety check (D-040)", () => {
  it("sends Google's token for the server's nonce, then waits a day before checking again", async () => {
    const { d, reports, advance } = deps();
    expect(await checkIntegrity(d)).toMatchObject({ ran: true, result: { status: "passed" } });
    expect(reports).toEqual([{ outcome: "token", nonce: NONCE, token: "google-token" }]);
    expect(await checkIntegrity(d)).toEqual({ ran: false, why: "recent" });
    advance(INTEGRITY_RECHECK_MS - 1);
    expect(await checkIntegrity(d)).toEqual({ ran: false, why: "recent" });
    advance(1);
    expect((await checkIntegrity(d)).ran).toBe(true);
    expect(reports).toHaveLength(2);
  });

  it("setup forces a check even if one was done recently", async () => {
    const { d, kv, reports } = deps();
    await kv.set(INTEGRITY_LAST_KEY, String(d.now()));
    expect((await checkIntegrity(d, { force: true })).ran).toBe(true);
    expect(reports).toHaveLength(1);
  });

  it("when Google can't answer, it says so (the server only records it) — never blocks", async () => {
    const { d, reports } = deps({
      requestToken: async () => {
        throw new Error("Play services missing");
      },
    });
    expect((await checkIntegrity(d)).ran).toBe(true);
    expect(reports).toEqual([{ outcome: "unavailable", error: "Play services missing" }]);
  });

  it("no signal: nothing is recorded, so it tries again next time", async () => {
    const report = jest.fn(async () => ({ status: "passed" as const, checkedAt: "", stub: false }));
    const { d, kv } = deps({
      getNonce: async () => {
        throw new TypeError("Network request failed");
      },
      report,
    });
    expect(await checkIntegrity(d)).toEqual({ ran: false, why: "offline" });
    expect(report).not.toHaveBeenCalled();
    expect(await kv.get(INTEGRITY_LAST_KEY)).toBeNull();
  });

  it("STUB server (no Google set up yet): doesn't ask Google at all", async () => {
    const requestToken = jest.fn(async () => "x");
    const { d, reports } = deps({
      getNonce: async () => ({ nonce: NONCE, stub: true }),
      requestToken,
    });
    expect(await checkIntegrity(d)).toEqual({ ran: true, result: null });
    expect(requestToken).not.toHaveBeenCalled();
    expect(reports).toHaveLength(0);
  });

  it("every report the app can send is one the server accepts", async () => {
    const { d, reports } = deps({
      requestToken: async () => {
        throw new Error("x".repeat(500));
      },
    });
    await checkIntegrity(d);
    expect(IntegrityReport.safeParse(reports[0]).success).toBe(true);
  });
});

describe("post QR code in the signed event", () => {
  const base = {
    id: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
    type: "CLOCK_IN" as const,
    deviceId: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c",
    assignmentId: null,
    clock: { bootId: "bc:1", elapsedMs: 5 },
    location: null,
    selfie: null,
    offline: false,
    appVersion: "1.0.0",
    phoneNow: new Date("2026-12-05T08:00:00Z"),
  };
  const signer = { sign: async (s: string) => `sig(${s.length})` };

  it("a scanned code is signed with the event and passes the server's rules", async () => {
    const r = await buildSignedEvent(signer, { ...base, qr: "guardops:cp:v1:abc123" });
    expect(JSON.parse(r.payload).qr).toEqual({ code: "guardops:cp:v1:abc123" });
    expect(GuardEventPayload.safeParse(JSON.parse(r.payload)).success).toBe(true);
  });

  it("without a code the event is exactly as before (no qr field)", async () => {
    const r = await buildSignedEvent(signer, base);
    expect("qr" in JSON.parse(r.payload)).toBe(false);
    expect(GuardEventPayload.safeParse(JSON.parse(r.payload)).success).toBe(true);
  });
});

describe("words for the new screens", () => {
  const keysOf = (o: Record<string, unknown>, prefix = ""): string[] =>
    Object.entries(o).flatMap(([k, v]) =>
      v && typeof v === "object"
        ? keysOf(v as Record<string, unknown>, `${prefix}${k}.`)
        : [`${prefix}${k}`],
    );

  it("English, French and Krio have every QR and face-photo word", () => {
    const want = keysOf({ qr: en.qr, refPhoto: en.refPhoto });
    for (const lang of [fr, kri]) {
      const have = keysOf({ qr: lang.qr, refPhoto: lang.refPhoto });
      expect(have.sort()).toEqual([...want].sort());
    }
  });
});
