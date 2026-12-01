import { Construction } from "lucide-react";
import { getTranslations } from "next-intl/server";

/** Spec §1.8: stubs must be obvious in the UI. */
export async function StubBanner() {
  const t = await getTranslations("shell");
  return (
    <div
      role="note"
      data-stub
      className="mb-6 flex items-center gap-2 rounded-md border border-status-warn-border bg-status-warn-bg px-4 py-3 text-sm font-medium text-status-warn-fg [&_svg]:size-5"
    >
      <Construction aria-hidden />
      STUB · {t("phase0Banner")}
    </div>
  );
}
