"use client";

import { ChevronDown, History } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { BackToSettings } from "@/components/company/settings-editor";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { api, errorText } from "@/lib/api";

interface AuditRow {
  id: string;
  createdAt: string;
  actorType: "user" | "platform" | "system";
  actorName: string | null;
  action: string;
  targetType: string | null;
  data: Record<string, unknown>;
}

/** Settings → Activity log (spec §12.2 "Audit log viewer"). Newest first; "Show more" loads the next page. */
export default function AuditPage() {
  const t = useTranslations();
  const format = useFormatter();
  const [rows, setRows] = useState<AuditRow[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (after: string | null) => {
      setBusy(true);
      try {
        const page = await api<{ items: AuditRow[]; nextCursor: string | null }>(
          `/v1/audit?limit=50${after ? `&cursor=${after}` : ""}`,
        );
        setRows((r) => [...(after ? (r ?? []) : []), ...page.items]);
        setCursor(page.nextCursor);
      } catch (err) {
        setError(errorText(err, t("common.error"), t("common.offline")));
      } finally {
        setBusy(false);
      }
    },
    [t],
  );

  useEffect(() => {
    void load(null);
  }, [load]);

  const who = (r: AuditRow) =>
    r.actorType === "platform"
      ? t("audit.platform")
      : r.actorType === "system"
        ? t("audit.system")
        : (r.actorName ?? "—");

  return (
    <div className="max-w-5xl">
      <BackToSettings />
      <PageHeader title={t("audit.title")} description={t("audit.body")} />
      <FormError message={error} />
      <Card className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b bg-muted/50 text-left">
            <tr>
              <th className="px-4 py-3 font-semibold">{t("audit.when")}</th>
              <th className="px-4 py-3 font-semibold">{t("audit.who")}</th>
              <th className="px-4 py-3 font-semibold">{t("audit.what")}</th>
              <th className="px-4 py-3" />
            </tr>
          </thead>
          <tbody className="divide-y">
            {!rows
              ? Array.from({ length: 6 }, (_, i) => (
                  <tr key={i}>
                    <td colSpan={4} className="px-4 py-3">
                      <Skeleton className="h-5 w-full" />
                    </td>
                  </tr>
                ))
              : rows.map((r) => (
                  <tr key={r.id} className="align-top">
                    <td className="whitespace-nowrap px-4 py-3 tabular-nums">
                      {format.dateTime(new Date(r.createdAt), {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}
                    </td>
                    <td className="px-4 py-3">{who(r)}</td>
                    <td className="px-4 py-3 font-mono text-xs">{r.action}</td>
                    <td className="px-4 py-3">
                      {Object.keys(r.data ?? {}).length > 0 ? (
                        <details>
                          <summary className="cursor-pointer text-muted-foreground">…</summary>
                          <pre className="mt-2 max-w-md overflow-x-auto whitespace-pre-wrap text-xs">
                            {JSON.stringify(r.data, null, 2)}
                          </pre>
                        </details>
                      ) : null}
                    </td>
                  </tr>
                ))}
          </tbody>
        </table>
        {rows && rows.length === 0 ? (
          <p className="flex items-center gap-2 p-6 text-muted-foreground">
            <History className="size-5" aria-hidden />
            {t("audit.empty")}
          </p>
        ) : null}
      </Card>
      {cursor ? (
        <div className="mt-4">
          <Button
            variant="secondary"
            icon={ChevronDown}
            loading={busy}
            onClick={() => void load(cursor)}
          >
            {t("audit.more")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
