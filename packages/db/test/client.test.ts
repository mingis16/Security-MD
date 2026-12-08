import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { anyUuid, newId, withTenant, type Db } from "../src/client";

describe("db client helpers", () => {
  it("anyUuid() sends a 150,000-id list as ONE parameter (a 5,000-guard month, D-115)", () => {
    const ids = Array.from({ length: 150_000 }, () => newId());
    const q = new PgDialect().sqlToQuery(sql`SELECT 1 WHERE id = ${anyUuid(ids)}`);
    expect(q.sql).toBe("SELECT 1 WHERE id = ANY($1::uuid[])");
    expect(q.params).toHaveLength(1);
    expect(q.params[0]).toHaveLength(150_000);
  });

  it("newId() returns time-ordered UUID v7 values", () => {
    const a = newId();
    const b = newId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a < b).toBe(true);
  });

  it("withTenant() refuses a non-UUID tenant id before touching the database", async () => {
    const fakeDb = {} as Db;
    await expect(withTenant(fakeDb, "1 or 1=1", async () => 1)).rejects.toThrow(/must be a UUID/);
  });
});
