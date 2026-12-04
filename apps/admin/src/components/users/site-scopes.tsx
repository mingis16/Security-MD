"use client";

import { MapPin, Save } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { FormError } from "@/components/ui/form-error";
import { api, errorText } from "@/lib/api";

/**
 * Which sites a supervisor or client viewer may see (DECISIONS D-026). With no sites ticked they see
 * nothing — the safe default.
 */
export function SiteScopes({
  userId,
  onSaved,
}: {
  userId: string;
  onSaved: (message: string) => void;
}) {
  const t = useTranslations("users.sites");
  const tc = useTranslations("common");
  const [open, setOpen] = useState(false);
  const [sites, setSites] = useState<{ id: string; name: string }[] | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    Promise.all([
      api<{ id: string; name: string }[]>("/v1/sites"),
      api<string[]>(`/v1/users/${userId}/sites`),
    ])
      .then(([s, c]) => {
        setSites(s);
        setChosen(c);
      })
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [open, userId, tc]);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/users/${userId}/sites`, { method: "PUT", body: { siteIds: chosen } });
      setOpen(false);
      onSaved(t("saved", { count: chosen.length }));
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        size="sm"
        variant="secondary"
        icon={MapPin}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {t("button")}
      </Button>
      {open ? (
        <div className="flex basis-full flex-col gap-2 rounded-md border p-3">
          <p className="text-sm text-muted-foreground">{t("help")}</p>
          {!sites ? null : sites.length === 0 ? (
            <p className="text-sm">{t("noSites")}</p>
          ) : (
            <ul className="grid max-h-64 gap-1 overflow-y-auto sm:grid-cols-2">
              {sites.map((s) => (
                <li key={s.id}>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="size-5"
                      checked={chosen.includes(s.id)}
                      onChange={(e) =>
                        setChosen(
                          e.target.checked ? [...chosen, s.id] : chosen.filter((x) => x !== s.id),
                        )
                      }
                    />
                    {s.name}
                  </label>
                </li>
              ))}
            </ul>
          )}
          <FormError message={error} />
          <div>
            <Button size="sm" icon={Save} loading={busy} onClick={() => void save()}>
              {tc("save")}
            </Button>
          </div>
        </div>
      ) : null}
    </>
  );
}
