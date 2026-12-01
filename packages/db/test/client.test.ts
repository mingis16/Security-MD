import { describe, expect, it } from "vitest";
import { newId, withTenant, type Db } from "../src/client";

describe("db client helpers", () => {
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
