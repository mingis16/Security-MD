"use client";

import { ArrowLeft, Printer } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { FormError } from "@/components/ui/form-error";
import { Skeleton } from "@/components/ui/skeleton";
import { api, errorText } from "@/lib/api";

interface Posters {
  siteName: string;
  companyName: string;
  items: {
    id: string;
    label: string;
    postName: string;
    routeOrder: number;
    tagUid: string;
    qrSvg: string;
  }[];
}

/** Printable QR posters, one per A4 page (spec §12.2). The QR holds only a random tag id. */
export default function PostersPage() {
  const t = useTranslations("posters");
  const tc = useTranslations("common");
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<Posters | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Posters>(`/v1/sites/${id}/posters`)
      .then(setData)
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [id, tc]);

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center gap-3 print:hidden">
        <Link
          href={`/sites/${id}`}
          className="inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground [&_svg]:size-4"
        >
          <ArrowLeft aria-hidden />
          {data?.siteName ?? t("back")}
        </Link>
        <Button icon={Printer} onClick={() => window.print()} disabled={!data?.items.length}>
          {t("print")}
        </Button>
        <p className="text-sm text-muted-foreground">{t("hint")}</p>
      </div>
      <FormError message={error} />
      {!data ? <Skeleton className="h-96 w-full" /> : null}
      {data && data.items.length === 0 ? (
        <p className="text-muted-foreground">{t("none")}</p>
      ) : null}
      <div className="flex flex-col gap-8 print:gap-0">
        {data?.items.map((p) => (
          <article
            key={p.id}
            className="mx-auto flex w-full max-w-[210mm] flex-col items-center justify-center gap-6 rounded-lg border bg-white p-10 text-center text-black print:h-[297mm] print:break-after-page print:rounded-none print:border-0"
          >
            <p className="text-xl font-semibold">{data.companyName}</p>
            <h1 className="text-4xl font-bold">{p.label}</h1>
            <p className="text-lg">
              {data.siteName} · {p.postName} · {t("stop", { n: p.routeOrder })}
            </p>
            <div
              className="w-[120mm] max-w-full [&_svg]:h-auto [&_svg]:w-full"
              dangerouslySetInnerHTML={{ __html: p.qrSvg }}
            />
            <p className="text-lg font-medium">{t("scan")}</p>
            <code className="text-sm">{p.tagUid}</code>
          </article>
        ))}
      </div>
    </div>
  );
}
