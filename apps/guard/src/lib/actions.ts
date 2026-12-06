import type {
  EventLocation,
  EventResult,
  EventSelfie,
  GuardEventType,
  PatrolPayload,
} from "@guardops/shared";
import * as Crypto from "expo-crypto";
import { GuardDevice } from "../../modules/guard-device";
import { APP_VERSION } from "./config";
import { buildSignedEvent } from "./events";
import { quickFix } from "./location";
import { loadBinding } from "./secure";
import { outbox, sync } from "./services";
import { appStore } from "./store";

export type SendOutcome = { kind: "answered"; result: EventResult } | { kind: "queued" };

/**
 * Every action goes through the queue (spec §12.1 offline-first): sign → save on the phone → try to
 * send. Waits a few seconds for the server's answer; if there is no signal, it's "saved, will send".
 */
export async function sendEvent(e: {
  type: GuardEventType;
  assignmentId: string | null;
  location: EventLocation | null;
  selfie: (EventSelfie & { uri: string }) | null;
  /** Text of the post's QR code, if scanned. */
  qr?: string | null;
  /** Patrol round (Phase 5): the details go in the signed event; files are uploaded first. */
  patrol?: PatrolPayload | null;
  /** Patrol photo (uploaded like a selfie). */
  photo?: { photoId: string; sha256: string; uri: string } | null;
  /** Patrol voice note. */
  voice?: { voiceId: string; sha256: string; uri: string } | null;
  /** The presence check being answered (Phase 6). */
  presence?: { checkId: string } | null;
  waitMs?: number;
}): Promise<SendOutcome> {
  const binding = await loadBinding();
  if (!binding) throw new Error("not activated");
  const id = Crypto.randomUUID();
  const signed = await buildSignedEvent(GuardDevice, {
    id,
    type: e.type,
    deviceId: binding.deviceId,
    assignmentId: e.assignmentId,
    clock: { bootId: GuardDevice.bootId(), elapsedMs: GuardDevice.elapsedRealtime() },
    location: e.location,
    selfie: e.selfie
      ? {
          photoId: e.selfie.photoId,
          sha256: e.selfie.sha256,
          challenge: e.selfie.challenge,
          passed: e.selfie.passed,
        }
      : null,
    qr: e.qr ?? null,
    patrol: e.patrol ?? null,
    presence: e.presence ?? null,
    offline: !appStore.get().online,
    appVersion: APP_VERSION,
    phoneNow: new Date(),
  });
  await outbox.add({
    id,
    payload: signed.payload,
    signature: signed.signature,
    photoId: e.selfie?.photoId ?? e.photo?.photoId ?? null,
    photoUri: e.selfie?.uri ?? e.photo?.uri ?? null,
    sha256: e.selfie?.sha256 ?? e.photo?.sha256 ?? null,
    voiceId: e.voice?.voiceId ?? null,
    voiceUri: e.voice?.uri ?? null,
    voiceSha256: e.voice?.sha256 ?? null,
    createdAt: Date.now(),
  });
  appStore.set({ pending: await outbox.count() });
  void sync.run();
  const deadline = Date.now() + (e.waitMs ?? 8000);
  while (Date.now() < deadline) {
    const r = sync.results.get(id);
    if (r) return { kind: "answered", result: r };
    await new Promise((res) => setTimeout(res, 300));
  }
  return { kind: "queued" };
}

/**
 * SOS: quick location, no selfie, never blocked. If the server can't be reached in 5 s it stays in the
 * queue, and the caller offers a text message to the supervisor (Phase 7) — `location` is for that SMS.
 */
export async function sendSos(
  assignmentId: string | null,
): Promise<SendOutcome & { location: EventLocation | null }> {
  const location = await quickFix();
  const o = await sendEvent({ type: "SOS", assignmentId, location, selfie: null, waitMs: 5000 });
  return { ...o, location };
}

/** "I'm safe" (Phase 7): answers the "Are you safe?" check; queued like every action. */
export async function sendWellnessAck(assignmentId: string): Promise<SendOutcome> {
  const location = await quickFix();
  return sendEvent({ type: "WELLNESS_ACK", assignmentId, location, selfie: null, waitMs: 5000 });
}
