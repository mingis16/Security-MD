"use client";

import { ALLOWANCE_KINDS, currencyExponent } from "@guardops/shared";
import { Plus, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { showMoney } from "@/lib/money";

/** One allowance row as typed: the amount stays text until the server checks it. */
export interface AllowanceDraft {
  kind: (typeof ALLOWANCE_KINDS)[number];
  label: string;
  amount: string;
}

export interface AllowanceShown {
  kind: string;
  label?: string;
  amountMinor: string;
}

export const MAX_ALLOWANCES = 10;

/** Saved allowances → editable rows (amounts in the main unit, e.g. "250" or "250.50"). */
export function draftsFrom(rows: AllowanceShown[] | undefined, currency: string): AllowanceDraft[] {
  const currencyDigits = currencyExponent(currency);
  return (rows ?? []).map((a) => {
    const minor = BigInt(a.amountMinor);
    const unit = 10n ** BigInt(currencyDigits);
    const whole = minor / unit;
    const part = minor % unit;
    return {
      kind: (ALLOWANCE_KINDS as readonly string[]).includes(a.kind)
        ? (a.kind as AllowanceDraft["kind"])
        : "other",
      label: a.label ?? "",
      amount:
        part === 0n
          ? whole.toString()
          : `${whole}.${part.toString().padStart(currencyDigits, "0")}`,
    };
  });
}

/** Rows to send: empty rows dropped, labels only when typed. */
export function draftsToInput(rows: AllowanceDraft[]) {
  return rows
    .filter((r) => r.amount.trim())
    .map((r) => ({
      kind: r.kind,
      ...(r.label.trim() && { label: r.label.trim() }),
      amount: r.amount.trim(),
    }));
}

/**
 * Monthly allowances that come with a salary (transport, food, risk…). Payroll adds them to the
 * salary, pro-rated like it (SPEC §11, DECISIONS D-087). Saved together with the salary.
 */
export function AllowancesEditor({
  value,
  onChange,
  currency,
  errors,
}: {
  value: AllowanceDraft[];
  onChange: (rows: AllowanceDraft[]) => void;
  currency: string;
  errors: Record<string, string>;
}) {
  const t = useTranslations("pay.allowances");
  const update = (i: number, patch: Partial<AllowanceDraft>) =>
    onChange(value.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-1 text-sm font-semibold">{t("title")}</legend>
      <p className="text-sm text-muted-foreground">{t("hint")}</p>
      {value.map((row, i) => (
        <div key={i} className="grid items-end gap-3 sm:grid-cols-[10rem_1fr_9rem_auto]">
          <Field label={t("kind")}>
            {({ inputId }) => (
              <select
                id={inputId}
                className="h-11 rounded-md border border-input bg-card px-3"
                value={row.kind}
                onChange={(e) => update(i, { kind: e.target.value as AllowanceDraft["kind"] })}
              >
                {ALLOWANCE_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {t(`kinds.${k}`)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label={t("label")} error={errors[`allowances.${i}.label`]}>
            {({ inputId }) => (
              <Input
                id={inputId}
                maxLength={40}
                placeholder={t("labelPlaceholder")}
                value={row.label}
                onChange={(e) => update(i, { label: e.target.value })}
              />
            )}
          </Field>
          <Field label={t("amount", { currency })} error={errors[`allowances.${i}.amount`]}>
            {({ inputId, invalid }) => (
              <Input
                id={inputId}
                inputMode="decimal"
                aria-invalid={invalid || undefined}
                value={row.amount}
                onChange={(e) => update(i, { amount: e.target.value })}
              />
            )}
          </Field>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            icon={Trash2}
            aria-label={t("remove")}
            title={t("remove")}
            onClick={() => onChange(value.filter((_, j) => j !== i))}
          />
        </div>
      ))}
      {value.length < MAX_ALLOWANCES ? (
        <div>
          <Button
            type="button"
            variant="secondary"
            icon={Plus}
            onClick={() => onChange([...value, { kind: "transport", label: "", amount: "" }])}
          >
            {t("add")}
          </Button>
        </div>
      ) : null}
    </fieldset>
  );
}

/** "Transport 250 · Risk 100" under a salary. */
export function AllowancesLine({
  rows,
  currency,
  locale,
}: {
  rows: AllowanceShown[] | undefined;
  currency: string;
  locale: string;
}) {
  const t = useTranslations("pay.allowances");
  const kindName = (k: string) =>
    t(
      `kinds.${(ALLOWANCE_KINDS as readonly string[]).includes(k) ? (k as AllowanceDraft["kind"]) : "other"}`,
    );
  if (!rows?.length) return null;
  return (
    <p className="text-sm text-muted-foreground">
      {t("plus")}{" "}
      {rows
        .map((a) => `${a.label || kindName(a.kind)} ${showMoney(a.amountMinor, currency, locale)}`)
        .join(" · ")}
    </p>
  );
}
