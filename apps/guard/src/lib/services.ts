import * as Network from "expo-network";
import * as SQLite from "expo-sqlite";
import { AppState } from "react-native";
import { File } from "expo-file-system";
import type {
  ClockBatchRequest,
  ClockBatchResponse,
  GuardHelp,
  GuardToday,
  IntegrityReport,
  IntegrityResult,
} from "@guardops/shared";
import { GuardDevice } from "../../modules/guard-device";
import { api } from "./api";
import { GOOGLE_CLOUD_PROJECT_NUMBER } from "./config";
import { checkIntegrity, type IntegrityRun } from "./integrity";
import { sqliteStores } from "./outbox";
import { sqlitePingQueue } from "./ping-queue";
import { safeDelete } from "./selfie";
import { appStore } from "./store";
import { SyncEngine } from "./sync";

/** One SQLite file for the queue + small settings. Opened once. */
const db = SQLite.openDatabaseSync("guardops.db");
export const { outbox, kv, ready } = sqliteStores(db);
/** Location points recorded during a shift (Phase 6). */
export const pings = sqlitePingQueue(db, ready);

/** Uploads a prepared photo to private storage through a short-lived link from the API. */
async function uploadSelfie(uri: string, photoId: string, sha256: string): Promise<"ok" | "gone"> {
  const file = new File(uri);
  if (!file.exists) return "gone";
  const link = await api<{ url: string; headers: Record<string, string> }>(
    "POST",
    "/v1/me/selfies",
    { photoId, sha256 },
  );
  const r = await file.upload(link.url, { httpMethod: "PUT", headers: link.headers });
  if (r.status < 200 || r.status >= 300) throw new Error(`selfie upload ${r.status}`);
  return "ok";
}

/** Uploads a patrol voice note (m4a) through a short-lived link from the API (Phase 5). */
async function uploadVoice(uri: string, voiceId: string, sha256: string): Promise<"ok" | "gone"> {
  const file = new File(uri);
  if (!file.exists) return "gone";
  const link = await api<{ url: string; headers: Record<string, string> }>(
    "POST",
    "/v1/me/voice-notes",
    { voiceId, sha256 },
  );
  const r = await file.upload(link.url, { httpMethod: "PUT", headers: link.headers });
  if (r.status < 200 || r.status >= 300) throw new Error(`voice upload ${r.status}`);
  return "ok";
}

/**
 * Registered face photo (D-041): uploaded like a clock-in selfie, then sent for a manager to approve.
 * Needs signal (it's done once, at setup). Throws when it didn't arrive.
 */
export async function submitReferencePhoto(p: {
  uri: string;
  photoId: string;
  sha256: string;
}): Promise<void> {
  if ((await uploadSelfie(p.uri, p.photoId, p.sha256)) === "gone") throw new Error("photo gone");
  await api("POST", "/v1/me/reference-photo", { photoId: p.photoId, sha256: p.sha256 });
  safeDelete(p.uri);
  const t = appStore.get().today;
  if (t) appStore.set({ today: { ...t, referencePhoto: "pending" } });
}

let integrityRun: Promise<IntegrityRun> | null = null;

/** Phone safety check (D-040): at setup (force) and about once a day. Never throws, never blocks. */
export function runIntegrityCheck(opts: { force?: boolean } = {}): Promise<IntegrityRun> {
  integrityRun ??= checkIntegrity(
    {
      kv,
      now: () => Date.now(),
      getNonce: () => api<{ nonce: string; stub: boolean }>("POST", "/v1/me/integrity/nonce", {}),
      requestToken: (nonce) =>
        GuardDevice.requestIntegrityToken(nonce, GOOGLE_CLOUD_PROJECT_NUMBER),
      report: (body: IntegrityReport) => api<IntegrityResult>("POST", "/v1/me/integrity", body),
    },
    opts,
  )
    .catch((): IntegrityRun => ({ ran: false, why: "offline" }))
    .finally(() => {
      integrityRun = null;
    });
  return integrityRun;
}

export const sync = new SyncEngine({
  outbox,
  kv,
  clock: () => ({ bootId: GuardDevice.bootId(), elapsedMs: GuardDevice.elapsedRealtime() }),
  isOnline: async () => {
    const s = await Network.getNetworkStateAsync();
    return s.isConnected === true && s.isInternetReachable !== false;
  },
  uploadPhoto: (item) => uploadSelfie(item.photoUri!, item.photoId!, item.sha256!),
  uploadVoice: (item) => uploadVoice(item.voiceUri!, item.voiceId!, item.voiceSha256!),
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
  void runIntegrityCheck();
  Network.addNetworkStateListener((s) => {
    appStore.set({ online: s.isConnected === true });
    if (s.isConnected) {
      void sync.run();
      void runIntegrityCheck();
    }
  });
  AppState.addEventListener("change", (s) => {
    if (s === "active") {
      void sync.run();
      void runIntegrityCheck();
    }
  });
  setInterval(() => {
    if (appStore.get().pending > 0) void sync.run();
  }, 60_000);
}

const TODAY_KEY = "today.cache";
const HELP_KEY = "help.cache";

/** Who to call or text (Help tab, SOS text fallback) — from the server, else the last copy. */
export async function loadHelp(): Promise<GuardHelp | null> {
  try {
    const h = await api<GuardHelp>("GET", "/v1/me/help");
    await kv.set(HELP_KEY, JSON.stringify(h));
    return h;
  } catch {
    const raw = await kv.get(HELP_KEY);
    return raw ? (JSON.parse(raw) as GuardHelp) : null;
  }
}

/** The last copy of the help numbers, without asking the server (for an SOS with no signal). */
export async function cachedHelp(): Promise<GuardHelp | null> {
  const raw = await kv.get(HELP_KEY);
  return raw ? (JSON.parse(raw) as GuardHelp) : null;
}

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
