"use client";

import { divRoundHalfUp, formatMoney, money, parseMoney } from "@guardops/shared";
import {
  Bell,
  Clock,
  Download,
  Plus,
  Route,
  Save,
  ShieldCheck,
  Trash2,
  UserX,
  Users,
  X,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, StatCard } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Field, Input } from "@/components/ui/field";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { DemoTable } from "./demo-table";

const CURRENCY = "SLE";
const LOCALE = "en";
const FIXED_DAYS = 30n;

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-10">
      <h2 className="mb-4 text-xl font-semibold">{title}</h2>
      {children}
    </section>
  );
}

/** Live daily-wage preview (§11.1) — integer minor units, round half-up, never floats. */
export function dailyWagePreview(salaryText: string): { daily: string; salary: string } | null {
  const minor = parseMoney(salaryText, CURRENCY);
  if (minor === null || minor <= 0n) return null;
  return {
    daily: formatMoney(money(divRoundHalfUp(minor, FIXED_DAYS), CURRENCY), LOCALE),
    salary: formatMoney(money(minor, CURRENCY), LOCALE),
  };
}

function DemoForm() {
  const t = useTranslations("devUi");
  const tErr = useTranslations("errors.field");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [salary, setSalary] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const nameErr =
    submitted && name.trim().length < 2 ? tErr(name ? "tooShort" : "required") : undefined;
  const phoneErr =
    submitted && phone.replace(/\D/g, "").length < 6
      ? tErr(phone ? "invalid" : "required")
      : undefined;
  const salaryErr =
    submitted && !dailyWagePreview(salary) ? tErr(salary ? "invalid" : "required") : undefined;
  const preview = dailyWagePreview(salary);

  return (
    <Card className="max-w-xl">
      <CardContent className="pt-6">
        <form
          noValidate
          className="flex flex-col gap-5"
          onSubmit={(e) => {
            e.preventDefault();
            setSubmitted(true);
            setSaved(false);
            if (name.trim().length < 2 || phone.replace(/\D/g, "").length < 6 || !preview) return;
            setSaving(true);
            setTimeout(() => {
              setSaving(false);
              setSaved(true);
            }, 600);
          }}
        >
          <Field label={t("nameLabel")} error={nameErr}>
            {({ inputId, describedBy, invalid }) => (
              <Input
                id={inputId}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                placeholder={t("namePlaceholder")}
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoComplete="name"
              />
            )}
          </Field>
          <Field label={t("phoneLabel")} hint={t("phoneHint")} error={phoneErr}>
            {({ inputId, describedBy, invalid }) => (
              <Input
                id={inputId}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                type="tel"
                inputMode="tel"
                placeholder="+232 76 000 000"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
              />
            )}
          </Field>
          <fieldset className="flex flex-col gap-3 rounded-md border p-4">
            <legend className="px-1 text-sm font-semibold text-muted-foreground">
              {t("formSection")}
            </legend>
            <Field label={t("salaryLabel")} help={t("salaryHelp")} error={salaryErr}>
              {({ inputId, describedBy, invalid }) => (
                <div className="flex">
                  <span className="inline-flex items-center rounded-l-md border border-r-0 border-input bg-muted px-3 text-sm font-semibold">
                    {CURRENCY}
                  </span>
                  <Input
                    id={inputId}
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    inputMode="decimal"
                    className="rounded-l-none text-right tabular-nums"
                    placeholder="3,000"
                    value={salary}
                    onChange={(e) => setSalary(e.target.value)}
                  />
                </div>
              )}
            </Field>
            <p
              aria-live="polite"
              className="min-h-12 rounded-md bg-status-ok-bg px-3 py-2 text-status-ok-fg"
            >
              {preview ? (
                <>
                  <strong className="text-lg tabular-nums">
                    {t("dailyWagePreview", { amount: preview.daily })}
                  </strong>{" "}
                  <span className="text-sm">
                    {t("dailyWageExplain", { salary: preview.salary, days: 30 })}
                  </span>
                </>
              ) : (
                <span className="text-sm opacity-70">{t("dailyWagePreview", { amount: "—" })}</span>
              )}
            </p>
          </fieldset>
          <div className="flex items-center gap-3">
            <Button type="submit" size="lg" icon={Save} loading={saving}>
              {saving ? t("loading") : t("submit")}
            </Button>
            {saved ? <StatusChip status="ok" label={t("saved")} /> : null}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

export function UiKit() {
  const t = useTranslations();
  return (
    <>
      <Section title={t("devUi.buttons")}>
        <div className="flex flex-wrap items-center gap-3">
          <Button icon={Plus}>{t("devUi.primary")}</Button>
          <Button variant="secondary" icon={Download}>
            {t("devUi.secondary")}
          </Button>
          <Button variant="success" icon={ShieldCheck}>
            {t("actions.save")}
          </Button>
          <Button variant="danger" icon={Trash2}>
            {t("devUi.danger")}
          </Button>
          <Button variant="ghost" icon={X}>
            {t("devUi.ghost")}
          </Button>
          <Button loading>{t("devUi.loading")}</Button>
          <Button disabled icon={Clock}>
            {t("devUi.disabled")}
          </Button>
          <Button size="lg" icon={Plus}>
            {t("devUi.primary")}
          </Button>
        </div>
      </Section>

      <Section title={t("devUi.statusChips")}>
        <div className="flex flex-wrap gap-2">
          <StatusChip status="ok" label={t("status.onDuty")} />
          <StatusChip status="ok" label={t("status.done")} />
          <StatusChip status="warn" label={t("status.late")} />
          <StatusChip status="warn" label={t("status.needsChecking")} />
          <StatusChip status="danger" label={t("status.absent")} />
          <StatusChip status="danger" label={t("status.problem")} />
          <StatusChip status="idle" label={t("status.offDuty")} />
          <StatusChip status="idle" label={t("status.notYet")} size="sm" />
        </div>
      </Section>

      <Section title={t("devUi.cards")}>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
          <StatCard
            icon={ShieldCheck}
            label={t("admin.cards.onDutyNow")}
            value="1,284"
            status="ok"
          />
          <StatCard icon={Clock} label={t("admin.cards.late")} value="37" status="warn" />
          <StatCard icon={UserX} label={t("admin.cards.absent")} value="12" status="danger" />
          <StatCard
            icon={Route}
            label={t("admin.cards.patrolsDoneToday")}
            value="92%"
            status="ok"
            hint="14,210 / 15,446"
          />
          <StatCard icon={Bell} label={t("admin.cards.openAlerts")} value="5" status="danger" />
        </div>
      </Section>

      <Section title={t("devUi.table")}>
        <DemoTable />
      </Section>

      <Section title={t("devUi.forms")}>
        <DemoForm />
      </Section>

      <Section title={t("devUi.empty")}>
        <EmptyState
          icon={Users}
          title={t("admin.empty.staffTitle")}
          body={t("admin.empty.staffBody")}
          actionLabel={t("admin.empty.staffButton")}
        />
      </Section>

      <Section title={t("devUi.skeleton")}>
        <Card>
          <CardHeader>
            <CardTitle>
              <Skeleton className="h-6 w-48" />
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {Array.from({ length: 4 }, (_, i) => (
              <div key={i} className="flex items-center gap-4">
                <Skeleton className="size-10 rounded-full" />
                <Skeleton className="h-5 flex-1" />
                <Skeleton className="h-5 w-24" />
              </div>
            ))}
          </CardContent>
        </Card>
      </Section>
    </>
  );
}
