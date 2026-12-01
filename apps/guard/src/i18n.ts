import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { DEFAULT_LANGUAGE, enMessages } from "@guardops/shared";
import guardEn from "../messages/en.json";

/**
 * Shared copy uses `{name}` placeholders (ICU style, same as the admin app), so i18next is configured
 * with single-brace interpolation. Krio/French files are added with the same keys (spec §3).
 */
void i18n.use(initReactI18next).init({
  lng: DEFAULT_LANGUAGE,
  fallbackLng: "en",
  resources: { en: { translation: { ...enMessages, ...guardEn } } },
  interpolation: { escapeValue: false, prefix: "{", suffix: "}" },
  returnNull: false,
});

export default i18n;
