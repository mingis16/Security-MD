/**
 * A fake guard phone for integration tests: a P-256 key like the phone's hardware key, a frozen
 * monotonic clock ("now" = `elapsedMs`), signed events and signed location batches. Events and points
 * can be back-dated on the same boot, exactly like an offline phone sending later.
 */
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import type { GuardEventPayload, PingBatchPayload } from "@guardops/shared";
import request from "supertest";
import type { Actor, client } from "./harness.js";

export const APP_VERSION = "1.1.0";

export class Phone {
  readonly keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  bootId = "boot-1";
  elapsedMs = 50_000_000;
  deviceId = "";
  token = "";

  get publicKey(): string {
    return (this.keys.publicKey.export({ type: "spki", format: "der" }) as Buffer).toString(
      "base64",
    );
  }

  at([lon, lat]: [number, number], fixTime = Date.now(), accuracyM = 12) {
    return { lat, lon, accuracyM, fixTime, mocked: false };
  }

  event(
    at: number,
    where: [number, number],
    p: Partial<GuardEventPayload> & Pick<GuardEventPayload, "type">,
  ): GuardEventPayload {
    const back = Date.now() - at;
    return {
      v: 1,
      id: randomUUID(),
      deviceId: this.deviceId,
      assignmentId: null,
      clientTime: new Date(at).toISOString(),
      clock: { bootId: this.bootId, elapsedMs: this.elapsedMs - back },
      location: this.at(where, at),
      selfie: null,
      offline: back > 30_000,
      appVersion: APP_VERSION,
      ...p,
    };
  }

  signedText(payload: string) {
    return {
      payload,
      signature: sign("sha256", Buffer.from(payload), this.keys.privateKey).toString("base64"),
    };
  }

  signed(e: object) {
    return this.signedText(JSON.stringify(e));
  }

  /** A location batch; each point at a wall time (ms) on this boot. */
  batch(
    assignmentId: string,
    points: { at: number; where: [number, number]; accuracyM?: number; mocked?: boolean }[],
    id: string = randomUUID(),
  ): PingBatchPayload {
    const now = Date.now();
    return {
      v: 1,
      id,
      deviceId: this.deviceId,
      assignmentId,
      bootId: this.bootId,
      clock: { bootId: this.bootId, elapsedMs: this.elapsedMs },
      points: points.map((p) => ({
        elapsedMs: this.elapsedMs - (now - p.at),
        lat: p.where[1],
        lon: p.where[0],
        accuracyM: p.accuracyM ?? 10,
        speed: null,
        battery: 81,
        mocked: p.mocked ?? false,
      })),
      appVersion: APP_VERSION,
    };
  }
}

/** Calls as the phone (Bearer token + app version header). */
export function asPhone(
  http: Parameters<typeof request>[0],
  p: Phone,
  method: "get" | "post",
  url: string,
  body?: object,
) {
  const r = request(http)
    [method](url)
    .set("authorization", `Bearer ${p.token}`)
    .set("x-app-version", APP_VERSION);
  return body ? r.send(body) : r;
}

/** Creates a guard through the admin API and activates `phone` for them. */
export async function newGuard(
  api: ReturnType<typeof client>,
  http: Parameters<typeof request>[0],
  owner: Actor,
  p: Phone,
  g: { fullName: string; badgeNumber: string; homeSiteId: string },
): Promise<string> {
  const created = await api.send(owner, "post", "/v1/staff", g).expect(201);
  const code = await api
    .send(owner, "post", `/v1/staff/${created.body.id}/activation-code`)
    .expect(201);
  const r = await request(http)
    .post("/v1/auth/guard/activate")
    .set("x-app-version", APP_VERSION)
    .send({
      code: code.body.code,
      pin: "2468",
      device: { platform: "android", appVersion: APP_VERSION, publicKey: p.publicKey },
      photoConsentVersion: 1,
    })
    .expect(200);
  p.deviceId = r.body.deviceId;
  p.token = r.body.accessToken;
  return created.body.id as string;
}
