import {
  type GuardPatrolInfo,
  type GuardShiftCard,
  type SlotConfig,
  slotAt,
  slotWindow,
} from "@guardops/shared";
import type { Kv } from "./outbox";

export type PatrolButtonState = "notYet" | "outside" | "due" | "late" | "finished";

export interface PatrolView {
  /** Rounds done that count (server + this phone's queued ones). */
  done: number;
  /** Rounds that count this shift. */
  total: number;
  state: PatrolButtonState;
  /** The open round, when the button can be pressed. */
  slot: number | null;
  /** Minutes until the next round opens (0 when one is open). */
  minutesToNext: number;
}

export const slotConfigOf = (card: GuardShiftCard, p: GuardPatrolInfo): SlotConfig => ({
  startAt: new Date(card.startAt),
  endAt: new Date(card.endAt),
  intervalMinutes: p.intervalMinutes,
  earlyWindowMinutes: p.earlyWindowMinutes,
  graceMinutes: p.graceMinutes,
});

/**
 * What the Home patrol card shows (spec §10.3): "Patrol 5 of 23", the countdown and the one big button
 * — not time yet / go back to your site / PATROL DONE / PATROL LATE. The server still decides; this
 * only avoids sending ticks that can't count.
 */
export function patrolView(
  card: GuardShiftCard,
  p: GuardPatrolInfo,
  opts: { now: number; tooFar: boolean; localDone: readonly number[] },
): PatrolView {
  const c = slotConfigOf(card, p);
  const inRange = (k: number) => k >= p.first && k <= p.last;
  const done = new Set([...p.completed, ...opts.localDone].filter(inRange));
  const total = Math.max(0, p.last - p.first + 1);
  const now = new Date(opts.now);
  const open = slotAt(c, now);
  if (open && inRange(open.slot) && !done.has(open.slot)) {
    return {
      done: done.size,
      total,
      slot: open.slot,
      minutesToNext: 0,
      state: opts.tooFar ? "outside" : open.status === "LATE" ? "late" : "due",
    };
  }
  for (let k = Math.max(p.first, open ? open.slot + 1 : p.first); k <= p.last; k++) {
    const w = slotWindow(c, k);
    if (w.opensAt > now && !done.has(k)) {
      return {
        done: done.size,
        total,
        slot: null,
        minutesToNext: Math.max(1, Math.ceil((w.opensAt.getTime() - opts.now) / 60_000)),
        state: "notYet",
      };
    }
  }
  return { done: done.size, total, slot: null, minutesToNext: 0, state: "finished" };
}

/** When to remind the guard: each upcoming round's opening time (local notifications, works offline). */
export function reminderTimes(
  card: GuardShiftCard,
  p: GuardPatrolInfo,
  now: number,
  localDone: readonly number[] = [],
): { slot: number; at: Date }[] {
  const c = slotConfigOf(card, p);
  const done = new Set([...p.completed, ...localDone]);
  const out: { slot: number; at: Date }[] = [];
  for (let k = p.first; k <= p.last; k++) {
    const at = slotWindow(c, k).opensAt;
    if (at.getTime() > now && !done.has(k)) out.push({ slot: k, at });
  }
  return out;
}

const key = (assignmentId: string) => `patrol.local.${assignmentId}`;

/** Rounds this phone has done (queued or answered), so the button flips at once even offline. */
export async function localPatrolSlots(kv: Kv, assignmentId: string): Promise<number[]> {
  const raw = await kv.get(key(assignmentId));
  try {
    const v = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x)) : [];
  } catch {
    return [];
  }
}

export async function rememberPatrol(kv: Kv, assignmentId: string, slot: number): Promise<void> {
  const cur = await localPatrolSlots(kv, assignmentId);
  if (!cur.includes(slot)) await kv.set(key(assignmentId), JSON.stringify([...cur, slot]));
}

/** "All clear" is the default; picking a problem clears it, and clearing every problem brings it back. */
export function toggleIssue<T extends string>(current: readonly T[], issue: T | "clear"): T[] {
  if (issue === "clear") return [];
  return current.includes(issue) ? current.filter((i) => i !== issue) : [...current, issue];
}
