import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { UiKit } from "./ui-kit";

export const metadata = { title: "Design kit" };

/** Phase 0 UI kit showcase. Hidden in production unless ENABLE_DEV_UI=true. */
export default async function DevUiPage() {
  if (process.env.NODE_ENV === "production" && process.env.ENABLE_DEV_UI !== "true") notFound();
  const t = await getTranslations("devUi");
  return (
    <main className="mx-auto max-w-6xl p-4 lg:p-8">
      <h1 className="text-3xl font-bold tracking-tight">{t("title")}</h1>
      <p className="mt-1 max-w-2xl text-muted-foreground">{t("intro")}</p>
      <UiKit />
    </main>
  );
}
