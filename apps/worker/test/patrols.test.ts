import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { RedisDueIndex, type SortedSetClient } from "../src/patrols/patrol.processor.js";

/** A tiny in-memory stand-in for the three Redis sorted-set commands (with ZADD LT). */
class FakeRedis implements SortedSetClient {
  readonly sets = new Map<string, Map<string, number>>();
  private set(key: string) {
    let s = this.sets.get(key);
    if (!s) this.sets.set(key, (s = new Map()));
    return s;
  }
  async zadd(key: string, ...args: (string | number)[]) {
    const lt = args[0] === "LT";
    const [score, member] = (lt ? args.slice(1) : args) as [number, string];
    const s = this.set(key);
    const cur = s.get(member);
    if (!lt || cur === undefined || score < cur) s.set(member, score);
    return 1;
  }
  async zrangebyscore(
    key: string,
    _min: string | number,
    max: string | number,
    ...args: (string | number)[]
  ) {
    const limit = Number(args[2] ?? Infinity);
    return [...this.set(key).entries()]
      .filter(([, v]) => v <= Number(max))
      .sort((a, b) => a[1] - b[1])
      .slice(0, limit)
      .map(([m]) => m);
  }
  async zrem(key: string, ...members: string[]) {
    for (const m of members) this.set(key).delete(m);
    return members.length;
  }
}

describe("missed-patrol due index (Redis)", () => {
  it("returns only overdue members, earliest first, up to the limit", async () => {
    const idx = new RedisDueIndex(new FakeRedis());
    await idx.add("t:a", new Date(3000));
    await idx.add("t:b", new Date(1000));
    await idx.add("t:c", new Date(9000));
    expect(await idx.due(new Date(5000), 10)).toEqual(["t:b", "t:a"]);
    expect(await idx.due(new Date(5000), 1)).toEqual(["t:b"]);
    await idx.remove("t:b");
    expect(await idx.due(new Date(5000), 10)).toEqual(["t:a"]);
  });

  it("a watch only brings a check forward; a re-schedule after a check moves it later", async () => {
    const redis = new FakeRedis();
    const idx = new RedisDueIndex(redis);
    await idx.watch("t:a", new Date(5000));
    await idx.watch("t:a", new Date(8000)); // later: ignored
    expect(redis.sets.get("guardops:patrol:due")?.get("t:a")).toBe(5000);
    await idx.watch("t:a", new Date(2000)); // earlier: taken
    expect(redis.sets.get("guardops:patrol:due")?.get("t:a")).toBe(2000);
    await idx.add("t:a", new Date(8000));
    expect(redis.sets.get("guardops:patrol:due")?.get("t:a")).toBe(8000);
  });
});
