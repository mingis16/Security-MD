import type { LucideIcon } from "lucide-react";
import { getTranslations } from "next-intl/server";
import { StatusChip } from "@/components/ui/status-chip";
import { StubBanner } from "./stub-banner";

export async function ShellPlaceholder({
  icon: Icon,
  title,
  body,
}: {
  icon: LucideIcon;
  title: string;
  body: string;
}) {
  const t = await getTranslations("shells");
  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center p-6">
      <StubBanner />
      <div className="rounded-lg border bg-card p-8 text-center shadow-sm">
        <span className="mx-auto mb-4 inline-flex size-14 items-center justify-center rounded-full bg-muted [&_svg]:size-7">
          <Icon aria-hidden />
        </span>
        <h1 className="text-2xl font-bold">{title}</h1>
        <p className="mt-2 text-muted-foreground">{body}</p>
        <div className="mt-4">
          <StatusChip status="idle" label={t("comingSoon")} />
        </div>
      </div>
    </main>
  );
}
