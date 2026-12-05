import * as Crypto from "expo-crypto";
import * as Device from "expo-device";
import { Platform } from "react-native";
import { PHOTO_CONSENT_VERSION } from "@guardops/shared";
import { GuardDevice } from "../../modules/guard-device";
import { ApiError, publicApi } from "./api";
import { APP_VERSION } from "./config";
import { forgetDevice, loadBinding, localPin, refreshToken, saveBinding } from "./secure";
import { appStore } from "./store";

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

async function rememberPin(pin: string): Promise<void> {
  const salt = hex(Crypto.getRandomBytes(16));
  const h = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, `${salt}:${pin}`);
  await localPin.set(`${salt}:${h}`);
}

let localFailures = 0;
let localLockedUntil = 0;

/** Offline unlock: same lock-out rule as the server (5 wrong ⇒ 15 minutes). */
async function checkPinLocally(pin: string): Promise<PinResult> {
  if (Date.now() < localLockedUntil) return "locked";
  const stored = await localPin.get();
  if (!stored) return "offline";
  const [salt, want] = stored.split(":");
  const h = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, `${salt}:${pin}`);
  if (h === want) {
    localFailures = 0;
    return "ok";
  }
  localFailures += 1;
  if (localFailures >= 5) {
    localFailures = 0;
    localLockedUntil = Date.now() + 15 * 60_000;
    return "locked";
  }
  return "wrong";
}

interface SessionResponse {
  accessToken: string;
  refreshToken: string;
  tenantId?: string;
  deviceId?: string;
  user: { id: string; fullName: string; preferredLanguage: string };
}

/**
 * First launch (spec §12.1, §9.3): make a fresh hardware key, send its public half with the
 * activation code and the new PIN. The server binds this phone (and revokes any older one).
 */
export async function activate(code: string, pin: string): Promise<void> {
  const { publicKey } = await GuardDevice.generateKey();
  const r = await publicApi<SessionResponse>("POST", "/v1/auth/guard/activate", {
    code,
    pin,
    device: {
      platform: Platform.OS === "ios" ? "ios" : "android",
      model:
        [Device.manufacturer, Device.modelName].filter(Boolean).join(" ").slice(0, 100) ||
        undefined,
      osVersion: Device.osVersion ?? undefined,
      appVersion: APP_VERSION,
      publicKey,
    },
    photoConsentVersion: PHOTO_CONSENT_VERSION,
  });
  await saveBinding({
    tenantId: r.tenantId!,
    deviceId: r.deviceId!,
    guardName: r.user.fullName,
    companyName: null,
  });
  await refreshToken.set(r.refreshToken);
  await rememberPin(pin);
  appStore.set({ accessToken: r.accessToken, unlocked: true, signedOut: false });
}

export type PinResult = "ok" | "wrong" | "locked" | "replaced" | "offline";

/**
 * Daily sign-in with the PIN on the bound phone. With no signal, the PIN is checked on the phone so
 * the guard can still clock in (events are signed by the device key and sent later).
 */
export async function pinLogin(pin: string): Promise<PinResult> {
  const b = await loadBinding();
  if (!b) return "replaced";
  try {
    const r = await publicApi<SessionResponse>("POST", "/v1/auth/guard/login", {
      tenantId: b.tenantId,
      deviceId: b.deviceId,
      pin,
    });
    await refreshToken.set(r.refreshToken);
    await rememberPin(pin);
    appStore.set({ accessToken: r.accessToken, unlocked: true, signedOut: false });
    return "ok";
  } catch (e) {
    if (!(e instanceof ApiError) || e.status >= 500) {
      const local = await checkPinLocally(pin);
      if (local === "ok") appStore.set({ unlocked: true, signedOut: false });
      return local;
    }
    if (e.code === "ACCOUNT_LOCKED") return "locked";
    if (e.code === "UNAUTHENTICATED") {
      // The phone was replaced or reset by the manager: start again with a new code.
      await forgetDevice();
      return "replaced";
    }
    return "wrong";
  }
}

/** "Lock the app": forget the access token; the PIN is needed again. Queued events stay. */
export function lock(): void {
  appStore.set({ accessToken: null, unlocked: false, signedOut: true });
}
