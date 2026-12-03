import { enMessages, SUPPORTED_LANGUAGES, type LanguageCode } from "@guardops/shared";
import adminEn from "../../messages/en.json";

/** Shared product copy (packages/shared) + admin-only copy (apps/admin/messages). */
export const messagesByLocale = {
  en: { ...enMessages, ...adminEn },
} as const;

export type AdminMessages = (typeof messagesByLocale)["en"];

export function resolveLocale(input: string | undefined): LanguageCode {
  return SUPPORTED_LANGUAGES.some((l) => l.code === input) ? (input as LanguageCode) : "en";
}

export async function loadMessages(locale: LanguageCode): Promise<AdminMessages> {
  // Only English exists in Phase 0; other locales fall back to it key-by-key later.
  return (
    (messagesByLocale as Partial<Record<LanguageCode, AdminMessages>>)[locale] ??
    messagesByLocale.en
  );
}
