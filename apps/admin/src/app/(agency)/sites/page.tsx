"use client";

import { Building2, MapPin, Plus, Search } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/field";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { api, errorText } from "@/lib/api";
import { useSession } from "@/lib/session";

export interface SiteRow {
  id: string;
  name: string;
  address: string | null;
  clientId: string | null;
  clientName: string | null;
  indoor: boolean;
  postCount: number;
  timezone: string;
}

/** Manage → Sites: every place guards work, with its client. */
export default function SitesPage() {
  const t = useTranslations("sites");
  const tc = useTranslations("common");
  const router = useRouter();
  const { can } = useSession();
  const [sites, setSites] = useState<SiteRow[] | null>(null);
  const [q, setQ] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const id = setTimeout(() => {
      api<SiteRow[]>(`/v1/sites${q ? `?q=${encodeURIComponent(q)}` : ""}`)
        .then(setSites)
        .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
    }, 250);
    return () => clearTimeout(id);
  }, [q, tc]);

  const writable = can("sites.write");

  return (
    <div className="max-w-5xl">
      <PageHeader
        title={t("title")}
        description={t("body")}
        action={
          writable ? (
            <div className="flex gap-2">
              <Link href="/sites/clients">
                <Button variant="secondary" icon={Building2}>
                  {t("clients")}
                </Button>
              </Link>
              <Link href="/sites/new">
                <Button icon={Plus}>{t("add")}</Button>
              </Link>
            </div>
          ) : null
        }
      />
      <FormError message={error} />
      <div className="relative mb-4 max-w-sm">
        <Search aria-hidden className="absolute left-3 top-3 size-5 text-muted-foreground" />
        <Input
          className="pl-10"
          placeholder={t("search")}
          aria-label={t("search")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      {!sites ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : sites.length === 0 && !q ? (
        <EmptyState
          icon={MapPin}
          title={t("emptyTitle")}
          body={t("emptyBody")}
          actionLabel={t("addFirst")}
          onAction={writable ? () => router.push("/sites/new") : undefined}
        />
      ) : (
        <Card>
          <ul className="divide-y">
            {sites.map((s) => (
              <li key={s.id}>
                <Link
                  href={`/sites/${s.id}`}
                  className="flex flex-wrap items-center gap-3 px-4 py-3 hover:bg-muted"
                >
                  <MapPin aria-hidden className="size-5 text-muted-foreground" />
                  <div className="min-w-48 flex-1">
                    <p className="font-semibold">{s.name}</p>
                    <p className="text-sm text-muted-foreground">
                      {[s.clientName, s.address].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                  <span className="text-sm text-muted-foreground">
                    {t("postCount", { count: s.postCount })}
                  </span>
                </Link>
              </li>
            ))}
            {sites.length === 0 ? (
              <li className="px-4 py-6 text-center text-muted-foreground">{t("noMatch")}</li>
            ) : null}
          </ul>
        </Card>
      )}
    </div>
  );
}
