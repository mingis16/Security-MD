import type { GuardShiftCard } from "@guardops/shared";
import type { Kv } from "./outbox";

/**
 * Remembers on the phone that the guard clocked in/out for a shift, so the giant button shows the
 * right thing straight away — even offline, before the server has heard about it.
 */
const key = (assignmentId: string) => `clock.${assignmentId}`;

export async function rememberClock(
  kv: Kv,
  assignmentId: string,
  state: "in" | "out",
): Promise<void> {
  await kv.set(key(assignmentId), state);
}

export async function localClockState(kv: Kv, assignmentId: string): Promise<"in" | "out" | null> {
  const v = await kv.get(key(assignmentId));
  return v === "in" || v === "out" ? v : null;
}

/** Server state wins once it knows; until then the phone's own memory. */
export function isClockedIn(card: GuardShiftCard, local: "in" | "out" | null): boolean {
  if (card.clockedOutAt || local === "out") return false;
  return card.status === "on_duty" || !!card.clockedInAt || local === "in";
}
