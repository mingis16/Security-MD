"use client";

import type { RosterRule } from "@guardops/shared";
import { Save, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import type { z } from "zod";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { FormError } from "@/components/ui/form-error";
import { api, ApiError, errorText } from "@/lib/api";

type Rule = z.infer<typeof RosterRule>;

export interface Pattern {
  id: string;
  siteId: string;
  postId: string | null;
  name: string;
  startTime: string;
  durationMinutes: number;
  requiredGuards: number;
  rule: Rule;
  activeFrom: string;
  activeUntil: string | null;
  guardIds: string[];
}

export interface GuardOption {
  id: string;
  fullName: string;
  badgeNumber: string;
  homeSiteId: string | null;
  hoursThisWeek: number;
}

/** 0 = Sunday … 6 = Saturday; shown Monday first. */
const WEEK = [1, 2, 3, 4, 5, 6, 0];

/**
 * A shift pattern ("Day shift, 06:00, 12 hours, every day, 2 guards"). Saving makes the shifts for the
 * next 4 weeks and puts the pattern's guards on them; the nightly job keeps it 4 weeks ahead.
 */
export function PatternForm({
  siteId,
  posts,
  guards,
  today,
  initial,
  onSaved,
  onCancel,
}: {
  siteId: string;
  posts: { id: string; name: string }[];
  guards: GuardOption[];
  today: string;
  initial: Pattern | null;
  onSaved: (message: string) => void;
  onCancel: () => void;
}) {
  const t = useTranslations("schedule.pattern");
  const tc = useTranslations("common");
  const [name, setName] = useState(initial?.name ?? "");
  const [postId, setPostId] = useState(initial?.postId ?? posts[0]?.id ?? "");
  const [startTime, setStartTime] = useState(initial?.startTime ?? "06:00");
  const [hours, setHours] = useState(String((initial?.durationMinutes ?? 720) / 60));
  const [required, setRequired] = useState(initial?.requiredGuards ?? 1);
  const [rule, setRule] = useState<Rule>(initial?.rule ?? { kind: "daily" });
  const [activeFrom, setActiveFrom] = useState(initial?.activeFrom ?? today);
  const [activeUntil, setActiveUntil] = useState(initial?.activeUntil ?? "");
  const [guardIds, setGuardIds] = useState<string[]>(initial?.guardIds ?? []);
  const [guardQuery, setGuardQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fe, setFe] = useState<Record<string, string>>({});

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFe({});
    // Hours like "12" or "7.5" → whole minutes (the API wants steps of 15).
    const [h, frac = ""] = hours.trim().split(".");
    const durationMinutes = Number(h) * 60 + Math.round(Number(`0.${frac || "0"}`) * 60);
    const body = {
      siteId,
      postId: postId || null,
      name,
      startTime,
      durationMinutes,
      requiredGuards: required,
      rule,
      activeFrom,
      activeUntil: activeUntil || null,
      guardIds,
    };
    try {
      const r = await api<{ created?: number; assigned?: number; skipped?: unknown[] }>(
        initial ? `/v1/roster-templates/${initial.id}` : "/v1/roster-templates",
        {
          method: initial ? "PUT" : "POST",
          body,
        },
      );
      onSaved(t("saved", { created: r.created ?? 0, skipped: r.skipped?.length ?? 0 }));
    } catch (err) {
      if (err instanceof ApiError) setFe(err.fieldErrors);
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  const shown = guards
    .filter(
      (g) =>
        !guardQuery ||
        `${g.fullName} ${g.badgeNumber}`.toLowerCase().includes(guardQuery.toLowerCase()),
    )
    .slice(0, 60);

  return (
    <form onSubmit={save} className="flex flex-col gap-4" noValidate>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t("name")} hint={t("nameHint")} error={fe.name}>
          {({ inputId, describedBy }) => (
            <Input
              id={inputId}
              aria-describedby={describedBy}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        <Field label={t("post")} error={fe.postId}>
          {({ inputId }) => (
            <select
              id={inputId}
              className="h-11 rounded-md border border-input bg-card px-3"
              value={postId}
              onChange={(e) => setPostId(e.target.value)}
            >
              {posts.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label={t("start")} error={fe.startTime}>
          {({ inputId }) => (
            <Input
              id={inputId}
              type="time"
              step={900}
              value={startTime}
              onChange={(e) => setStartTime(e.target.value)}
            />
          )}
        </Field>
        <Field label={t("hours")} hint={t("hoursHint")} error={fe.durationMinutes}>
          {({ inputId, describedBy }) => (
            <Input
              id={inputId}
              inputMode="decimal"
              aria-describedby={describedBy}
              value={hours}
              onChange={(e) => setHours(e.target.value)}
            />
          )}
        </Field>
        <Field label={t("guardsNeeded")} error={fe.requiredGuards}>
          {({ inputId }) => (
            <Input
              id={inputId}
              type="number"
              min={1}
              max={20}
              value={required}
              onChange={(e) => setRequired(Number(e.target.value))}
            />
          )}
        </Field>
        <Field label={t("repeat")} error={fe.rule}>
          {({ inputId }) => (
            <select
              id={inputId}
              className="h-11 rounded-md border border-input bg-card px-3"
              value={rule.kind}
              onChange={(e) => {
                const k = e.target.value as Rule["kind"];
                setRule(
                  k === "daily"
                    ? { kind: "daily" }
                    : k === "weekdays"
                      ? { kind: "weekdays", days: [1, 2, 3, 4, 5] }
                      : { kind: "rotation", onDays: 4, offDays: 4, anchorDate: activeFrom },
                );
              }}
            >
              <option value="daily">{t("daily")}</option>
              <option value="weekdays">{t("weekdays")}</option>
              <option value="rotation">{t("rotation")}</option>
            </select>
          )}
        </Field>
      </div>
      {rule.kind === "weekdays" ? (
        <fieldset className="flex flex-wrap gap-2">
          <legend className="mb-2 text-sm font-semibold">{t("whichDays")}</legend>
          {WEEK.map((d) => (
            <label key={d} className="flex items-center gap-1 rounded-md border px-3 py-2">
              <input
                type="checkbox"
                checked={rule.days.includes(d)}
                onChange={(e) =>
                  setRule({
                    kind: "weekdays",
                    days: e.target.checked ? [...rule.days, d] : rule.days.filter((x) => x !== d),
                  })
                }
              />
              {t(`day.${d}` as "day.0")}
            </label>
          ))}
        </fieldset>
      ) : null}
      {rule.kind === "rotation" ? (
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label={t("onDays")}>
            {({ inputId }) => (
              <Input
                id={inputId}
                type="number"
                min={1}
                max={14}
                value={rule.onDays}
                onChange={(e) => setRule({ ...rule, onDays: Number(e.target.value) })}
              />
            )}
          </Field>
          <Field label={t("offDays")}>
            {({ inputId }) => (
              <Input
                id={inputId}
                type="number"
                min={1}
                max={14}
                value={rule.offDays}
                onChange={(e) => setRule({ ...rule, offDays: Number(e.target.value) })}
              />
            )}
          </Field>
          <Field label={t("firstOnDay")}>
            {({ inputId }) => (
              <Input
                id={inputId}
                type="date"
                value={rule.anchorDate}
                onChange={(e) => setRule({ ...rule, anchorDate: e.target.value })}
              />
            )}
          </Field>
        </div>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t("from")} error={fe.activeFrom}>
          {({ inputId }) => (
            <Input
              id={inputId}
              type="date"
              value={activeFrom}
              onChange={(e) => setActiveFrom(e.target.value)}
            />
          )}
        </Field>
        <Field label={t("until")} hint={t("untilHint")} error={fe.activeUntil}>
          {({ inputId, describedBy }) => (
            <Input
              id={inputId}
              type="date"
              aria-describedby={describedBy}
              value={activeUntil}
              onChange={(e) => setActiveUntil(e.target.value)}
            />
          )}
        </Field>
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-semibold">
          {t("guards", { count: guardIds.length })}
        </legend>
        <p className="text-sm text-muted-foreground">{t("guardsHint")}</p>
        <Input
          placeholder={t("findGuard")}
          aria-label={t("findGuard")}
          value={guardQuery}
          onChange={(e) => setGuardQuery(e.target.value)}
        />
        <ul className="max-h-56 divide-y overflow-y-auto rounded-md border">
          {shown.map((g) => (
            <li key={g.id}>
              <label className="flex items-center gap-2 px-3 py-2 text-sm">
                <input
                  type="checkbox"
                  checked={guardIds.includes(g.id)}
                  onChange={(e) =>
                    setGuardIds(
                      e.target.checked ? [...guardIds, g.id] : guardIds.filter((x) => x !== g.id),
                    )
                  }
                />
                <span className="flex-1">{g.fullName}</span>
                <span className="font-mono text-muted-foreground">{g.badgeNumber}</span>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <FormError message={error} />
      <div className="flex gap-2">
        <Button type="submit" icon={Save} loading={busy} disabled={name.trim().length < 2}>
          {t("save")}
        </Button>
        <Button type="button" variant="ghost" icon={X} onClick={onCancel}>
          {tc("cancel")}
        </Button>
      </div>
    </form>
  );
}
