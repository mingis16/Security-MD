"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { SiteEditor } from "@/components/sites/site-editor";
import { PageHeader } from "@/components/ui/page-header";

export default function NewSitePage() {
  const t = useTranslations("sites");
  return (
    <div className="max-w-4xl">
      <Link
        href="/sites"
        className="mb-4 inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground [&_svg]:size-4"
      >
        <ArrowLeft aria-hidden />
        {t("title")}
      </Link>
      <PageHeader title={t("add")} description={t("addBody")} />
      <SiteEditor site={null} />
    </div>
  );
}
