"use client";

import {
  ALERT_KINDS,
  type AlertKind,
  type AlertSettings,
  type MessageUsage,
  RECIPIENT_GROUPS,
  type RecipientGroup,
} from "@guardops/shared";
import { Minus, Plus } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { SettingsEditor } from "@/components/company/settings-editor";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { api } from "@/lib/api";

type Ladders = AlertSettings["ladders"];
type Ladder = Ladders[AlertKind];

function Num(props: {
  id?: string;
  value: number;
  min: number;
  max: number;
  onChange: (n: number) => void;
  label?: string;
}) {
  return (
    <Input
      id={props.id}
      aria-label={props.label}
      type="number"
      inputMode="numeric"
      min={props.min}
      max={props.max}
      value={Number.isFinite(props.value) ? props.value : ""}
      onChange={(e) => props.onChange(Math.trunc(Number(e.target.value)))}
      className="w-24 text-right tabular-nums"
    />
  );
}

/** This month's WhatsApp + SMS against the company's allowance (spec §14 quotas). */
function Usage() {
  const t = useTranslations("alertSettings");
  const [u, setU] = useState<MessageUsage | null>(null);
  useEffect(() => {
    api<MessageUsage>("/v1/alerts/usage")
      .then(setU)
      .catch(() => undefined);
  }, []);
  if (!u) return null;
  const pct = u.cap ? Math.min(100, Math.round((u.used / u.cap) * 100)) : 100;
  return (
    <Card className="mb-6 p-4">
      <p className="font-semibold">{t("usage", { used: u.used, cap: u.cap })}</p>
      <div
        className="mt-2 h-2 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={
            pct >= 100
              ? "h-full bg-status-danger"
              : pct >= 80
                ? "h-full bg-status-warn"
                : "h-full bg-status-ok"
          }
          style={{ width: `${pct}%` }}
        />
      </div>
      <p className="mt-2 text-sm text-muted-foreground">{t("usageHelp")}</p>
    </Card>
  );
}

function LadderEditor({
  kind,
  ladder,
  onChange,
}: {
  kind: AlertKind;
  ladder: Ladder;
  onChange: (l: Ladder) => void;
}) {
  const t = useTranslations("alertSettings");
  const ta = useTranslations("alerts");
  const steps = ladder.steps;
  const setStep = (i: number, s: Ladder["steps"][number]) =>
    onChange({ ...ladder, steps: steps.map((x, j) => (j === i ? s : x)) });
  const toggle = (i: number, g: RecipientGroup) => {
    const s = steps[i]!;
    const to = s.to.includes(g) ? s.to.filter((x) => x !== g) : [...s.to, g];
    if (to.length) setStep(i, { ...s, to });
  };
  const outOfOrder = steps.some((s, i) => i > 0 && s.afterMinutes <= steps[i - 1]!.afterMinutes);
  const repeats = kind === "sos" || kind === "wellness_missed";
  return (
    <Card className="p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{ta(`kind.${kind}`)}</h3>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="size-5"
            checked={ladder.enabled}
            onChange={(e) => onChange({ ...ladder, enabled: e.target.checked })}
          />
          {t("send")}
        </label>
      </div>
      <ol className="flex flex-col gap-3">
        {steps.map((s, i) => (
          <li key={i} className="flex flex-wrap items-center gap-3">
            <span className="w-16 text-sm font-medium">{t("step", { n: i + 1 })}</span>
            <span className="flex items-center gap-2 text-sm">
              {t("after")}
              <Num
                label={t("afterMinutes")}
                value={s.afterMinutes}
                min={0}
                max={1440}
                onChange={(n) => setStep(i, { ...s, afterMinutes: n })}
              />
              {t("min")}
            </span>
            <span className="flex flex-wrap gap-3">
              {RECIPIENT_GROUPS.map((g) => (
                <label key={g} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-5"
                    checked={s.to.includes(g)}
                    onChange={() => toggle(i, g)}
                  />
                  {t(`group.${g}`)}
                </label>
              ))}
            </span>
            {steps.length > 1 ? (
              <Button
                variant="ghost"
                size="sm"
                icon={Minus}
                onClick={() => onChange({ ...ladder, steps: steps.filter((_, j) => j !== i) })}
              >
                {t("remove")}
              </Button>
            ) : null}
          </li>
        ))}
      </ol>
      <div className="mt-3 flex flex-wrap items-center gap-4">
        {steps.length < 5 ? (
          <Button
            variant="secondary"
            size="sm"
            icon={Plus}
            onClick={() =>
              onChange({
                ...ladder,
                steps: [
                  ...steps,
                  { afterMinutes: (steps.at(-1)?.afterMinutes ?? 0) + 15, to: ["owners"] },
                ],
              })
            }
          >
            {t("addStep")}
          </Button>
        ) : null}
        {repeats ? (
          <span className="flex flex-wrap items-center gap-2 text-sm">
            {t("repeatEvery")}
            <Num
              label={t("repeatEvery")}
              value={ladder.repeatEveryMinutes ?? 5}
              min={1}
              max={60}
              onChange={(n) => onChange({ ...ladder, repeatEveryMinutes: n })}
            />
            {t("min")} · {t("times")}
            <Num
              label={t("times")}
              value={ladder.maxRepeats ?? 3}
              min={0}
              max={10}
              onChange={(n) => onChange({ ...ladder, maxRepeats: n })}
            />
          </span>
        ) : null}
      </div>
      {outOfOrder ? (
        <p role="alert" className="mt-2 text-sm font-medium text-status-danger-fg">
          ⚠ {t("order")}
        </p>
      ) : null}
    </Card>
  );
}

/**
 * Settings → Alerts (spec §14): who is told, and when, for each kind of alert; "Are you safe?" checks;
 * this month's message use. Each person picks HOW they are told on their own alert settings page.
 */
export default function AlertSettingsPage() {
  const t = useTranslations("alertSettings");
  return (
    <SettingsEditor
      title={t("title")}
      description={t("description")}
      pick={(s) => s.alerts}
      merge={(s, alerts) => ({ ...s, alerts })}
    >
      {(a, set) => (
        <div className="flex flex-col gap-6">
          <Usage />
          <section className="flex flex-col gap-3">
            <h2 className="text-lg font-semibold">{t("wellness")}</h2>
            <label className="flex items-center gap-3 text-base font-semibold">
              <input
                type="checkbox"
                className="size-6"
                checked={a.wellness.enabled}
                onChange={(e) =>
                  set({ ...a, wellness: { ...a.wellness, enabled: e.target.checked } })
                }
              />
              {t("wellnessOn")}
            </label>
            {a.wellness.enabled ? (
              <div className="grid gap-5 sm:grid-cols-2">
                <Field label={t("wellnessEvery")}>
                  {({ inputId }) => (
                    <Num
                      id={inputId}
                      value={a.wellness.everyMinutes}
                      min={15}
                      max={240}
                      onChange={(n) => set({ ...a, wellness: { ...a.wellness, everyMinutes: n } })}
                    />
                  )}
                </Field>
                <Field label={t("wellnessAnswer")}>
                  {({ inputId }) => (
                    <Num
                      id={inputId}
                      value={a.wellness.answerMinutes}
                      min={2}
                      max={30}
                      onChange={(n) => set({ ...a, wellness: { ...a.wellness, answerMinutes: n } })}
                    />
                  )}
                </Field>
              </div>
            ) : null}
            <p className="text-sm text-muted-foreground">{t("wellnessHelp")}</p>
          </section>
          <label className="flex items-center gap-3 text-base">
            <input
              type="checkbox"
              className="size-6"
              checked={a.lowPriorityIssuesNotify}
              onChange={(e) => set({ ...a, lowPriorityIssuesNotify: e.target.checked })}
            />
            {t("lowPriority")}
          </label>
          <section className="flex flex-col gap-3">
            <h2 className="text-lg font-semibold">{t("ladders")}</h2>
            <p className="text-sm text-muted-foreground">{t("laddersHelp")}</p>
            {ALERT_KINDS.map((k) => (
              <LadderEditor
                key={k}
                kind={k}
                ladder={a.ladders[k]}
                onChange={(l) => set({ ...a, ladders: { ...a.ladders, [k]: l } })}
              />
            ))}
          </section>
        </div>
      )}
    </SettingsEditor>
  );
}
