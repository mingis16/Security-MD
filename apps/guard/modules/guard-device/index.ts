/**
 * JS face of the `GuardDevice` native module (see android/ and ios/). The native part only exists in
 * a real app build (EAS / dev client); in Expo Go, on the web and in Jest it is missing and
 * `isAvailable` is false — the app then refuses to activate rather than run without a hardware key.
 */
import { requireOptionalNativeModule } from "expo-modules-core";

export interface FaceInfo {
  /** Head turn left/right, degrees. */
  yaw: number;
  roll: number;
  /** 0–1, Android only. */
  leftEyeOpen: number | null;
  rightEyeOpen: number | null;
  smiling: number | null;
  /** Face width as a share of the photo width (0–1). */
  width: number;
}

interface GuardDeviceNative {
  hasKey(alias: string): boolean;
  generateKey(alias: string): Promise<{ publicKey: string; strongBox: boolean }>;
  getPublicKey(alias: string): string | null;
  sign(alias: string, data: string): Promise<string>;
  deleteKey(alias: string): void;
  elapsedRealtime(): number;
  bootId(): string;
  detectFaces(uri: string): Promise<FaceInfo[]>;
  requestIntegrityToken(nonce: string, cloudProjectNumber: number): Promise<string>;
}

const native = requireOptionalNativeModule<GuardDeviceNative>("GuardDevice");

export const isAvailable = native != null;

function need(): GuardDeviceNative {
  if (!native) throw new Error("GuardDevice native module is missing (use a real app build)");
  return native;
}

/** The one signing key of this app install. */
export const DEVICE_KEY_ALIAS = "guard-device-key";

export const GuardDevice = {
  hasKey: () => need().hasKey(DEVICE_KEY_ALIAS),
  generateKey: () => need().generateKey(DEVICE_KEY_ALIAS),
  publicKey: () => need().getPublicKey(DEVICE_KEY_ALIAS),
  sign: (data: string) => need().sign(DEVICE_KEY_ALIAS, data),
  deleteKey: () => need().deleteKey(DEVICE_KEY_ALIAS),
  /** Milliseconds since the phone was switched on (keeps counting in sleep; can't be changed). */
  elapsedRealtime: () => Math.floor(need().elapsedRealtime()),
  /** Changes every time the phone restarts. */
  bootId: () => need().bootId(),
  detectFaces: (uri: string) => need().detectFaces(uri),
  /** Play Integrity token for the server's nonce (Android). Throws when Google can't answer. */
  requestIntegrityToken: (nonce: string, cloudProjectNumber: number) =>
    need().requestIntegrityToken(nonce, cloudProjectNumber),
};
