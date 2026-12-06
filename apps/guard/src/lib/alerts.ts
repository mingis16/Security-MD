import type { EventLocation, GuardHelp, GuardToday } from "@guardops/shared";

const MIN = 60_000;
/** The SOS banner stays for this long after the press (the server sends the last 2 hours). */
const SOS_SHOW_MS = 2 * 60 * MIN;

/**
 * "Are you safe?" (spec §12.1, Phase 7). The server counts from the last answer (or clock-in): the
 * check is due after `everyMinutes`, and becomes an emergency alert after `answerMinutes` more.
 */
export function wellnessDue(
  today: GuardToday | null,
  clockedIn: boolean,
): { dueAt: number; answerBy: number } | null {
  const w = today?.wellness;
  if (!w?.lastAt || !clockedIn) return null;
  const dueAt = Date.parse(w.lastAt) + w.everyMinutes * MIN;
  return { dueAt, answerBy: dueAt + w.answerMinutes * MIN };
}

/** Show the "I'm safe" card from the moment the check is due. */
export function wellnessAsking(
  due: { dueAt: number; answerBy: number } | null,
  now: number,
  answeredAt: number | null,
): boolean {
  if (!due || now < due.dueAt) return false;
  // Answered on this phone after it became due (maybe not sent yet): don't ask again.
  return !(answeredAt !== null && answeredAt >= due.dueAt);
}

export type SosState = { kind: "seen"; by: string | null } | { kind: "waiting" } | null;

/** After an SOS: "Help is coming" once someone at the office has seen it, otherwise "waiting". */
export function sosState(today: GuardToday | null, now: number): SosState {
  const s = today?.sos;
  if (!s || now - Date.parse(s.at) > SOS_SHOW_MS) return null;
  return s.acknowledgedAt ? { kind: "seen", by: s.acknowledgedByName } : { kind: "waiting" };
}

/** Numbers to text when an SOS can't reach the server: the supervisor, then the company. */
export function helpPhones(help: GuardHelp | null): string[] {
  const clean = (p: string) => p.replace(/[^\d+]/g, "");
  const out = [help?.supervisor?.phone, help?.companyPhone]
    .filter((p): p is string => !!p)
    .map(clean)
    .filter((p) => p.replace("+", "").length >= 6);
  return [...new Set(out)];
}

/** The SMS body: the translated words plus a map link when the phone knows its place. */
export function sosSmsText(words: string, location: EventLocation | null): string {
  return location
    ? `${words} https://maps.google.com/?q=${location.lat.toFixed(6)},${location.lon.toFixed(6)}`
    : words;
}

/** An `sms:` link that opens the phone's messages app with everything filled in (RFC 5724). */
export function sosSmsUrl(phones: string[], body: string): string | null {
  if (!phones.length) return null;
  return `sms:${phones.join(",")}?body=${encodeURIComponent(body)}`;
}
