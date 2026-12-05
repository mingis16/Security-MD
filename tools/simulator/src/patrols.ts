/**
 * Patrol simulator (spec §10, Phase 5 "done when": 1,000 guards patrolling with correct counts).
 *
 * Plans one shift of patrols for N fake guards with a mix of behaviours, and works out — on its own,
 * with plain time arithmetic and NOT the server's slot code — what the server should end up counting
 * for each guard. A test then plays the ticks into the real patrol engine and compares.
 *
 * Deterministic: the same seed always gives the same guards and ticks.
 */

export interface PatrolSimConfig {
  startAt: Date;
  endAt: Date;
  intervalMinutes: number;
  earlyWindowMinutes: number;
  graceMinutes: number;
}

export const BEHAVIOURS = [
  /** Every round on time. */
  "diligent",
  /** Every round, often after the grace time. */
  "late",
  /** Skips rounds now and then (and sometimes two in a row). */
  "skipper",
  /** No signal: every tick is queued and arrives after the shift. */
  "offline",
  /** Double-taps the button: a second tick in the same round. */
  "double_tapper",
  /** Sometimes tries to tick from outside the site (refused), then walks back and ticks. */
  "wanderer",
  /** Clocks in 40 minutes late: earlier rounds don't count. */
  "late_arrival",
] as const;
export type Behaviour = (typeof BEHAVIOURS)[number];

export interface SimTick {
  at: Date;
  /** Sent from outside the site boundary (must be refused). */
  outside: boolean;
  /** Queued on the phone and delivered only after the shift. */
  offline: boolean;
}

export interface SimExpected {
  completed: number;
  onTime: number;
  late: number;
  missed: number;
  /** Ticks that must be refused (outside the site). */
  refused: number;
  /** Ticks that must come back "duplicate" (second tick in a round). */
  duplicates: number;
}

export interface SimGuard {
  index: number;
  behaviour: Behaviour;
  clockIn: Date;
  ticks: SimTick[];
  expected: SimExpected;
}

/** Small, fast, seedable PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MIN = 60_000;

/** Plan one shift for `guards` guards. Behaviours are spread round-robin, so every mix is covered. */
export function planPatrols(opts: {
  guards: number;
  seed: number;
  config: PatrolSimConfig;
}): SimGuard[] {
  const { config: c } = opts;
  const rand = rng(opts.seed);
  const between = (lo: number, hi: number) => lo + Math.floor(rand() * Math.max(1, hi - lo));
  const start = c.startAt.getTime();
  const end = c.endAt.getTime();
  const interval = c.intervalMinutes * MIN;
  const early = c.earlyWindowMinutes * MIN;
  const grace = c.graceMinutes * MIN;
  // Slots: k = 1.. while start + k·interval < end.
  const slots: number[] = [];
  for (let k = 1; start + k * interval < end; k++) slots.push(k);
  const due = (k: number) => start + k * interval;

  const out: SimGuard[] = [];
  for (let i = 0; i < opts.guards; i++) {
    const behaviour = BEHAVIOURS[i % BEHAVIOURS.length]!;
    const clockIn = new Date(behaviour === "late_arrival" ? start + 40 * MIN : start - 5 * MIN);
    const exp: SimExpected = {
      completed: 0,
      onTime: 0,
      late: 0,
      missed: 0,
      refused: 0,
      duplicates: 0,
    };
    const ticks: SimTick[] = [];
    let skippedLast = false;
    for (const k of slots) {
      const d = due(k);
      const counted = d >= clockIn.getTime();
      // A round can be done from (due − early) until the next round opens (due + interval − early).
      const onTimeAt = () => between(d - early, d + grace);
      const lateAt = () => between(d + grace + MIN, d + interval - early - MIN);
      const tickAt = (at: number, extra: Partial<SimTick> = {}) =>
        ticks.push({ at: new Date(at), outside: false, offline: false, ...extra });
      if (!counted) {
        // Late arrivals don't patrol before they arrive.
        continue;
      }
      let doneAt: number | null = null;
      switch (behaviour) {
        case "diligent":
          doneAt = onTimeAt();
          break;
        case "late":
          doneAt = rand() < 0.5 ? lateAt() : onTimeAt();
          break;
        case "skipper": {
          // Skip about a third of rounds; after a skip, skip again half the time (streaks).
          const skip: boolean = skippedLast ? rand() < 0.5 : rand() < 0.33;
          skippedLast = skip;
          doneAt = skip ? null : onTimeAt();
          break;
        }
        case "offline":
          doneAt = rand() < 0.8 ? onTimeAt() : lateAt();
          break;
        case "double_tapper":
          // Leaves room for the second tap to be on time too, so whichever tap the server sees
          // first, the result is the same.
          doneAt = between(d - early, d + grace - MIN);
          break;
        case "wanderer":
          if (rand() < 0.5) {
            const tried = between(d - early, d + grace - MIN);
            tickAt(tried, { outside: true });
            exp.refused++;
            doneAt = tried + MIN; // back inside a minute later
          } else doneAt = onTimeAt();
          break;
        case "late_arrival":
          doneAt = onTimeAt();
          break;
      }
      if (doneAt === null) {
        exp.missed++;
        continue;
      }
      tickAt(doneAt, { offline: behaviour === "offline" });
      exp.completed++;
      if (doneAt <= d + grace) exp.onTime++;
      else exp.late++;
      if (behaviour === "double_tapper") {
        // The second tap, 20 seconds later, in the same round.
        const second = doneAt + 20_000;
        tickAt(second);
        exp.duplicates++;
      }
    }
    ticks.sort((a, b) => a.at.getTime() - b.at.getTime());
    out.push({ index: i, behaviour, clockIn, ticks, expected: exp });
  }
  return out;
}

/** Totals for a printout. */
export function summarise(guards: SimGuard[]) {
  const by = new Map<Behaviour, { guards: number } & SimExpected>();
  for (const g of guards) {
    const s = by.get(g.behaviour) ?? {
      guards: 0,
      completed: 0,
      onTime: 0,
      late: 0,
      missed: 0,
      refused: 0,
      duplicates: 0,
    };
    s.guards++;
    for (const k of ["completed", "onTime", "late", "missed", "refused", "duplicates"] as const)
      s[k] += g.expected[k];
    by.set(g.behaviour, s);
  }
  return by;
}
