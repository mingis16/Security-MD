/**
 * i18n. English is the source language; other locales (Krio, French, …) are added as JSON files with
 * the same keys. Copy is written at roughly primary-school reading level (§5.1).
 */
import en from "./locales/en.json";

export const SUPPORTED_LANGUAGES = [
  { code: "en", nativeName: "English" },
  { code: "kri", nativeName: "Krio" },
  { code: "fr", nativeName: "Français" },
] as const;
export type LanguageCode = (typeof SUPPORTED_LANGUAGES)[number]["code"];
export const DEFAULT_LANGUAGE: LanguageCode = "en";

export type Messages = typeof en;
export const enMessages: Messages = en;

/**
 * Code term → plain words shown in the UI (§5.1 table). Use these i18n keys, never the code term.
 */
export const GLOSSARY = {
  tenant: "glossary.tenant",
  geofence: "glossary.geofence",
  shiftAssignment: "glossary.shiftAssignment",
  rosterTemplate: "glossary.rosterTemplate",
  attendanceEvent: "glossary.attendanceEvent",
  flagged: "glossary.flagged",
  override: "glossary.override",
  escalation: "glossary.escalation",
  postOrders: "glossary.postOrders",
  deduction: "glossary.deduction",
  addition: "glossary.addition",
} as const;

type Leaves<T, P extends string = ""> = {
  [K in keyof T & string]: T[K] extends string ? `${P}${K}` : Leaves<T[K], `${P}${K}.`>;
}[keyof T & string];

/** Every valid translation key, e.g. "actions.clockIn". */
export type MessageKey = Leaves<Messages>;

/** Looks up a key in a messages object (tiny helper for tests/server; apps use next-intl / i18next). */
export function t(messages: Messages, key: MessageKey): string {
  let cur: unknown = messages;
  for (const part of key.split(".")) {
    cur = (cur as Record<string, unknown> | undefined)?.[part];
  }
  return typeof cur === "string" ? cur : key;
}
