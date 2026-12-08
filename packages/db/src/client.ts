import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { type SQL, sql } from "drizzle-orm";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";
import * as schema from "./schema";

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface CreateDbOptions {
  connectionString: string;
  max?: number;
  applicationName?: string;
}

export function createDb(opts: CreateDbOptions): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({
    connectionString: opts.connectionString,
    max: opts.max ?? 10,
    application_name: opts.applicationName ?? "guardops",
  });
  return { db: drizzle(pool, { schema }), pool };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` in a transaction scoped to one tenant (spec §7):
 * `SET LOCAL app.tenant_id` so Postgres RLS only exposes that tenant's rows.
 * This is the ONLY way request code should touch tenant tables.
 */
export async function withTenant<T>(
  db: Db,
  tenantId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (!UUID_RE.test(tenantId)) throw new Error("withTenant: tenantId must be a UUID");
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
    return fn(tx);
  });
}

/** UUID v7 (time-ordered) — ids are generated in the app (spec §8). */
export function newId(): string {
  return uuidv7();
}

/**
 * `= ANY($1::uuid[])` with the whole list as ONE parameter. Use it instead of `IN (a, b, …)` for
 * lists that grow with the company: a 5,000-guard month has 150,000 shift ids, which overflows the
 * query builder and Postgres' 65,535-parameter limit (Phase 10 load test, D-115).
 */
export const anyUuid = (ids: readonly string[]): SQL => sql`ANY(${sql.param([...ids])}::uuid[])`;
