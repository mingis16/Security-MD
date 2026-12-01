import type { AdminMessages } from "./i18n/messages";

declare module "next-intl" {
  interface AppConfig {
    Messages: AdminMessages;
  }
}
