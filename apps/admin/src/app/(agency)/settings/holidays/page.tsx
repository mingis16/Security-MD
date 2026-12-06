"use client";

import { ChevronLeft, ChevronRight, Plus, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { BackToSettings } from "@/components/company/settings-editor";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { api, ApiError, errorText } from "@/lib/api";
import { useSession } from "@/lib/session";

interface Holiday {
  id: string;
  date: string;
  name: string;
}

/** Settings → Public holidays: one calendar per company; pay uses the holiday rate on these days. */
export default function HolidaysPage() {
  const t = useTranslations("holidays");
  const tc = useTranslations("common");
  const { can } = useSession();
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [items, setItems] = useState<Holiday[] | null>(null);
  const [date, setDate] = useState("");
  const [name, setName] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const writable = can("company.write");

  const load = useCallback(() => {
    api<Holiday[]>(`/v1/pay/holidays?year=${year}`)
      .then(setItems)
      .catch((e) => setError(errorText(e, tc("error"), tc("offline"))));
  }, [year, tc]);
  useEffect(load, [load]);

  const add = async () => {
    setErrors({});
    setError(null);
    try {
      await api("/v1/pay/holidays", { method: "POST", body: { date, name } });
      setDate("");
      setName("");
      if (date.slice(0, 4) === String(year)) load();
      else setYear(Number(date.slice(0, 4)));
    } catch (e) {
      if (e instanceof ApiError) setErrors(e.fieldErrors);
      setError(errorText(e, tc("error"), tc("offline")));
    }
  };

  return (
    <div className="max-w-3xl">
      <BackToSettings />
      <PageHeader title={t("title")} description={t("body")} />
      <div className="mb-4 flex items-center gap-2">
        <Button
          variant="ghost"
          size="icon"
          icon={ChevronLeft}
          aria-label="-1"
          onClick={() => setYear((y) => y - 1)}
        />
        <span className="min-w-20 text-center text-xl font-semibold">{year}</span>
        <Button
          variant="ghost"
          size="icon"
          icon={ChevronRight}
          aria-label="+1"
          onClick={() => setYear((y) => y + 1)}
        />
      </div>
      {writable ? (
        <Card className="mb-4 flex flex-wrap items-end gap-3 p-4">
          <Field label={t("date")} error={errors.date}>
            {({ inputId }) => (
              <Input
                id={inputId}
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
            )}
          </Field>
          <Field label={t("name")} error={errors.name} className="flex-1">
            {({ inputId }) => (
              <Input id={inputId} value={name} onChange={(e) => setName(e.target.value)} />
            )}
          </Field>
          <Button icon={Plus} disabled={!date || !name.trim()} onClick={() => void add()}>
            {t("add")}
          </Button>
        </Card>
      ) : null}
      <FormError message={error} />
      <Card>
        {items === null ? <Skeleton className="m-4 h-16" /> : null}
        {items?.length === 0 ? <p className="p-6 text-muted-foreground">{t("empty")}</p> : null}
        <ul className="divide-y">
          {items?.map((h) => (
            <li
              key={h.id}
              className="flex items-center justify-between gap-2 p-4"
              data-testid="holiday"
            >
              <span>
                <span className="font-semibold tabular-nums">{h.date}</span> · {h.name}
              </span>
              {writable ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={Trash2}
                  onClick={() =>
                    void api(`/v1/pay/holidays/${h.id}`, { method: "DELETE" })
                      .then(load)
                      .catch((e) => setError(errorText(e, tc("error"), tc("offline"))))
                  }
                >
                  {t("remove")}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
