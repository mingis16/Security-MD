/* eslint-disable no-console -- a command-line tool: printing to the terminal is its job */
/**
 * Guard simulator.
 *
 *   pnpm --filter @guardops/simulator start patrols [--guards 1000] [--seed 42]
 *     Plans one 8-hour shift of patrols for N guards (mixed behaviours) and prints what the server
 *     should count. The same plan is played into the real patrol engine by
 *     apps/api/test/phase5-simulator.int.test.ts, which checks every guard's counts.
 *
 * STUB (Phase 6): live demo mode moving guards in real time against a running API, and k6 load tests
 * (spec §13).
 */
import { planPatrols, summarise } from "./patrols.js";

const [mode, ...rest] = process.argv.slice(2);
const arg = (name: string, fallback: number) => {
  const i = rest.indexOf(`--${name}`);
  const v = i >= 0 ? Number(rest[i + 1]) : NaN;
  return Number.isFinite(v) ? v : fallback;
};

if (mode === "patrols") {
  const guards = arg("guards", 1000);
  const seed = arg("seed", 42);
  const startAt = new Date(Date.UTC(2026, 0, 5, 6, 0));
  const plan = planPatrols({
    guards,
    seed,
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
} else {
  console.warn(
    "[STUB] simulator live mode arrives in Phase 6. Try: pnpm --filter @guardops/simulator start patrols",
  );
}
