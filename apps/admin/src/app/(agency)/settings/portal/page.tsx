"use client";

import {
  PAYOUT_COLUMNS,
  type PayoutColumn,
  type PayoutSheetSettings,
  type PortalSettings,
} from "@guardops/shared";
import { ArrowDown, ArrowUp } from "lucide-react";
import { useTranslations } from "next-intl";
import { SettingsEditor } from "@/components/company/settings-editor";
import { Button } from "@/components/ui/button";
import { selectClass } from "@/lib/pay";

interface Draft {
  portal: PortalSettings;
  payout: PayoutSheetSettings;
}

function Check({
  checked,
  onChange,
  label,
  help,
  testId,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  help?: string;
  testId?: string;
}) {
  return (
    <label className="flex items-start gap-3">
      <input
        type="checkbox"
        className="mt-0.5 size-6 accent-[var(--color-primary)]"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        data-testid={testId}
      />
      <span>
        <span className="block text-base font-semibold">{label}</span>
        {help ? <span className="block text-sm text-muted-foreground">{help}</span> : null}
      </span>
    </label>
  );
}

/** Settings → Client portal: names/photos for clients, the morning report, and payout sheet columns. */
export default function PortalSettingsPage() {
  const t = useTranslations("portalSettings");
  return (
    <SettingsEditor<Draft>
      title={t("title")}
      description={t("body")}
      pick={(s) => ({ portal: s.portal, payout: s.payout })}
      merge={(s, d) => ({ ...s, portal: d.portal, payout: d.payout })}
    >
      {(d, set, readOnly) => {
        const portal = (p: Partial<PortalSettings>) => set({ ...d, portal: { ...d.portal, ...p } });
        const cols = d.payout.columns;
        const setCols = (c: PayoutColumn[]) => set({ ...d, payout: { ...d.payout, columns: c } });
        const move = (i: number, by: number) => {
          const next = [...cols];
          const [c] = next.splice(i, 1);
          next.splice(i + by, 0, c!);
          setCols(next);
        };
        return (
          <div className="flex flex-col gap-6">
            <Check
              checked={d.portal.showGuardNames}
              onChange={(v) => portal({ showGuardNames: v })}
              label={t("showNames")}
              testId="show-names"
            />
            <Check
              checked={d.portal.showPhotos}
              onChange={(v) => portal({ showPhotos: v })}
              label={t("showPhotos")}
              help={t("photosHelp")}
              testId="show-photos"
            />
            <div className="flex flex-col gap-3 rounded-lg border p-4">
              <Check
                checked={d.portal.dailyReport.enabled}
                onChange={(v) => portal({ dailyReport: { ...d.portal.dailyReport, enabled: v } })}
                label={t("dailyReport")}
              />
              {d.portal.dailyReport.enabled ? (
                <label className="flex items-center gap-3 text-sm font-semibold">
                  {t("hour")}
                  <select
                    className={`${selectClass} w-28`}
                    value={d.portal.dailyReport.hour}
                    onChange={(e) =>
                      portal({
                        dailyReport: { ...d.portal.dailyReport, hour: Number(e.target.value) },
                      })
                    }
                  >
                    {[5, 6, 7, 8, 9, 10, 11].map((h) => (
                      <option key={h} value={h}>
                        {String(h).padStart(2, "0")}:00
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>
            <div className="flex flex-col gap-3 border-t pt-6">
              <div>
                <h2 className="text-lg font-semibold">{t("payoutTitle")}</h2>
                <p className="text-sm text-muted-foreground">{t("payoutBody")}</p>
              </div>
              <ul className="flex flex-col gap-1">
                {PAYOUT_COLUMNS.map((c) => {
                  const i = cols.indexOf(c);
                  const on = i >= 0;
                  return { c, i, on };
                })
                  .sort((a, b) => (a.on && b.on ? a.i - b.i : a.on ? -1 : b.on ? 1 : 0))
                  .map(({ c, i, on }) => (
                    <li key={c} className="flex items-center gap-2 rounded-md border px-3 py-1.5">
                      <label className="flex flex-1 items-center gap-3">
                        <input
                          type="checkbox"
                          className="size-5 accent-[var(--color-primary)]"
                          checked={on}
                          disabled={on && cols.length === 1}
                          onChange={(e) =>
                            setCols(e.target.checked ? [...cols, c] : cols.filter((x) => x !== c))
                          }
                        />
                        {t(`col_${c}`)}
                      </label>
                      {on && !readOnly ? (
                        <>
                          <Button
                            size="icon"
                            variant="ghost"
                            icon={ArrowUp}
                            aria-label="up"
                            disabled={i === 0}
                            onClick={() => move(i, -1)}
                          />
                          <Button
                            size="icon"
                            variant="ghost"
                            icon={ArrowDown}
                            aria-label="down"
                            disabled={i === cols.length - 1}
                            onClick={() => move(i, 1)}
                          />
                        </>
                      ) : null}
                    </li>
                  ))}
              </ul>
              <label className="flex items-center gap-3 text-sm font-semibold">
                {t("amountAs")}
                <select
                  className={`${selectClass} max-w-xs`}
                  value={d.payout.amountAs}
                  onChange={(e) =>
                    set({
                      ...d,
                      payout: { ...d.payout, amountAs: e.target.value as "major" | "minor" },
                    })
                  }
                >
                  <option value="major">{t("amount_major")}</option>
                  <option value="minor">{t("amount_minor")}</option>
                </select>
              </label>
            </div>
          </div>
        );
      }}
    </SettingsEditor>
  );
}
