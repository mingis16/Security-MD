import type {
  ClockBatchRequest,
  ClockBatchResponse,
  DeviceClock,
  EventResult,
} from "@guardops/shared";
import { MAX_EVENTS_PER_BATCH } from "@guardops/shared";
import { saveAnchor } from "./clock";
import type { Kv, Outbox, OutboxItem } from "./outbox";

export interface SyncDeps {
  outbox: Outbox;
  kv: Kv;
  clock: () => DeviceClock;
  isOnline: () => Promise<boolean>;
  /** Upload one queued selfie. Return "gone" if the photo file no longer exists (send the event anyway). */
  uploadPhoto: (item: OutboxItem) => Promise<"ok" | "gone">;
  /** Upload one queued patrol voice note (Phase 5). "gone" = file missing: send the event anyway. */
  uploadVoice?: (item: OutboxItem) => Promise<"ok" | "gone">;
  postBatch: (body: ClockBatchRequest) => Promise<ClockBatchResponse>;
  deletePhoto: (uri: string) => void;
  onChange: (s: {
    pending: number;
    syncing: boolean;
    lastSyncAt?: number;
    online?: boolean;
  }) => void;
  /** Injected for tests. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

const MIN_DELAY = 5_000;
const MAX_DELAY = 5 * 60_000;

/**
 * Sends the offline queue: selfies / patrol photos and voice notes first (each event points at its
 * files), then events in batches of
 * 50, oldest first. Retries with exponential backoff (5 s → 5 min). The server is idempotent, so
 * sending something twice is always safe; an item leaves the queue only when the server answered for it.
 */
export class SyncEngine {
  private busy = false;
  private failures = 0;
  private timer: unknown = null;
  /** The server's answer per event id, for the screen that's waiting on it. */
  readonly results = new Map<string, EventResult>();

  constructor(private readonly d: SyncDeps) {}

  private schedule(ms: number) {
    const set = this.d.setTimer ?? ((fn, t) => setTimeout(fn, t));
    const clear = this.d.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    if (this.timer) clear(this.timer);
    this.timer = set(() => {
      this.timer = null;
      void this.run();
    }, ms);
  }

  /** Try now (after a new event, coming online, opening the app). */
  async run(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    let pending = await this.d.outbox.count();
    this.d.onChange({ pending, syncing: pending > 0 });
    try {
      if (pending === 0) return;
      if (!(await this.d.isOnline())) {
        this.d.onChange({ pending, syncing: false, online: false });
        this.failures += 1;
        this.schedule(this.delay());
        return;
      }
      while (pending > 0) {
        const items = await this.d.outbox.pending(MAX_EVENTS_PER_BATCH);
        for (const it of items) {
          if (it.photoId && !it.photoUploaded) {
            await this.d.uploadPhoto(it); // throws when offline ⇒ caught below, retried later
            await this.d.outbox.markPhotoUploaded(it.id);
          }
          if (it.voiceId && !it.voiceUploaded && this.d.uploadVoice) {
            await this.d.uploadVoice(it);
            await this.d.outbox.markVoiceUploaded(it.id);
          }
        }
        const clock = this.d.clock();
        const res = await this.d.postBatch({
          clock,
          events: items.map((i) => ({ payload: i.payload, signature: i.signature })),
        });
        await saveAnchor(this.d.kv, {
          serverTime: Date.parse(res.serverTime),
          bootId: clock.bootId,
          elapsedMs: clock.elapsedMs,
        });
        // Every answered item leaves the queue: accepted, flagged, rejected (kept on the server as
        // evidence), duplicate (stored before) or invalid (can never succeed).
        const done: string[] = [];
        res.results.forEach((r, i) => {
          const it = items[i];
          if (!it) return;
          done.push(it.id);
          this.results.set(it.id, r);
          if (it.photoUri) this.d.deletePhoto(it.photoUri);
          if (it.voiceUri) this.d.deletePhoto(it.voiceUri);
        });
        await this.d.outbox.remove(done);
        pending = await this.d.outbox.count();
        this.failures = 0;
        this.d.onChange({ pending, syncing: pending > 0, lastSyncAt: Date.now(), online: true });
        if (done.length === 0) break;
      }
    } catch {
      const items = await this.d.outbox.pending(MAX_EVENTS_PER_BATCH);
      await this.d.outbox.bumpAttempts(items.map((i) => i.id));
      this.failures += 1;
      this.d.onChange({ pending: await this.d.outbox.count(), syncing: false });
      this.schedule(this.delay());
    } finally {
      this.busy = false;
    }
  }

  private delay(): number {
    return Math.min(MAX_DELAY, MIN_DELAY * 2 ** Math.max(0, this.failures - 1));
  }
}
