"use client";

import {
  COUNTRY_PRESETS,
  type CompanyProfile,
  DAILY_RATE_METHODS,
  divRoundHalfUp,
  DOUBLE_SHIFT_POLICIES,
  formatMoney,
  money,
  type StrictnessLevel,
  type TenantSettings,
  type WorkType,
  WORK_TYPES,
} from "@guardops/shared";
import {
  Building2,
  Calendar,
  Camera,
  Car,
  CircleCheck,
  Footprints,
  MapPin,
  PartyPopper,
  QrCode,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { Field, HelpTip, Input } from "@/components/ui/field";
import { cn } from "@/lib/utils";

// ── Building blocks ─────────────────────────────────────────────────────────────────────────────────

/** A big tappable option: icon + title + one line, with a "Recommended" tag (§12.5). */
export function ChoiceCard({
  icon: Icon,
  title,
  body,
  selected,
  recommended,
  onSelect,
  multi,
}: {
  icon: LucideIcon;
  title: string;
  body?: string;
  selected: boolean;
  recommended?: boolean;
  onSelect: () => void;
  multi?: boolean;
}) {
  const t = useTranslations("common");
  return (
    <button
      type="button"
      role={multi ? "checkbox" : "radio"}
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        "flex w-full items-start gap-4 rounded-lg border-2 bg-card p-4 text-left transition-colors",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        selected ? "border-primary" : "border-border hover:bg-muted",
      )}
    >
      <span
        className={cn(
          "inline-flex size-12 shrink-0 items-center justify-center rounded-md [&_svg]:size-6",
          selected ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground",
        )}
      >
        <Icon aria-hidden />
      </span>
      <span className="flex-1">
        <span className="flex flex-wrap items-center gap-2 text-base font-semibold">
          {title}
          {recommended ? (
            <span className="rounded-full bg-status-ok-bg px-2 py-0.5 text-xs font-semibold text-status-ok-fg">
              {t("recommended")}
            </span>
          ) : null}
        </span>
        {body ? <span className="mt-1 block text-sm text-muted-foreground">{body}</span> : null}
      </span>
      {selected ? <CircleCheck className="size-6 shrink-0 text-primary" aria-hidden /> : null}
    </button>
  );
}

function Select({
  id,
  value,
  onChange,
  options,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <select
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-11 w-full rounded-md border border-input bg-card px-3 text-base focus-visible:outline-2 focus-visible:outline-ring"
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

function NumberInput({
  id,
  value,
  onChange,
  min,
  max,
  suffix,
}: {
  id: string;
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  suffix?: string;
}) {
  return (
    <div className="flex items-center gap-2">
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) =>
          onChange(e.target.value === "" ? Number.NaN : Math.trunc(Number(e.target.value)))
        }
        className="w-28 text-right tabular-nums"
      />
      {suffix ? <span className="text-sm text-muted-foreground">{suffix}</span> : null}
    </div>
  );
}

// ── Step 1: company ────────────────────────────────────────────────────────────────────────────────

export type CompanyDraft = Pick<
  CompanyProfile,
  "name" | "country" | "timezone" | "currency" | "locale"
> & {
  primaryColor: string | null;
};

export function CompanyForm({
  value,
  onChange,
  errors = {},
}: {
  value: CompanyDraft;
  onChange: (v: CompanyDraft) => void;
  errors?: Record<string, string>;
}) {
  const t = useTranslations("wizard.company");
  const set = (patch: Partial<CompanyDraft>) => onChange({ ...value, ...patch });
  const known = COUNTRY_PRESETS.some((c) => c.code === value.country);
  return (
    <div className="flex flex-col gap-5">
      <Field label={t("name")} error={errors.name}>
        {({ inputId, invalid }) => (
          <Input
            id={inputId}
            aria-invalid={invalid || undefined}
            value={value.name}
            onChange={(e) => set({ name: e.target.value })}
          />
        )}
      </Field>
      <Field label={t("country")} error={errors.country}>
        {({ inputId }) => (
          <Select
            id={inputId}
            value={value.country}
            onChange={(code) => {
              const p = COUNTRY_PRESETS.find((c) => c.code === code);
              set(
                p
                  ? {
                      country: p.code,
                      timezone: p.timezone,
                      currency: p.currency,
                      locale: p.locale,
                    }
                  : { country: code },
              );
            }}
            options={[
              ...COUNTRY_PRESETS.map((c) => ({ value: c.code, label: c.name })),
              ...(known ? [] : [{ value: value.country, label: value.country }]),
            ]}
          />
        )}
      </Field>
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label={t("timezone")} error={errors.timezone}>
          {({ inputId }) => (
            <Input
              id={inputId}
              value={value.timezone}
              onChange={(e) => set({ timezone: e.target.value })}
            />
          )}
        </Field>
        <Field label={t("currency")} error={errors.currency}>
          {({ inputId }) => (
            <Input
              id={inputId}
              maxLength={3}
              value={value.currency}
              onChange={(e) => set({ currency: e.target.value.toUpperCase() })}
            />
          )}
        </Field>
      </div>
      <Field label={t("colour")} help={t("colourHelp")} error={errors["branding.primaryColor"]}>
        {({ inputId }) => (
          <div className="flex items-center gap-3">
            <input
              id={inputId}
              type="color"
              value={value.primaryColor ?? "#1d4ed8"}
              onChange={(e) => set({ primaryColor: e.target.value })}
              className="h-11 w-16 cursor-pointer rounded-md border border-input bg-card"
            />
            <span className="font-mono text-sm">{value.primaryColor ?? "—"}</span>
          </div>
        )}
      </Field>
      <p className="text-sm text-muted-foreground" data-stub>
        {t("logo")}
      </p>
    </div>
  );
}

// ── Step 2: type of work ───────────────────────────────────────────────────────────────────────────

const WORK_ICONS: Record<WorkType, LucideIcon> = {
  static: Building2,
  mobile_patrol: Car,
  event: PartyPopper,
};

export function WorkTypeForm({
  value,
  onChange,
}: {
  value: WorkType[];
  onChange: (v: WorkType[]) => void;
}) {
  const t = useTranslations("wizard.workType");
  return (
    <div className="flex flex-col gap-3" role="group">
      <p className="text-muted-foreground">{t("body")}</p>
      {WORK_TYPES.map((w) => (
        <ChoiceCard
          key={w}
          multi
          icon={WORK_ICONS[w]}
          title={t(w)}
          body={t(`${w}Body`)}
          recommended={w === "static"}
          selected={value.includes(w)}
          onSelect={() => {
            const next = value.includes(w) ? value.filter((x) => x !== w) : [...value, w];
            if (next.length > 0) onChange(next);
          }}
        />
      ))}
    </div>
  );
}

// ── Step 3: strictness ─────────────────────────────────────────────────────────────────────────────

const STRICT_ICONS: Record<StrictnessLevel, LucideIcon> = {
  standard: MapPin,
  strict: Camera,
  maximum: QrCode,
};

export function StrictnessForm({
  value,
  onChange,
}: {
  value: StrictnessLevel;
  onChange: (v: StrictnessLevel) => void;
}) {
  const t = useTranslations("wizard.strictness");
  return (
    <div className="flex flex-col gap-3" role="radiogroup">
      {(["standard", "strict", "maximum"] as const).map((s) => (
        <ChoiceCard
          key={s}
          icon={STRICT_ICONS[s]}
          title={t(s)}
          body={t(`${s}Body`)}
          recommended={s === "standard"}
          selected={value === s}
          onSelect={() => onChange(s)}
        />
      ))}
    </div>
  );
}

// ── Step 4: shift & patrol rules ───────────────────────────────────────────────────────────────────

export type RulesDraft = Pick<TenantSettings, "shiftRules"> & {
  patrols: { enabled: boolean; intervalMinutes: number };
};

export function RulesForm({
  value,
  onChange,
}: {
  value: RulesDraft;
  onChange: (v: RulesDraft) => void;
}) {
  const t = useTranslations("wizard.rules");
  const tc = useTranslations("common");
  const sr = value.shiftRules;
  const setShift = (patch: Partial<RulesDraft["shiftRules"]>) =>
    onChange({ ...value, shiftRules: { ...sr, ...patch } });
  const setPatrol = (patch: Partial<RulesDraft["patrols"]>) =>
    onChange({ ...value, patrols: { ...value.patrols, ...patch } });
  return (
    <div className="flex flex-col gap-5">
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label={t("late")} help={t("lateHelp")}>
          {({ inputId }) => (
            <NumberInput
              id={inputId}
              min={0}
              max={60}
              value={sr.lateAfterMinutes}
              onChange={(n) => setShift({ lateAfterMinutes: n })}
              suffix={tc("unitMin")}
            />
          )}
        </Field>
        <Field label={t("absent")}>
          {({ inputId }) => (
            <NumberInput
              id={inputId}
              min={30}
              max={1440}
              value={sr.absentAfterMinutes}
              onChange={(n) => setShift({ absentAfterMinutes: n })}
              suffix={tc("unitMin")}
            />
          )}
        </Field>
        <Field label={t("leaveGrace")}>
          {({ inputId }) => (
            <NumberInput
              id={inputId}
              min={1}
              max={60}
              value={sr.leaveSiteGraceMinutes}
              onChange={(n) => setShift({ leaveSiteGraceMinutes: n })}
              suffix={tc("unitMin")}
            />
          )}
        </Field>
        <Field label={t("maxHours")}>
          {({ inputId }) => (
            <NumberInput
              id={inputId}
              min={8}
              max={24}
              value={sr.maxHoursPerDay}
              onChange={(n) => setShift({ maxHoursPerDay: n })}
              suffix={tc("unitHours")}
            />
          )}
        </Field>
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-sm font-semibold">{t("doubleShift")}</legend>
        <div className="grid gap-2 sm:grid-cols-3" role="radiogroup">
          {DOUBLE_SHIFT_POLICIES.map((p) => (
            <ChoiceCard
              key={p}
              icon={p === "allowed" ? CircleCheck : p === "needs_approval" ? ShieldCheck : Calendar}
              title={t(`double_${p}`)}
              recommended={p === "needs_approval"}
              selected={sr.doubleShiftPolicy === p}
              onSelect={() => setShift({ doubleShiftPolicy: p })}
            />
          ))}
        </div>
      </fieldset>
      <div className="flex flex-col gap-3 rounded-lg border p-4">
        <label className="flex items-center gap-3 text-base font-semibold">
          <input
            type="checkbox"
            className="size-6 accent-[var(--color-primary)]"
            checked={value.patrols.enabled}
            onChange={(e) => setPatrol({ enabled: e.target.checked })}
          />
          <Footprints className="size-5" aria-hidden />
          {t("patrolsOn")}
        </label>
        {value.patrols.enabled ? (
          <div
            className="flex flex-wrap items-center gap-2"
            role="radiogroup"
            aria-label={t("interval")}
          >
            <span className="text-sm font-semibold">{t("interval")}</span>
            {[30, 45, 60].map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={value.patrols.intervalMinutes === m}
                onClick={() => setPatrol({ intervalMinutes: m })}
                className={cn(
                  "h-11 rounded-md border-2 px-4 font-semibold tabular-nums",
                  value.patrols.intervalMinutes === m
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border hover:bg-muted",
                )}
              >
                {tc("minutes", { n: m })}
              </button>
            ))}
            <NumberInput
              id="patrol-interval"
              min={20}
              max={120}
              value={value.patrols.intervalMinutes}
              onChange={(n) => setPatrol({ intervalMinutes: n })}
              suffix={tc("unitMin")}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ── Step 5: pay rules ──────────────────────────────────────────────────────────────────────────────

export type PayDraft = TenantSettings["pay"];

/** Daily wage example for a sample salary, with the exact integer maths the payroll engine uses. */
export function dailyWageExample(pay: PayDraft, currency: string, locale: string) {
  const salaryMinor = 300_000n; // 3,000.00 in a 2-decimal currency
  const days = pay.dailyRateMethod === "FIXED_DAYS" ? BigInt(pay.fixedDays || 30) : 30n;
  try {
    return {
      salary: formatMoney(money(salaryMinor, currency), locale),
      daily: formatMoney(money(divRoundHalfUp(salaryMinor, days), currency), locale),
    };
  } catch {
    return null;
  }
}

export function PayForm({
  value,
  onChange,
  currency,
  locale,
}: {
  value: PayDraft;
  onChange: (v: PayDraft) => void;
  currency: string;
  locale: string;
}) {
  const t = useTranslations("wizard.pay");
  const set = (patch: Partial<PayDraft>) => onChange({ ...value, ...patch });
  const example = dailyWageExample(value, currency, locale);
  return (
    <div className="flex flex-col gap-5">
      <Field label={t("payday")}>
        {({ inputId }) => (
          <NumberInput
            id={inputId}
            min={1}
            max={31}
            value={value.paydayOfMonth}
            onChange={(n) => set({ paydayOfMonth: n })}
          />
        )}
      </Field>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-sm font-semibold">{t("method")}</legend>
        <div className="flex flex-col gap-2" role="radiogroup">
          {DAILY_RATE_METHODS.map((m) => (
            <ChoiceCard
              key={m}
              icon={Calendar}
              title={t(m)}
              recommended={m === "FIXED_DAYS"}
              selected={value.dailyRateMethod === m}
              onSelect={() => set({ dailyRateMethod: m })}
            />
          ))}
        </div>
      </fieldset>
      {value.dailyRateMethod === "FIXED_DAYS" ? (
        <Field label={t("fixedDays")}>
          {({ inputId }) => (
            <NumberInput
              id={inputId}
              min={20}
              max={31}
              value={value.fixedDays}
              onChange={(n) => set({ fixedDays: n })}
            />
          )}
        </Field>
      ) : null}
      {example && value.dailyRateMethod === "FIXED_DAYS" ? (
        <p
          className="rounded-md bg-muted px-4 py-3 text-base font-semibold tabular-nums"
          aria-live="polite"
        >
          {t("example", example)}
        </p>
      ) : null}
      <Field label={t("lateMode")}>
        {({ inputId }) => (
          <Select
            id={inputId}
            value={value.late.mode}
            onChange={(mode) =>
              set({ late: { ...value.late, mode: mode as PayDraft["late"]["mode"] } })
            }
            options={(["per_minute", "tiered", "none"] as const).map((m) => ({
              value: m,
              label: t(`late_${m}`),
            }))}
          />
        )}
      </Field>
      <Field label={t("cap")}>
        {({ inputId }) => (
          <NumberInput
            id={inputId}
            min={0}
            max={100}
            value={value.maxDeductionPercent}
            onChange={(n) => set({ maxDeductionPercent: n })}
            suffix="%"
          />
        )}
      </Field>
      <p className="flex items-start gap-2 text-sm text-muted-foreground">
        <HelpTip text={t("legal")} />
        {t("legal")}
      </p>
    </div>
  );
}
