import * as SecureStore from "expo-secure-store";

/**
 * What stays on the phone between launches, in the OS keystore-backed secure storage:
 * which company/device this phone is bound to, and the long-lived refresh token.
 * The short-lived access token lives only in memory.
 */
export interface DeviceBinding {
  tenantId: string;
  deviceId: string;
  guardName: string;
  companyName: string | null;
}

const BINDING = "guardops.binding";
const REFRESH = "guardops.refresh";
const PIN_CHECK = "guardops.pincheck";

/** Salted SHA-256 of the PIN, so the app can be unlocked with no signal (kept in secure storage). */
export const localPin = {
  get: () => SecureStore.getItemAsync(PIN_CHECK),
  set: (v: string) => SecureStore.setItemAsync(PIN_CHECK, v),
};

export async function loadBinding(): Promise<DeviceBinding | null> {
  const raw = await SecureStore.getItemAsync(BINDING);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as DeviceBinding;
  } catch {
    return null;
  }
}

export async function saveBinding(b: DeviceBinding): Promise<void> {
  await SecureStore.setItemAsync(BINDING, JSON.stringify(b));
}

export const refreshToken = {
  get: () => SecureStore.getItemAsync(REFRESH),
  set: (t: string) => SecureStore.setItemAsync(REFRESH, t),
  clear: () => SecureStore.deleteItemAsync(REFRESH),
};

export async function forgetDevice(): Promise<void> {
  await SecureStore.deleteItemAsync(BINDING);
  await SecureStore.deleteItemAsync(REFRESH);
  await SecureStore.deleteItemAsync(PIN_CHECK);
}
