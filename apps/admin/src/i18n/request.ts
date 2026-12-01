import { getRequestConfig } from "next-intl/server";
import { cookies } from "next/headers";
import { loadMessages, resolveLocale } from "./messages";

/** Locale comes from the user's saved preference (cookie) and falls back to English. */
export default getRequestConfig(async () => {
  const store = await cookies();
  const locale = resolveLocale(store.get("locale")?.value);
  return { locale, messages: await loadMessages(locale), timeZone: "UTC" };
});
