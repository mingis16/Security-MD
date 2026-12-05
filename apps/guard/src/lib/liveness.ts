import type { LivenessChallenge } from "@guardops/shared";
import type { FaceInfo } from "../../modules/guard-device";

/**
 * Liveness (spec §9.4): a random challenge checked by on-device face detection. We take a straight
 * photo (the selfie that is sent) and then watch for the challenge in follow-up frames.
 * iOS gives no smile/eye data, so it only gets head turns. Turn direction isn't enforced (front
 * cameras mirror differently across phones) — any clear turn of 20°+ passes.
 */
export const TURN_DEGREES = 20;
export const SMILE_PROBABILITY = 0.7;

export function pickChallenge(
  platform: "android" | "ios",
  random = Math.random,
): LivenessChallenge {
  const options: LivenessChallenge[] =
    platform === "android" ? ["turn_left", "turn_right", "smile"] : ["turn_left", "turn_right"];
  return options[Math.floor(random() * options.length)]!;
}

export type FaceCheck = "ok" | "no_face" | "many_faces" | "too_far" | "not_straight";

/** The first, straight photo: exactly one face, big enough, looking at the camera. */
export function checkStraight(faces: FaceInfo[]): FaceCheck {
  if (faces.length === 0) return "no_face";
  if (faces.length > 1) return "many_faces";
  const f = faces[0]!;
  if (f.width < 0.25) return "too_far";
  if (Math.abs(f.yaw) > 12) return "not_straight";
  return "ok";
}

/** A follow-up frame: one face doing the challenge. */
export function challengeMet(challenge: LivenessChallenge, faces: FaceInfo[]): boolean {
  if (faces.length !== 1) return false;
  const f = faces[0]!;
  switch (challenge) {
    case "turn_left":
    case "turn_right":
      return Math.abs(f.yaw) >= TURN_DEGREES;
    case "smile":
      return (f.smiling ?? 0) >= SMILE_PROBABILITY;
    case "blink":
      return (f.leftEyeOpen ?? 1) < 0.3 && (f.rightEyeOpen ?? 1) < 0.3;
  }
}
