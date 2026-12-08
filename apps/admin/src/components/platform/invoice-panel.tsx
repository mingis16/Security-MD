"use client";

import { PAYMENT_METHODS } from "@guardops/shared";
import { Ban, Download, Plus, Save, Send, Trash2, Wallet } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { FormError } from "@/components/ui/form-error";
import { StatusChip } from "@/components/ui/status-chip";
import { api, ApiError, downloadFile, errorText } from "@/lib/api";
import { hundredths, INVOICE_UI, type Invoice, minorToDecimal } from "@/lib/billing";
import { showMoney } from "@/lib/money";

/**
 * One invoice in the console: its lines, and what can be done next — edit hand-added lines and issue
 * (draft), record a payment or cancel (issued), download the PDF (any).
 */
export function InvoicePanel({
  invoice,
  canWrite,
  onChanged,
}: {
  invoice: Invoice;
  canWrite: boolean;
  onChanged: (i: Invoice) => void;
}) {
  const t = useTranslations();
  const format = useFormatter();
  const locale = "en";
  const cur = invoice.currency;
  const [manual, setManual] = useState(() =>
    invoice.lines
      .filter((l) => l.kind === "manual")
      .map((l) => ({ description: l.description, amount: minorToDecimal(l.amountMinor, cur) })),
  );
  const owed = BigInt(invoice.totalMinor) - BigInt(invoice.paidMinor);
  const [pay, setPay] = useState({
    amount: minorToDecimal(owed > 0n ? owed : 0n, cur),
    method: "mobile_money" as (typeof PAYMENT_METHODS)[number],
    reference: "",
    paidOn: new Date().toISOString().slice(0, 10),
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  async function run(kind: string, path: string, body: object, pick = (r: unknown) => r) {
    setBusy(kind);
    setError(null);
    setFieldErrors({});
    try {
      const r = await api(path, { method: "POST", body });
      onChanged(pick(r) as Invoice);
    } catch (err) {
      if (err instanceof ApiError) setFieldErrors(err.fieldErrors);
      setError(errorText(err, t("common.error"), t("common.offline")));
    } finally {
      setBusy(null);
    }
  }

  const fileName = `${invoice.number ?? `draft-${invoice.period}`}.pdf`;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <StatusChip
          size="sm"
          status={INVOICE_UI[invoice.status]}
          label={t(`console.invoiceStatus.${invoice.status}`)}
        />
        <span className="font-semibold">{invoice.number ?? t("console.draftNoNumber")}</span>
        <span className="text-muted-foreground">
          {invoice.period} · {t("console.guardDays", { n: invoice.activeGuardDays })}
        </span>
        {invoice.dueAt ? (
          <span className="text-muted-foreground">
            {t("console.dueOn", {
              date: format.dateTime(new Date(invoice.dueAt), { dateStyle: "medium" }),
            })}
          </span>
        ) : null}
        <Button
          size="sm"
          variant="secondary"
          icon={Download}
          className="ml-auto"
          onClick={() =>
            void downloadFile(`/v1/platform/invoices/${invoice.id}/pdf`, fileName).catch((e) =>
              setError(errorText(e, t("common.error"), t("common.offline"))),
            )
          }
        >
          {t("console.pdf")}
        </Button>
      </div>

      {invoice.problemText ? (
        <p
          role="alert"
          className="rounded-md border border-status-danger-border bg-status-danger-bg px-3 py-2 text-sm text-status-danger-fg"
        >
          {invoice.problemText}
        </p>
      ) : null}

      <table className="w-full text-sm">
        <tbody className="divide-y">
          {invoice.lines
            .filter((l) => invoice.status !== "draft" || l.kind === "guards")
            .map((l, i) => (
              <tr key={i}>
                <td className="py-2 pr-3">
                  {l.description}
                  {l.quantityHundredths !== undefined && l.kind === "guards" ? (
                    <span className="sr-only"> ({hundredths(l.quantityHundredths)})</span>
                  ) : null}
                </td>
                <td className="py-2 text-right tabular-nums">
                  {showMoney(l.amountMinor, cur, locale)}
                </td>
              </tr>
            ))}
        </tbody>
      </table>

      {invoice.status === "draft" && canWrite ? (
        <div className="flex flex-col gap-2 rounded-md border p-3">
          <p className="text-sm font-semibold">{t("console.manualLines")}</p>
          {manual.map((m, i) => (
            <div key={i} className="flex flex-wrap items-end gap-2">
              <Input
                aria-label={t("console.lineDescription")}
                value={m.description}
                placeholder={t("console.lineDescription")}
                onChange={(e) =>
                  setManual((x) =>
                    x.map((y, j) => (j === i ? { ...y, description: e.target.value } : y)),
                  )
                }
                className="min-w-48 flex-1"
              />
              <Input
                aria-label={t("console.lineAmount", { currency: cur })}
                value={m.amount}
                placeholder="-500.00"
                inputMode="decimal"
                onChange={(e) =>
                  setManual((x) =>
                    x.map((y, j) => (j === i ? { ...y, amount: e.target.value } : y)),
                  )
                }
                className="w-36 text-right"
              />
              <Button
                size="icon"
                variant="ghost"
                icon={Trash2}
                aria-label={t("console.removeLine")}
                onClick={() => setManual((x) => x.filter((_, j) => j !== i))}
              />
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              icon={Plus}
              onClick={() => setManual((x) => [...x, { description: "", amount: "" }])}
            >
              {t("console.addLine")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              icon={Save}
              loading={busy === "lines"}
              onClick={() =>
                void run("lines", `/v1/platform/invoices/${invoice.id}/lines`, { lines: manual })
              }
            >
              {t("console.saveLines")}
            </Button>
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
        <p className="text-lg font-bold tabular-nums">
          {t("console.total")}: {showMoney(invoice.totalMinor, cur, locale)}
          {invoice.status === "issued" && invoice.paidMinor !== "0" ? (
            <span className="ml-2 text-sm font-normal text-muted-foreground">
              {t("console.stillOwed", { amount: showMoney(owed, cur, locale) })}
            </span>
          ) : null}
        </p>
        {invoice.status === "draft" && canWrite ? (
          <Button
            icon={Send}
            loading={busy === "issue"}
            disabled={!!invoice.problem}
            onClick={() => {
              if (window.confirm(t("console.confirmIssue")))
                void run("issue", `/v1/platform/invoices/${invoice.id}/issue`, {});
            }}
          >
            {t("console.issue")}
          </Button>
        ) : null}
      </div>

      {invoice.status === "issued" && canWrite ? (
        <form
          className="grid gap-3 rounded-md border p-3 sm:grid-cols-5"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void run(
              "pay",
              `/v1/platform/invoices/${invoice.id}/payments`,
              pay,
              (r) => (r as { invoice: Invoice }).invoice,
            );
          }}
        >
          <Field label={t("console.amount", { currency: cur })} error={fieldErrors.amount}>
            {({ inputId }) => (
              <Input
                id={inputId}
                inputMode="decimal"
                value={pay.amount}
                onChange={(e) => setPay({ ...pay, amount: e.target.value })}
                className="text-right"
              />
            )}
          </Field>
          <Field label={t("console.method")}>
            {({ inputId }) => (
              <select
                id={inputId}
                value={pay.method}
                onChange={(e) =>
                  setPay({ ...pay, method: e.target.value as (typeof PAYMENT_METHODS)[number] })
                }
                className="h-11 rounded-md border border-input bg-card px-3"
              >
                {PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {t(`console.methods.${m}`)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label={t("console.reference")} error={fieldErrors.reference}>
            {({ inputId }) => (
              <Input
                id={inputId}
                value={pay.reference}
                onChange={(e) => setPay({ ...pay, reference: e.target.value })}
              />
            )}
          </Field>
          <Field label={t("console.paidOn")} error={fieldErrors.paidOn}>
            {({ inputId }) => (
              <Input
                id={inputId}
                type="date"
                value={pay.paidOn}
                onChange={(e) => setPay({ ...pay, paidOn: e.target.value })}
              />
            )}
          </Field>
          <div className="flex items-end gap-2">
            <Button
              type="submit"
              variant="success"
              icon={Wallet}
              loading={busy === "pay"}
              disabled={pay.reference.trim().length < 2}
            >
              {t("console.recordPayment")}
            </Button>
          </div>
        </form>
      ) : null}

      {(invoice.status === "issued" || invoice.status === "draft") && canWrite ? (
        <div>
          <Button
            size="sm"
            variant="ghost"
            icon={Ban}
            loading={busy === "void"}
            onClick={() => {
              const reason = window.prompt(t("console.voidPrompt"));
              if (reason && reason.trim().length >= 3)
                void run(
                  "void",
                  `/v1/platform/invoices/${invoice.id}/void`,
                  { reason },
                  (r) => (r as { invoice: Invoice }).invoice,
                );
            }}
          >
            {t("console.void")}
          </Button>
        </div>
      ) : null}
      {invoice.voidReason ? (
        <p className="text-sm text-muted-foreground">
          {t("console.voided", { reason: invoice.voidReason })}
        </p>
      ) : null}

      <FormError message={error} />
    </div>
  );
}
