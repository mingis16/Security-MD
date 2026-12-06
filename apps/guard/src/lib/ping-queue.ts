import type * as SQLite from "expo-sqlite";

/** One recorded location, waiting on the phone until the server has it (spec §9.7, §12.1). */
export interface PingRow {
  id: number;
  assignmentId: string;
  bootId: string;
  elapsedMs: number;
  lat: number;
  lon: number;
  accuracyM: number;
  speed: number | null;
  battery: number | null;
  mocked: boolean;
  /** Set when the point is first put in a batch, so a retry re-sends the same batch (stored once). */
  batchId: string | null;
  /** Phone wall clock when recorded (only for dropping very old points). */
  createdAt: number;
}

export type NewPing = Omit<PingRow, "id" | "batchId">;

export interface PingQueue {
  add(p: NewPing): Promise<void>;
  /**
   * The next batch to send: one that was already tried (same id ⇒ the server stores it once), or
   * else up to `max` of the oldest points of one shift and one switch-on, now given `newId`.
   */
  nextBatch(max: number, newId: () => string): Promise<{ batchId: string; rows: PingRow[] } | null>;
  removeBatch(batchId: string): Promise<void>;
  removeAssignment(assignmentId: string): Promise<void>;
  /** Drops points recorded before `before` (ms) and keeps at most `maxRows` newest. */
  prune(before: number, maxRows: number): Promise<void>;
  count(): Promise<number>;
}

interface Row {
  id: number;
  assignment_id: string;
  boot_id: string;
  elapsed_ms: number;
  lat: number;
  lon: number;
  accuracy_m: number;
  speed: number | null;
  battery: number | null;
  mocked: number;
  batch_id: string | null;
  created_at: number;
}

const fromRow = (r: Row): PingRow => ({
  id: r.id,
  assignmentId: r.assignment_id,
  bootId: r.boot_id,
  elapsedMs: r.elapsed_ms,
  lat: r.lat,
  lon: r.lon,
  accuracyM: r.accuracy_m,
  speed: r.speed,
  battery: r.battery,
  mocked: r.mocked === 1,
  batchId: r.batch_id,
  createdAt: r.created_at,
});

/** The queue in the app's SQLite file (table made by outbox.ts migration 2). */
export function sqlitePingQueue(db: SQLite.SQLiteDatabase, ready: Promise<void>): PingQueue {
  return {
    async add(p) {
      await ready;
      await db.runAsync(
        `INSERT INTO pings (assignment_id, boot_id, elapsed_ms, lat, lon, accuracy_m, speed, battery,
           mocked, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          p.assignmentId,
          p.bootId,
          p.elapsedMs,
          p.lat,
          p.lon,
          p.accuracyM,
          p.speed,
          p.battery,
          p.mocked ? 1 : 0,
          p.createdAt,
        ],
      );
    },
    async nextBatch(max, newId) {
      await ready;
      const tried = await db.getFirstAsync<{ batch_id: string }>(
        "SELECT batch_id FROM pings WHERE batch_id IS NOT NULL ORDER BY id LIMIT 1",
      );
      let batchId = tried?.batch_id ?? null;
      if (!batchId) {
        const first = await db.getFirstAsync<Row>("SELECT * FROM pings ORDER BY id LIMIT 1");
        if (!first) return null;
        batchId = newId();
        await db.runAsync(
          `UPDATE pings SET batch_id = ? WHERE id IN (
             SELECT id FROM pings WHERE assignment_id = ? AND boot_id = ? AND batch_id IS NULL
             ORDER BY id LIMIT ?)`,
          [batchId, first.assignment_id, first.boot_id, max],
        );
      }
      const rows = await db.getAllAsync<Row>("SELECT * FROM pings WHERE batch_id = ? ORDER BY id", [
        batchId,
      ]);
      return rows.length ? { batchId, rows: rows.map(fromRow) } : null;
    },
    async removeBatch(batchId) {
      await db.runAsync("DELETE FROM pings WHERE batch_id = ?", [batchId]);
    },
    async removeAssignment(assignmentId) {
      await db.runAsync("DELETE FROM pings WHERE assignment_id = ?", [assignmentId]);
    },
    async prune(before, maxRows) {
      await ready;
      await db.runAsync("DELETE FROM pings WHERE created_at < ?", [before]);
      await db.runAsync(
        "DELETE FROM pings WHERE id NOT IN (SELECT id FROM pings ORDER BY id DESC LIMIT ?)",
        [maxRows],
      );
    },
    async count() {
      await ready;
      return (await db.getFirstAsync<{ n: number }>("SELECT COUNT(*) AS n FROM pings"))?.n ?? 0;
    },
  };
}

/** Same behaviour in memory, for tests. */
export function memoryPingQueue(): PingQueue & { rows: PingRow[] } {
  const rows: PingRow[] = [];
  let seq = 0;
  return {
    rows,
    async add(p) {
      rows.push({ ...p, id: ++seq, batchId: null });
    },
    async nextBatch(max, newId) {
      let batchId = rows.find((r) => r.batchId)?.batchId ?? null;
      if (!batchId) {
        const first = rows[0];
        if (!first) return null;
        batchId = newId();
        rows
          .filter(
            (r) => !r.batchId && r.assignmentId === first.assignmentId && r.bootId === first.bootId,
          )
          .slice(0, max)
          .forEach((r) => (r.batchId = batchId));
      }
      const mine = rows.filter((r) => r.batchId === batchId);
      return mine.length ? { batchId, rows: mine } : null;
    },
    async removeBatch(batchId) {
      for (let i = rows.length - 1; i >= 0; i--)
        if (rows[i]!.batchId === batchId) rows.splice(i, 1);
    },
    async removeAssignment(id) {
      for (let i = rows.length - 1; i >= 0; i--)
        if (rows[i]!.assignmentId === id) rows.splice(i, 1);
    },
    async prune(before, maxRows) {
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.createdAt < before) rows.splice(i, 1);
      if (rows.length > maxRows) rows.splice(0, rows.length - maxRows);
    },
    async count() {
      return rows.length;
    },
  };
}
