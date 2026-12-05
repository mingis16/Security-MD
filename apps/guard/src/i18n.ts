import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { DEFAULT_LANGUAGE, enMessages, type LanguageCode } from "@guardops/shared";
import guardEn from "../messages/en.json";
import guardFr from "../messages/fr.json";
import guardKri from "../messages/kri.json";

/**
 * Shared copy uses `{name}` placeholders (ICU style, same as the admin app), so i18next is configured
 * with single-brace interpolation. Krio and French files have the same keys; anything missing falls
 * back to English. The Krio file is a DRAFT until a native speaker reviews it (DECISIONS D-035).
 */
void i18n.use(initReactI18next).init({
  lng: DEFAULT_LANGUAGE,
  fallbackLng: "en",
  resources: {
    en: { translation: { ...enMessages, ...guardEn } },
    fr: { translation: guardFr },
    kri: { translation: guardKri },
  },
  interpolation: { escapeValue: false, prefix: "{", suffix: "}" },
  returnNull: false,
});

/** Device voices exist for these; Krio has none (spec §5.2). */
export const HAS_DEVICE_VOICE: Record<LanguageCode, boolean> = { en: true, fr: true, kri: false };

export default i18n;
