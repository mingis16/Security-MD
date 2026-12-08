"use client";

import { FileSpreadsheet, Search, Smartphone, UserPlus, Users } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { QuickAddDrawer } from "@/components/staff/quick-add";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/field";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, errorText } from "@/lib/api";
import { showMoney } from "@/lib/money";
import { useSession } from "@/lib/session";

interface StaffRow {
  id: string;
  fullName: string;
  badgeNumber: string;
  phone: string | null;
  status: "active" | "disabled";
  homeSiteName: string | null;
  hasDevice: boolean;
  monthlySalaryMinor?: string | null;
}

const PAGE = 50;

/** Manage → Staff: every guard, searchable, with quick add and spreadsheet import. */
export default function StaffPage() {
  const t = useTranslations("staff");
  const tc = useTranslations("common");
  const { session, can } = useSession();
  const [rows, setRows] = useState<StaffRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState("");
  const [siteId, setSiteId] = useState("");
  const [status, setStatus] = useState<"active" | "disabled" | "all">("active");
  const [offset, setOffset] = useState(0);
  const [sites, setSites] = useState<{ id: string; name: string }[]>([]);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const writable = can("staff.write");
  const showPay = can("pay.read");
  const currency = session!.company.currency;
  const locale = session!.company.locale;

  // Back from erasing a guard's personal data (privacy card on the guard page).
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("erased") === "1")
      setMessage(t("privacy.erased"));
  }, [t]);

  const load = useCallback(() => {
    const qs = new URLSearchParams({ limit: String(PAGE), offset: String(offset), status });
    if (q) qs.set("q", q);
    if (siteId) qs.set("siteId", siteId);
    api<{ items: StaffRow[]; total: number }>(`/v1/staff?${qs}`)
      .then((r) => {
        setRows(r.items);
        setTotal(r.total);
      })
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [q, siteId, status, offset, tc]);

  useEffect(() => {
    const id = setTimeout(load, 250);
    return () => clearTimeout(id);
  }, [load]);

  useEffect(() => {
    api<{ id: string; name: string }[]>("/v1/sites")
      .then(setSites)
      .catch(() => undefined);
  }, []);

  const empty = rows !== null && total === 0 && !q && !siteId && status === "active";

  return (
    <div className="max-w-6xl">
      <PageHeader
        title={t("title")}
        description={t("body")}
        action={
          writable ? (
            <div className="flex flex-wrap gap-2">
              <Link href="/staff/import">
                <Button variant="secondary" icon={FileSpreadsheet}>
                  {t("import")}
                </Button>
              </Link>
              <Button icon={UserPlus} onClick={() => setAdding(true)}>
                {t("add")}
              </Button>
            </div>
          ) : null
        }
      />
      <div className="mb-4 flex flex-col gap-3">
        <FormSuccess message={message} />
        <FormError message={error} />
      </div>

      {empty ? (
        <EmptyState
          icon={Users}
          title={t("emptyTitle")}
          body={t("emptyBody")}
          actionLabel={t("addFirst")}
          onAction={writable ? () => setAdding(true) : undefined}
        />
      ) : (
        <>
          <div className="mb-4 flex flex-wrap gap-3">
            <div className="relative w-full max-w-sm">
              <Search aria-hidden className="absolute left-3 top-3 size-5 text-muted-foreground" />
              <Input
                className="pl-10"
                placeholder={t("search")}
                aria-label={t("search")}
                value={q}
                onChange={(e) => {
                  setQ(e.target.value);
                  setOffset(0);
                }}
              />
            </div>
            <select
              aria-label={t("site")}
              className="h-11 rounded-md border border-input bg-card px-3"
              value={siteId}
              onChange={(e) => {
                setSiteId(e.target.value);
                setOffset(0);
              }}
            >
              <option value="">{t("allSites")}</option>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <select
              aria-label={t("status")}
              className="h-11 rounded-md border border-input bg-card px-3"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value as typeof status);
                setOffset(0);
              }}
            >
              <option value="active">{t("statusActive")}</option>
              <option value="disabled">{t("statusDisabled")}</option>
              <option value="all">{t("statusAll")}</option>
            </select>
          </div>
          <Card>
            {!rows ? (
              <div className="flex flex-col gap-2 p-4">
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b text-muted-foreground">
                    <tr>
                      <th className="px-4 py-3 font-semibold">{t("name")}</th>
                      <th className="px-4 py-3 font-semibold">{t("badge")}</th>
                      <th className="px-4 py-3 font-semibold">{t("homeSite")}</th>
                      <th className="px-4 py-3 font-semibold">{t("phone")}</th>
                      {showPay ? (
                        <th className="px-4 py-3 text-right font-semibold">{t("salary")}</th>
                      ) : null}
                      <th className="px-4 py-3 font-semibold">{t("status")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {rows.map((g) => (
                      <tr key={g.id} className="hover:bg-muted">
                        <td className="px-4 py-3">
                          <Link href={`/staff/${g.id}`} className="font-semibold hover:underline">
                            {g.fullName}
                          </Link>
                        </td>
                        <td className="px-4 py-3 font-mono">{g.badgeNumber}</td>
                        <td className="px-4 py-3">{g.homeSiteName ?? "—"}</td>
                        <td className="px-4 py-3">{g.phone ?? "—"}</td>
                        {showPay ? (
                          <td className="px-4 py-3 text-right tabular-nums">
                            {showMoney(g.monthlySalaryMinor, currency, locale)}
                          </td>
                        ) : null}
                        <td className="px-4 py-3">
                          <span className="flex items-center gap-2">
                            <StatusChip
                              size="sm"
                              status={g.status === "active" ? "ok" : "idle"}
                              label={
                                g.status === "active" ? t("statusActive") : t("statusDisabled")
                              }
                            />
                            {g.hasDevice ? (
                              <Smartphone
                                aria-label={t("hasPhone")}
                                className="size-4 text-muted-foreground"
                              />
                            ) : null}
                          </span>
                        </td>
                      </tr>
                    ))}
                    {rows.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-4 py-6 text-center text-muted-foreground">
                          {t("noMatch")}
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          <div className="mt-4 flex items-center justify-between text-sm text-muted-foreground">
            <span>
              {t("showing", {
                from: total ? offset + 1 : 0,
                to: Math.min(offset + PAGE, total),
                total,
              })}
            </span>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - PAGE))}
              >
                {tc("back")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={offset + PAGE >= total}
                onClick={() => setOffset(offset + PAGE)}
              >
                {tc("next")}
              </Button>
            </div>
          </div>
        </>
      )}

      {adding ? (
        <QuickAddDrawer
          sites={sites}
          onClose={() => setAdding(false)}
          onAdded={(msg) => {
            setAdding(false);
            setMessage(msg);
            load();
          }}
        />
      ) : null}
    </div>
  );
}
