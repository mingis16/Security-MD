import type {
  EventLocation,
  EventSelfie,
  GuardEventPayload,
  GuardEventType,
  PatrolPayload,
} from "@guardops/shared";
import type { DeviceClock } from "@guardops/shared";

export interface Signer {
  sign(data: string): Promise<string>;
}

/**
 * Builds and signs one event. The signature covers the exact JSON string we send, so the server
 * checks the very bytes the phone signed (spec §9.3).
 */
export async function buildSignedEvent(
  signer: Signer,
  e: {
    id: string;
    type: GuardEventType;
    deviceId: string;
    assignmentId: string | null;
    clock: DeviceClock;
    location: EventLocation | null;
    selfie: EventSelfie | null;
    /** The post's printed code, when the guard scanned it (Phase 4). */
    qr?: string | null;
    /** Patrol details (type PATROL only, Phase 5). */
    patrol?: PatrolPayload | null;
    /** Which presence check this answers (type PRESENCE_CHECK only, Phase 6). */
    presence?: { checkId: string } | null;
    offline: boolean;
    appVersion: string;
    phoneNow: Date;
  },
): Promise<{ payload: string; signature: string; body: GuardEventPayload }> {
  const body: GuardEventPayload = {
    v: 1,
    id: e.id,
    type: e.type,
    deviceId: e.deviceId,
    assignmentId: e.assignmentId,
    clientTime: e.phoneNow.toISOString(),
    clock: e.clock,
    location: e.location,
    selfie: e.selfie,
    // Only present when scanned, so events without a code sign exactly as before.
    ...(e.qr ? { qr: { code: e.qr } } : {}),
    ...(e.patrol ? { patrol: e.patrol } : {}),
    ...(e.presence ? { presence: e.presence } : {}),
    offline: e.offline,
    appVersion: e.appVersion,
  };
  const payload = JSON.stringify(body);
  return { payload, signature: await signer.sign(payload), body };
}
