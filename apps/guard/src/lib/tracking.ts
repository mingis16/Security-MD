import {
  classifyPoint,
  distanceToPolygonM,
  type GeoPolygon,
  keepPoint,
  MAX_PING_AGE_MS,
  MAX_PINGS_PER_BATCH,
  type PingBatchPayload,
  type PingBatchRequest,
  type PingBatchResponse,
} from "@guardops/shared";
import type { Kv } from "./outbox";
import type { PingQueue } from "./ping-queue";

/**
 * Live tracking on the phone (spec §9.7, §12.1). The OS hands us GPS fixes about every 30 s while the
 * shift's foreground service runs (the "Sharing location" notification). We keep only fixes that say
 * something new (moved, or a 2½-minute heartbeat), store them in SQLite, and send signed batches every
 * `uploadEverySeconds` — at once when the guard steps outside the site. Nothing is recorded outside a
 * clocked-in shift: the server answers "stopped" and the phone stops and deletes its points.
 *
 * Kept free of native modules so it can be tested; tracking-task.ts wires it to the phone.
 */

/** What the tracking task needs to know, saved on the phone (the task may run with the app closed). */
export interface TrackContext {
  assignmentId: string;
  siteName: string;
  boundary: GeoPolygon;
  bufferM: number;
  uploadEverySeconds: number;
  warnOutside: boolean;
  graceMinutes: number;
  /** Shift end (ms). Recording stops an hour after it, clocked out or not (privacy). */
  endAt: number;
}

interface TrackState {
  /** Last kept point; its monotonic time only means something on the same switch-on. */
  last: { lat: number; lon: number; elapsedMs: number; bootId: string } | null;
  /** Monotonic time of the last good upload. */
  lastUploadAt: number | null;
  outside: boolean;
}

export interface Fix {
  lat: number;
  lon: number;
  accuracyM: number;
  /** m/s; negative or null when the phone doesn't know. */
  speed: number | null;
  /** Wall-clock time of the fix (ms). */
  timestamp: number;
  mocked: boolean;
}

export type FlushResult = "sent" | "nothing" | "offline" | "stopped" | "error";

export interface TrackingDeps {
  queue: PingQueue;
  kv: Kv;
  /** Monotonic ms since switch-on, and the switch-on id. */
  elapsed(): number;
  bootId(): string;
  now(): number;
  uuid(): string;
  appVersion: string;
  deviceId(): Promise<string | null>;
  sign(data: string): Promise<string>;
  post(body: PingBatchRequest): Promise<PingBatchResponse>;
  isOnline(): Promise<boolean>;
  battery(): Promise<number | null>;
  /** Show (true) or clear (false) the "You are outside your site" warning on the phone. */
  warnOutside(ctx: TrackContext, on: boolean): Promise<void>;
  /** The shift is over for tracking: stop the location service. */
  stopService(): Promise<void>;
  /** The server asked for a presence check (or none is open any more). */
  presenceCheck(c: PingBatchResponse["presenceCheck"]): Promise<void>;
  /** A 4xx that can never succeed (the batch is dropped) — true for those statuses. */
  isPermanentError(e: unknown): boolean;
}

const CTX_KEY = "tracking.ctx";
const STATE_KEY = "tracking.state";
/** Safety cap on stored points (~3 days at the heartbeat rate). */
const MAX_ROWS = 5000;
/** Batches per flush (more waits for the next upload). */
const MAX_BATCHES_PER_FLUSH = 5;
/** Recording stops this long after the shift's end. */
export const AFTER_SHIFT_MS = 60 * 60_000;

export class TrackingEngine {
  private flushing: Promise<FlushResult> | null = null;

  constructor(private readonly d: TrackingDeps) {}

  async context(): Promise<TrackContext | null> {
    const raw = await this.d.kv.get(CTX_KEY);
    return raw ? (JSON.parse(raw) as TrackContext) : null;
  }

  async setContext(ctx: TrackContext | null): Promise<void> {
    await this.d.kv.set(CTX_KEY, ctx ? JSON.stringify(ctx) : "");
    if (!ctx) await this.d.kv.set(STATE_KEY, "");
  }

  private async state(): Promise<TrackState> {
    const raw = await this.d.kv.get(STATE_KEY);
    return raw
      ? (JSON.parse(raw) as TrackState)
      : { last: null, lastUploadAt: null, outside: false };
  }

  private saveState(s: TrackState): Promise<void> {
    return this.d.kv.set(STATE_KEY, JSON.stringify(s));
  }

  /** New fixes from the OS. Keeps the useful ones; sends when it's time (or at once on leaving). */
  async record(fixes: readonly Fix[]): Promise<void> {
    const ctx = await this.context();
    if (!ctx) return this.d.stopService(); // nothing to track (e.g. after clock-out)
    const now = this.d.now();
    if (now > ctx.endAt + AFTER_SHIFT_MS) {
      await this.flush();
      return this.end(ctx);
    }
    const s = await this.state();
    const battery = await this.d.battery();
    const elapsedNow = this.d.elapsed();
    const bootId = this.d.bootId();
    if (s.last && s.last.bootId !== bootId) s.last = null; // the phone restarted
    let changedSide = false;
    for (const f of [...fixes].sort((a, b) => a.timestamp - b.timestamp)) {
      // The fix's age, measured on the wall clock, moved onto the monotonic clock.
      const elapsedMs = Math.max(0, Math.round(elapsedNow - Math.max(0, now - f.timestamp)));
      const p = { lat: f.lat, lon: f.lon, elapsedMs, accuracyM: f.accuracyM };
      if (s.last && elapsedMs <= s.last.elapsedMs) continue; // old or repeated fix
      const side = f.mocked
        ? "unsure"
        : classifyPoint(distanceToPolygonM([f.lon, f.lat], ctx.boundary), f.accuracyM, ctx.bufferM);
      const crossed = (side === "outside" && !s.outside) || (side === "inside" && s.outside);
      if (!keepPoint(s.last, p) && !crossed) continue;
      await this.d.queue.add({
        assignmentId: ctx.assignmentId,
        bootId,
        elapsedMs,
        lat: f.lat,
        lon: f.lon,
        accuracyM: Math.round(f.accuracyM * 10) / 10,
        speed: f.speed !== null && f.speed >= 0 ? Math.min(200, f.speed) : null,
        battery,
        mocked: f.mocked,
        createdAt: now,
      });
      s.last = { lat: f.lat, lon: f.lon, elapsedMs, bootId };
      if (crossed) {
        changedSide = true;
        s.outside = side === "outside";
        if (ctx.warnOutside) await this.d.warnOutside(ctx, s.outside);
      }
    }
    await this.saveState(s);
    await this.d.queue.prune(now - MAX_PING_AGE_MS, MAX_ROWS);
    const due =
      s.lastUploadAt === null || elapsedNow - s.lastUploadAt >= ctx.uploadEverySeconds * 1000;
    if (changedSide || due) await this.flush();
  }

  /** Sends what is waiting (one flush at a time). */
  flush(): Promise<FlushResult> {
    this.flushing ??= this.doFlush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async doFlush(): Promise<FlushResult> {
    if (!(await this.d.isOnline())) return "offline";
    const deviceId = await this.d.deviceId();
    if (!deviceId) return "error";
    let sent = 0;
    for (let i = 0; i < MAX_BATCHES_PER_FLUSH; i++) {
      const b = await this.d.queue.nextBatch(MAX_PINGS_PER_BATCH, () => this.d.uuid());
      if (!b) break;
      const first = b.rows[0]!;
      const body: PingBatchPayload = {
        v: 1,
        id: b.batchId,
        deviceId,
        assignmentId: first.assignmentId,
        bootId: first.bootId,
        clock: { bootId: this.d.bootId(), elapsedMs: this.d.elapsed() },
        points: b.rows.map((r) => ({
          elapsedMs: r.elapsedMs,
          lat: r.lat,
          lon: r.lon,
          accuracyM: r.accuracyM,
          speed: r.speed,
          battery: r.battery,
          mocked: r.mocked,
        })),
        appVersion: this.d.appVersion,
      };
      const payload = JSON.stringify(body);
      let res: PingBatchResponse;
      try {
        res = await this.d.post({ payload, signature: await this.d.sign(payload) });
      } catch (e) {
        if (this.d.isPermanentError(e)) {
          await this.d.queue.removeBatch(b.batchId); // can never be accepted: don't block the rest
          continue;
        }
        return sent ? "sent" : "error"; // offline / server trouble: keep it for next time
      }
      if (res.status === "stopped") {
        await this.d.queue.removeAssignment(first.assignmentId);
        const ctx = await this.context();
        if (ctx?.assignmentId === first.assignmentId) {
          await this.end(ctx);
          return "stopped";
        }
        continue;
      }
      await this.d.queue.removeBatch(b.batchId);
      sent++;
      const s = await this.state();
      s.lastUploadAt = this.d.elapsed();
      await this.saveState(s);
      await this.d.presenceCheck(res.presenceCheck);
      const ctx = await this.context();
      if (ctx && ctx.uploadEverySeconds !== res.uploadEverySeconds)
        await this.setContext({ ...ctx, uploadEverySeconds: res.uploadEverySeconds });
    }
    return sent ? "sent" : "nothing";
  }

  /** Stops tracking for this shift: clears the warning, the context and the service. */
  async end(ctx?: TrackContext | null): Promise<void> {
    const c = ctx ?? (await this.context());
    if (c && (await this.state()).outside && c.warnOutside) await this.d.warnOutside(c, false);
    await this.setContext(null);
    await this.d.presenceCheck(null);
    await this.d.stopService();
  }
}
