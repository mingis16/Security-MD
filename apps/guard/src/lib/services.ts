import * as Network from "expo-network";
import * as SQLite from "expo-sqlite";
import { AppState } from "react-native";
import { File } from "expo-file-system";
import type { ClockBatchRequest, ClockBatchResponse, GuardToday } from "@guardops/shared";
import { GuardDevice } from "../../modules/guard-device";
import { api } from "./api";
import { sqliteStores } from "./outbox";
import { safeDelete } from "./selfie";
import { appStore } from "./store";
import { SyncEngine } from "./sync";

/** One SQLite file for the queue + small settings. Opened once. */
const db = SQLite.openDatabaseSync("guardops.db");
export const { outbox, kv, ready } = sqliteStores(db);

export const sync = new SyncEngine({
  outbox,
  kv,
  clock: () => ({ bootId: GuardDevice.bootId(), elapsedMs: GuardDevice.elapsedRealtime() }),
  isOnline: async () => {
    const s = await Network.getNetworkStateAsync();
    return s.isConnected === true && s.isInternetReachable !== false;
  },
  uploadPhoto: async (item) => {
    const file = new File(item.photoUri!);
    if (!file.exists) return "gone";
    const link = await api<{ url: string; headers: Record<string, string> }>(
      "POST",
      "/v1/me/selfies",
      { photoId: item.photoId, sha256: item.sha256 },
    );
    const r = await file.upload(link.url, { httpMethod: "PUT", headers: link.headers });
    if (r.status < 200 || r.status >= 300) throw new Error(`selfie upload ${r.status}`);
    return "ok";
  },
  postBatch: (body: ClockBatchRequest) => api<ClockBatchResponse>("POST", "/v1/me/clock", body),
  deletePhoto: safeDelete,
  onChange: (s) => appStore.set(s),
});

let started = false;

/** Start background sending: on launch, when the connection comes back, when the app reopens, every minute. */
export function startSync(): void {
  if (started) return;
  started = true;
  void sync.run();
  Network.addNetworkStateListener((s) => {
    appStore.set({ online: s.isConnected === true });
    if (s.isConnected) void sync.run();
  });
  AppState.addEventListener("change", (s) => {
    if (s === "active") void sync.run();
  });
  setInterval(() => {
    if (appStore.get().pending > 0) void sync.run();
  }, 60_000);
}

const TODAY_KEY = "today.cache";

/** Today's shift — from the server when online, else the last copy (so clocking works offline). */
export async function loadToday(): Promise<GuardToday | null> {
  try {
    const t = await api<GuardToday>("GET", "/v1/me/today");
    await kv.set(TODAY_KEY, JSON.stringify(t));
    appStore.set({ today: t });
    return t;
  } catch {
    const raw = await kv.get(TODAY_KEY);
    const t = raw ? (JSON.parse(raw) as GuardToday) : null;
    if (t) appStore.set({ today: t });
    return t;
  }
}
