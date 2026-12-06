/* eslint-disable no-console -- a command-line tool: printing to the terminal is its job */
/**
 * Guard simulator.
 *
 *   pnpm simulate patrols [--guards 1000] [--seed 42]
 *     Plans one 8-hour shift of patrols for N guards (mixed behaviours) and prints what the server
 *     should count. The same plan is played into the real patrol engine by
 *     apps/api/test/phase5-simulator.int.test.ts, which checks every guard's counts.
 *
 *   pnpm simulate live [--guards 50] [--api http://localhost:4000] [--keys .sim/demo-keys.json]
 *                      [--upload-every 120] [--sample 30] [--minutes 0] [--clock-out]
 *     Simulated guard phones against a running API, in real time (run `pnpm db:seed` first, and start
 *     the API with RATE_LIMITS=off). Open the Live Map to watch them. Ctrl+C stops (with --clock-out,
 *     every phone on duty clocks out first). The 1,000-guard latency check is
 *     apps/api/test/live-pipeline.int.test.ts.
 *
 * STUB: k6 load tests (spec §13).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { LIVE_DEFAULTS, LiveSim, type SimKeyFile } from "./live.js";
import { planPatrols, summarise } from "./patrols.js";

const [mode, ...rest] = process.argv.slice(2).filter((a) => a !== "--");
const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return v !== undefined && Number.isFinite(n) ? n : fallback;
};

if (mode === "patrols") {
  const { values: a } = parseArgs({
    args: rest,
    options: { guards: { type: "string" }, seed: { type: "string" } },
  });
  const guards = num(a.guards, 1000);
  const startAt = new Date(Date.UTC(2026, 0, 5, 6, 0));
  const plan = planPatrols({
    guards,
    seed: num(a.seed, 42),
    config: {
      startAt,
      endAt: new Date(startAt.getTime() + 8 * 3600_000),
      intervalMinutes: 30,
      earlyWindowMinutes: 5,
      graceMinutes: 10,
    },
  });
  const rows = [...summarise(plan).entries()].map(([behaviour, s]) => ({ behaviour, ...s }));
  console.table(rows);
  console.log(
    `${plan.reduce((n, g) => n + g.ticks.length, 0)} ticks planned for ${guards} guards.`,
  );
} else if (mode === "live") {
  const { values: a } = parseArgs({
    args: rest,
    options: {
      guards: { type: "string" },
      api: { type: "string", default: process.env.SIM_API_URL ?? "http://localhost:4000" },
      keys: { type: "string", default: ".sim/demo-keys.json" },
      "upload-every": { type: "string" },
      sample: { type: "string" },
      minutes: { type: "string" },
      "leave-share": { type: "string" },
      "silent-share": { type: "string" },
      "no-sos": { type: "boolean", default: false },
      "clock-out": { type: "boolean", default: false },
      seed: { type: "string" },
    },
  });
  const repoRoot = resolve(import.meta.dirname, "../../..");
  let keys: SimKeyFile;
  try {
    keys = JSON.parse(readFileSync(resolve(repoRoot, a.keys), "utf8")) as SimKeyFile;
  } catch {
    console.error(`No phone keys at ${a.keys}. Run \`pnpm db:seed\` first.`);
    process.exit(1);
  }
  const sim = new LiveSim({
    ...LIVE_DEFAULTS,
    api: a.api.replace(/\/$/, ""),
    keys,
    guards: num(a.guards, LIVE_DEFAULTS.guards),
    sampleSeconds: num(a.sample, LIVE_DEFAULTS.sampleSeconds),
    uploadEverySeconds: a["upload-every"] ? num(a["upload-every"], 120) : undefined,
    leaveShare: num(a["leave-share"], LIVE_DEFAULTS.leaveShare),
    silentShare: num(a["silent-share"], LIVE_DEFAULTS.silentShare),
    sosAfterSeconds: a["no-sos"] ? null : LIVE_DEFAULTS.sosAfterSeconds,
    seed: num(a.seed, LIVE_DEFAULTS.seed),
    log: (line) => console.log(line),
  });
  const kinds: Record<string, number> = {};
  for (const p of sim.phones) kinds[p.behaviour] = (kinds[p.behaviour] ?? 0) + 1;
  console.log(`Starting ${sim.phones.length} phones against ${a.api}:`, kinds);
  const print = () => {
    const s = sim.stats();
    const ph = s.phones;
    console.log(
      `${new Date().toISOString().slice(11, 19)}  on duty ${ph.tracking}  waiting ${ph.waiting}  ` +
        `signing in ${ph.signing_in}  silent ${ph.silent}  done ${ph.done}  failed ${ph.failed}  |  ` +
        `${s.batches} batches, ${s.points} points, clock-ins ${JSON.stringify(s.clockIns)}, ` +
        `SOS ${s.sos}, errors ${s.errors}`,
    );
  };
  const timer = setInterval(print, 15_000);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    console.log(a["clock-out"] ? "Stopping: clocking out phones on duty…" : "Stopping…");
    await sim.stop(a["clock-out"]);
    print();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  const minutes = num(a.minutes, 0);
  if (minutes > 0) setTimeout(() => void stop(), minutes * 60_000);
  await sim.start();
  print();
} else {
  console.log("Usage: pnpm simulate patrols | live   (see tools/simulator/src/index.ts)");
}
