"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { SiteEditor, type SiteDetail } from "@/components/sites/site-editor";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { api, errorText } from "@/lib/api";

export default function SitePage() {
  const t = useTranslations("sites");
  const tc = useTranslations("common");
  const { id } = useParams<{ id: string }>();
  const [created, setCreated] = useState(false);
  useEffect(
    () => setCreated(new URLSearchParams(window.location.search).get("created") === "1"),
    [],
  );
  const [site, setSite] = useState<SiteDetail | null>(null);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api<SiteDetail>(`/v1/sites/${id}`)
      .then((s) => {
        setSite(s);
        setVersion((v) => v + 1);
      })
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [id, tc]);
  useEffect(load, [load]);

  return (
    <div className="max-w-4xl">
      <Link
        href="/sites"
        className="mb-4 inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground [&_svg]:size-4"
      >
        <ArrowLeft aria-hidden />
        {t("title")}
      </Link>
      <PageHeader title={site?.name ?? t("title")} />
      <div className="mb-4 flex flex-col gap-3">
        {created ? <FormSuccess message={t("created")} /> : null}
        <FormError message={error} />
      </div>
      {/* Re-mount after each load so the forms show what was saved. */}
      {site ? (
        <SiteEditor key={version} site={site} onSaved={load} />
      ) : (
        <Skeleton className="h-96 w-full" />
      )}
    </div>
  );
}
