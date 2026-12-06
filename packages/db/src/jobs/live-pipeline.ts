/**
 * The live map pipeline (spec §4, §15), framework-free so the worker runs it and tests can drive it:
 *
 *   phone → API (checks, XADD) → Redis Stream `guardops:pings` → PingConsumer (this file)
 *     → ingestPingBatches (Postgres) → LivePublisher → latest-position hash + Socket.IO rooms
 *
 * - The stream is read through a consumer group, so several workers can share it. An entry is only
 *   acknowledged (and deleted) after its points are stored; a crash means it is read again, which is
 *   harmless (ingestion ignores duplicates). Entries left unacknowledged by a dead worker are taken over
 *   after a minute (XAUTOCLAIM). An entry that keeps failing is moved to a small "dead" stream after
 *   five tries so it cannot block the rest.
 * - Map updates go out at most once per guard every 5 s; a change of state (left site, tracking lost,
 *   clock-in/out, SOS) goes out at once.
 */
import {
  LIVE_EVENTS,
  LIVE_THROTTLE_MS,
  type LiveAlertEvent,
  type LiveDelta,
  liveHashKey,
  liveRooms,
  PING_STREAM_GROUP,
  PING_STREAM_KEY,
  PingStreamEntry,
} from "@guardops/shared";
import type { Db } from "../client";
import type { DueIndex } from "./patrols";
import { ingestPingBatches, type TrackingChanges } from "./tracking";

/** Where entries that failed five times go (capped, and the key expires a week after its last write). */
export const PING_DEAD_KEY = "guardops:pings:dead";
const DEAD_MAXLEN = 10_000;
const DEAD_TTL_MS = 7 * 24 * 3600_000;
/** The latest-position hash expires a day after its last write (a quiet company leaves nothing behind). */
const LIVE_HASH_TTL_MS = 24 * 3600_000;

/** Sends one event to the union of some rooms (Socket.IO Redis emitter in the worker). */
export interface LiveEmitter {
  emit(rooms: string[], event: string, data: unknown): void;
}

/** The Redis commands the pipeline uses (ioredis has them all; tests may fake them). */
export interface PipelineRedis {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
  xgroup(...args: (string | number)[]): Promise<unknown>;
  xreadgroup(...args: (string | number)[]): Promise<unknown>;
  xautoclaim(...args: (string | number)[]): Promise<unknown>;
  xack(key: string, group: string, ...ids: string[]): Promise<unknown>;
  xdel(key: string, ...ids: string[]): Promise<unknown>;
  xadd(...args: (string | number)[]): Promise<unknown>;
  pexpire(key: string, ms: number): Promise<unknown>;
}

type TenantDelta = LiveDelta & { tenantId: string };

const isStateChange = (d: LiveDelta) =>
  d.zone !== undefined ||
  d.tracking !== undefined ||
  d.clockedInAt !== undefined ||
  d.clockedOutAt !== undefined ||
  d.sosAt !== undefined;

/** Later fields win; `acceptedAt` keeps the oldest so the measured delay is honest. */
function mergeDelta(a: TenantDelta, b: TenantDelta): TenantDelta {
  if (a.assignmentId !== b.assignmentId) return b;
  const acceptedAt = a.acceptedAt ?? b.acceptedAt;
  return { ...a, ...b, ...(acceptedAt && { acceptedAt }) };
}

/**
 * At most one map update per guard every `gapMs`; state changes skip the wait. Position updates that
 * arrive inside the gap are merged and sent by `flush` when the gap is over (spec §15).
 */
export class LiveThrottle {
  private readonly last = new Map<string, number>();
  private readonly pending = new Map<string, TenantDelta>();

  constructor(private readonly gapMs = LIVE_THROTTLE_MS) {}

  offer(d: TenantDelta, now: number): TenantDelta[] {
    const k = `${d.tenantId}:${d.guardId}`;
    const held = this.pending.get(k);
    const merged = held ? mergeDelta(held, d) : d;
    const last = this.last.get(k);
    if (isStateChange(merged) || last === undefined || now - last >= this.gapMs) {
      this.pending.delete(k);
      this.last.set(k, now);
      return [merged];
    }
    this.pending.set(k, merged);
    return [];
  }

  /** Held updates whose gap is over. Also forgets guards not seen for 10 minutes (memory). */
  flush(now: number): TenantDelta[] {
    const out: TenantDelta[] = [];
    for (const [k, d] of this.pending) {
      if (now - (this.last.get(k) ?? 0) >= this.gapMs) {
        out.push(d);
        this.pending.delete(k);
        this.last.set(k, now);
      }
    }
    for (const [k, t] of this.last)
      if (now - t > 10 * 60_000 && !this.pending.has(k)) this.last.delete(k);
    return out;
  }

  get held(): number {
    return this.pending.size;
  }
}

/** Merges new fields into the guard's latest-position entry (keeps the old position if none is new). */
const MERGE_LATEST = `
local cur = redis.call('HGET', KEYS[1], ARGV[1])
local v = cjson.decode(ARGV[2])
if cur then
  local ok, c = pcall(cjson.decode, cur)
  if ok and type(c) == 'table' and c.assignmentId == v.assignmentId then
    for k, x in pairs(v) do c[k] = x end
    v = c
  end
end
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(v))
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1`;

/** Removes the guard's entry only if it still belongs to the given shift. */
const DROP_LATEST = `local v = redis.call('HGET', KEYS[1], ARGV[1]) if v and string.find(v, ARGV[2], 1, true) then return redis.call('HDEL', KEYS[1], ARGV[1]) end return 0`;

type Changes = Pick<TrackingChanges, "deltas" | "alerts" | "resolved"> &
  Partial<Pick<TrackingChanges, "watch" | "latest">>;

/** Writes what changed to Redis (latest positions, due index) and pushes it to the map. */
export class LivePublisher {
  constructor(
    private readonly redis: Pick<PipelineRedis, "eval">,
    private readonly emitter: LiveEmitter,
    private readonly index: DueIndex | null,
    private readonly throttle = new LiveThrottle(),
  ) {}

  /** Best effort: Redis trouble is reported to `onError` and never undoes stored data. */
  async publish(
    c: Changes,
    now = Date.now(),
    onError: (err: Error, what: string) => void = () => {},
  ): Promise<void> {
    const writes: Promise<unknown>[] = [];
    for (const l of c.latest ?? []) {
      const key = liveHashKey(l.tenantId);
      writes.push(
        (l.value
          ? this.redis.eval(
              MERGE_LATEST,
              1,
              key,
              l.guardId,
              JSON.stringify(l.value),
              LIVE_HASH_TTL_MS,
            )
          : Promise.resolve()
        ).catch((err: Error) => onError(err, "latest position")),
      );
    }
    if (this.index) {
      const index = this.index;
      for (const w of c.watch ?? [])
        writes.push(
          (w.at ? index.add(w.member, w.at) : index.remove(w.member)).catch((err: Error) =>
            onError(err, "due index"),
          ),
        );
    }
    await Promise.all(writes);

    this.send(c.deltas.flatMap((d) => this.throttle.offer(d, now)));
    for (const a of c.alerts)
      this.alert(a.tenantId, {
        alertId: a.alertId,
        kind: a.kind,
        priority: a.priority,
        siteId: a.siteId,
        guardId: a.guardId,
        assignmentId: a.assignmentId,
        at: a.createdAt,
        resolved: false,
      });
    for (const a of c.resolved)
      this.alert(a.tenantId, {
        alertId: a.alertId,
        kind: a.kind,
        priority: a.priority,
        siteId: a.siteId,
        guardId: a.guardId,
        assignmentId: a.assignmentId,
        at: a.resolvedAt,
        resolved: true,
      });
  }

  /** Sends held position updates whose 5 s gap is over (call about once a second). */
  flush(now = Date.now()): number {
    const list = this.throttle.flush(now);
    this.send(list);
    return list.length;
  }

  /** Removes a guard's latest position when their shift ends. */
  async drop(tenantId: string, guardId: string, assignmentId: string): Promise<void> {
    await this.redis.eval(DROP_LATEST, 1, liveHashKey(tenantId), guardId, assignmentId);
  }

  private send(list: TenantDelta[]): void {
    const groups = new Map<string, { tenantId: string; siteId: string; items: LiveDelta[] }>();
    for (const { tenantId, ...d } of list) {
      const k = `${tenantId}:${d.siteId}`;
      const g = groups.get(k) ?? { tenantId, siteId: d.siteId, items: [] };
      g.items.push(d);
      groups.set(k, g);
    }
    for (const g of groups.values())
      this.emitter.emit(
        [liveRooms.tenant(g.tenantId), liveRooms.site(g.tenantId, g.siteId)],
        LIVE_EVENTS.guards,
        g.items,
      );
  }

  private alert(tenantId: string, e: LiveAlertEvent): void {
    this.emitter.emit(
      [liveRooms.tenant(tenantId), liveRooms.site(tenantId, e.siteId)],
      LIVE_EVENTS.alert,
      e,
    );
  }
}

type StreamEntry = [id: string, fields: string[] | null];

function field(fields: string[], name: string): string | null {
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i] === name) return fields[i + 1]!;
  return null;
}

export interface PingConsumerOptions {
  /** This worker's name in the consumer group (unique per process). */
  consumer: string;
  count?: number;
  blockMs?: number;
  /** Unacknowledged this long ⇒ another consumer may take it over. */
  claimIdleMs?: number;
  maxAttempts?: number;
  onError?: (err: Error, what: string) => void;
  /** Called after each handled group: alerts raised etc. (the worker logs the STUB pushes). */
  onChanges?: (c: TrackingChanges & { stored: number }) => void;
}

export interface ConsumerStats {
  batches: number;
  stored: number;
  failed: number;
  dead: number;
  /** Largest delay seen between the API accepting a batch and it being stored (ms). */
  maxLagMs: number;
}

/** Reads accepted location batches from the Redis Stream and stores them (see file header). */
export class PingConsumer {
  private readonly attempts = new Map<string, number>();
  readonly stats: ConsumerStats = { batches: 0, stored: 0, failed: 0, dead: 0, maxLagMs: 0 };
  private readonly o: Required<Omit<PingConsumerOptions, "onChanges">> &
    Pick<PingConsumerOptions, "onChanges">;

  /**
   * @param reader a connection used only for the blocking read (it is held while waiting)
   * @param redis  a normal connection for everything else
   */
  constructor(
    private readonly appDb: Db,
    private readonly reader: Pick<PipelineRedis, "xreadgroup">,
    private readonly redis: PipelineRedis,
    private readonly publisher: LivePublisher,
    opts: PingConsumerOptions,
  ) {
    this.o = {
      // Small reads: a group is stored in one transaction per company and published when it ends,
      // so smaller groups reach the map sooner (1,000-guard burst test: p95 well under 5 s).
      count: 100,
      blockMs: 2000,
      claimIdleMs: 60_000,
      maxAttempts: 5,
      onError: () => {},
      ...opts,
    };
  }

  /** Creates the consumer group (reading from the start, so batches queued before it are kept). */
  async ensureGroup(): Promise<void> {
    try {
      await this.redis.xgroup("CREATE", PING_STREAM_KEY, PING_STREAM_GROUP, "0", "MKSTREAM");
    } catch (err) {
      if (!/BUSYGROUP/.test((err as Error).message)) throw err;
    }
  }

  /** Waits up to `blockMs` for new batches and handles them. Returns how many entries were read. */
  async readNew(): Promise<number> {
    const res = (await this.reader.xreadgroup(
      "GROUP",
      PING_STREAM_GROUP,
      this.o.consumer,
      "COUNT",
      this.o.count,
      "BLOCK",
      this.o.blockMs,
      "STREAMS",
      PING_STREAM_KEY,
      ">",
    )) as [string, StreamEntry[]][] | null;
    const entries = res?.[0]?.[1] ?? [];
    if (entries.length) await this.handle(entries);
    return entries.length;
  }

  /** Takes over entries that another (crashed) consumer, or an earlier failure, left behind. */
  async claimStale(): Promise<number> {
    let cursor = "0-0";
    let n = 0;
    do {
      const res = (await this.redis.xautoclaim(
        PING_STREAM_KEY,
        PING_STREAM_GROUP,
        this.o.consumer,
        this.o.claimIdleMs,
        cursor,
        "COUNT",
        this.o.count,
      )) as [string, StreamEntry[], string[]?];
      cursor = res[0];
      const entries = res[1].filter(([, f]) => f !== null);
      if (entries.length) await this.handle(entries);
      n += entries.length;
    } while (cursor !== "0-0");
    return n;
  }

  /** Handles read entries: store, publish, then acknowledge. */
  async handle(entries: StreamEntry[], now = new Date()): Promise<void> {
    const good: { id: string; entry: PingStreamEntry; raw: string }[] = [];
    for (const [id, fields] of entries) {
      const raw = fields ? field(fields, "b") : null;
      let entry: PingStreamEntry | null;
      try {
        entry = raw ? PingStreamEntry.parse(JSON.parse(raw)) : null;
      } catch {
        entry = null;
      }
      if (entry && raw) good.push({ id, entry, raw });
      else await this.bury(id, raw ?? "", new Error("unreadable stream entry"));
    }
    if (!good.length) return;
    try {
      await this.ingest(good, now);
    } catch (err) {
      // One bad batch must not hold up the others: try them one by one.
      if (good.length === 1) return this.failed(good[0]!, err as Error);
      for (const g of good) {
        try {
          await this.ingest([g], now);
        } catch (e) {
          await this.failed(g, e as Error);
        }
      }
    }
  }

  private async ingest(list: { id: string; entry: PingStreamEntry }[], now: Date): Promise<void> {
    const changes = await ingestPingBatches(
      this.appDb,
      list.map((g) => g.entry),
      now,
    );
    await this.publisher.publish(changes, now.getTime(), this.o.onError);
    await this.done(list.map((g) => g.id));
    this.stats.batches += list.length;
    this.stats.stored += changes.stored;
    for (const g of list) {
      this.attempts.delete(g.id);
      const lag = Date.now() - new Date(g.entry.acceptedAt).getTime();
      if (lag > this.stats.maxLagMs) this.stats.maxLagMs = lag;
    }
    this.o.onChanges?.(changes);
  }

  private async failed(g: { id: string; raw: string }, err: Error): Promise<void> {
    this.stats.failed++;
    const n = (this.attempts.get(g.id) ?? 0) + 1;
    if (n >= this.o.maxAttempts) {
      this.attempts.delete(g.id);
      await this.bury(g.id, g.raw, err);
    } else {
      this.attempts.set(g.id, n);
      this.o.onError(err, `location batch ${g.id} (try ${n})`); // stays pending: claimed again later
    }
  }

  /** Moves an entry to the dead stream and acknowledges it, so it stops being retried. */
  private async bury(id: string, raw: string, err: Error): Promise<void> {
    this.stats.dead++;
    this.o.onError(err, `location batch ${id} moved to ${PING_DEAD_KEY}`);
    await this.redis.xadd(
      PING_DEAD_KEY,
      "MAXLEN",
      "~",
      DEAD_MAXLEN,
      "*",
      "id",
      id,
      "error",
      err.message.slice(0, 500),
      "b",
      raw,
    );
    await this.redis.pexpire(PING_DEAD_KEY, DEAD_TTL_MS);
    await this.done([id]);
  }

  private async done(ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.redis.xack(PING_STREAM_KEY, PING_STREAM_GROUP, ...ids);
    await this.redis.xdel(PING_STREAM_KEY, ...ids);
  }
}
