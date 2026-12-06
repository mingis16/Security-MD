import type * as SQLite from "expo-sqlite";

/**
 * The offline queue (spec §12.1 "offline-first"): every event is written here first — signed, with its
 * UUID — and only removed once the server has answered for it. Survives app restarts and phone reboots.
 */
export interface OutboxItem {
  id: string;
  payload: string;
  signature: string;
  /** Selfie to upload before the event (photo bytes stay on the phone until then). */
  photoId: string | null;
  photoUri: string | null;
  sha256: string | null;
  photoUploaded: boolean;
  /** Patrol voice note to upload before the event (Phase 5). */
  voiceId: string | null;
  voiceUri: string | null;
  voiceSha256: string | null;
  voiceUploaded: boolean;
  createdAt: number;
  attempts: number;
}

/** What a caller gives when queuing an event (the queue fills in the rest). */
export type NewOutboxItem = Omit<
  OutboxItem,
  "attempts" | "photoUploaded" | "voiceUploaded" | "voiceId" | "voiceUri" | "voiceSha256"
> &
  Partial<Pick<OutboxItem, "voiceId" | "voiceUri" | "voiceSha256">>;

export interface Outbox {
  add(item: NewOutboxItem): Promise<void>;
  /** Oldest first. */
  pending(limit: number): Promise<OutboxItem[]>;
  markPhotoUploaded(id: string): Promise<void>;
  markVoiceUploaded(id: string): Promise<void>;
  bumpAttempts(ids: string[]): Promise<void>;
  remove(ids: string[]): Promise<void>;
  count(): Promise<number>;
}

/** Small key-value store next to the queue (time anchor, language, tutorial seen…). */
export interface Kv {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY NOT NULL,
    payload TEXT NOT NULL,
    signature TEXT NOT NULL,
    photo_id TEXT,
    photo_uri TEXT,
    sha256 TEXT,
    photo_uploaded INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
`;

/**
 * Changes to the phone's database, applied once each in order (PRAGMA user_version). Never edit one
 * that has shipped: add a new one.
 */
const MIGRATIONS = [
  // 1 — Phase 5: patrol voice notes.
  `ALTER TABLE outbox ADD COLUMN voice_id TEXT;
   ALTER TABLE outbox ADD COLUMN voice_uri TEXT;
   ALTER TABLE outbox ADD COLUMN voice_sha256 TEXT;
   ALTER TABLE outbox ADD COLUMN voice_uploaded INTEGER NOT NULL DEFAULT 0;`,
  // 2 — Phase 6: location points recorded during a shift, waiting to be sent (ping-queue.ts).
  `CREATE TABLE IF NOT EXISTS pings (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     assignment_id TEXT NOT NULL,
     boot_id TEXT NOT NULL,
     elapsed_ms INTEGER NOT NULL,
     lat REAL NOT NULL,
     lon REAL NOT NULL,
     accuracy_m REAL NOT NULL,
     speed REAL,
     battery INTEGER,
     mocked INTEGER NOT NULL DEFAULT 0,
     batch_id TEXT,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS pings_batch ON pings (batch_id);`,
];

export async function migrate(db: SQLite.SQLiteDatabase): Promise<void> {
  await db.execAsync(SCHEMA);
  const v =
    (await db.getFirstAsync<{ user_version: number }>("PRAGMA user_version"))?.user_version ?? 0;
  for (let i = v; i < MIGRATIONS.length; i++) {
    await db.withTransactionAsync(async () => {
      await db.execAsync(MIGRATIONS[i]!);
      await db.execAsync(`PRAGMA user_version = ${i + 1}`);
    });
  }
}

interface Row {
  id: string;
  payload: string;
  signature: string;
  photo_id: string | null;
  photo_uri: string | null;
  sha256: string | null;
  photo_uploaded: number;
  voice_id: string | null;
  voice_uri: string | null;
  voice_sha256: string | null;
  voice_uploaded: number;
  created_at: number;
  attempts: number;
}

export function sqliteStores(db: SQLite.SQLiteDatabase): {
  outbox: Outbox;
  kv: Kv;
  ready: Promise<void>;
} {
  const ready = migrate(db);
  const marks = (ids: string[]) => ids.map(() => "?").join(",");
  const outbox: Outbox = {
    async add(i) {
      await ready;
      await db.runAsync(
        `INSERT OR IGNORE INTO outbox (id, payload, signature, photo_id, photo_uri, sha256,
           voice_id, voice_uri, voice_sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          i.id,
          i.payload,
          i.signature,
          i.photoId,
          i.photoUri,
          i.sha256,
          i.voiceId ?? null,
          i.voiceUri ?? null,
          i.voiceSha256 ?? null,
          i.createdAt,
        ],
      );
    },
    async pending(limit) {
      await ready;
      const rows = await db.getAllAsync<Row>(
        "SELECT * FROM outbox ORDER BY created_at ASC LIMIT ?",
        [limit],
      );
      return rows.map((r) => ({
        id: r.id,
        payload: r.payload,
        signature: r.signature,
        photoId: r.photo_id,
        photoUri: r.photo_uri,
        sha256: r.sha256,
        photoUploaded: r.photo_uploaded === 1,
        voiceId: r.voice_id,
        voiceUri: r.voice_uri,
        voiceSha256: r.voice_sha256,
        voiceUploaded: r.voice_uploaded === 1,
        createdAt: r.created_at,
        attempts: r.attempts,
      }));
    },
    async markPhotoUploaded(id) {
      await db.runAsync("UPDATE outbox SET photo_uploaded = 1 WHERE id = ?", [id]);
    },
    async markVoiceUploaded(id) {
      await db.runAsync("UPDATE outbox SET voice_uploaded = 1 WHERE id = ?", [id]);
    },
    async bumpAttempts(ids) {
      if (ids.length)
        await db.runAsync(
          `UPDATE outbox SET attempts = attempts + 1 WHERE id IN (${marks(ids)})`,
          ids,
        );
    },
    async remove(ids) {
      if (ids.length) await db.runAsync(`DELETE FROM outbox WHERE id IN (${marks(ids)})`, ids);
    },
    async count() {
      await ready;
      const r = await db.getFirstAsync<{ n: number }>("SELECT COUNT(*) AS n FROM outbox");
      return r?.n ?? 0;
    },
  };
  const kv: Kv = {
    async get(key) {
      await ready;
      const r = await db.getFirstAsync<{ value: string }>("SELECT value FROM kv WHERE key = ?", [
        key,
      ]);
      return r?.value ?? null;
    },
    async set(key, value) {
      await ready;
      await db.runAsync("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", [key, value]);
    },
  };
  return { outbox, kv, ready };
}

/** In-memory versions for tests. */
export function memoryStores(): {
  outbox: Outbox & { items: OutboxItem[] };
  kv: Kv & { map: Map<string, string> };
} {
  const items: OutboxItem[] = [];
  const map = new Map<string, string>();
  return {
    outbox: {
      items,
      async add(i) {
        if (!items.some((x) => x.id === i.id))
          items.push({
            voiceId: null,
            voiceUri: null,
            voiceSha256: null,
            ...i,
            attempts: 0,
            photoUploaded: false,
            voiceUploaded: false,
          });
      },
      async pending(limit) {
        return [...items].sort((a, b) => a.createdAt - b.createdAt).slice(0, limit);
      },
      async markPhotoUploaded(id) {
        const it = items.find((x) => x.id === id);
        if (it) it.photoUploaded = true;
      },
      async markVoiceUploaded(id) {
        const it = items.find((x) => x.id === id);
        if (it) it.voiceUploaded = true;
      },
      async bumpAttempts(ids) {
        for (const it of items) if (ids.includes(it.id)) it.attempts += 1;
      },
      async remove(ids) {
        for (const id of ids) {
          const i = items.findIndex((x) => x.id === id);
          if (i >= 0) items.splice(i, 1);
        }
      },
      async count() {
        return items.length;
      },
    },
    kv: {
      map,
      async get(k) {
        return map.get(k) ?? null;
      },
      async set(k, v) {
        map.set(k, v);
      },
    },
  };
}
