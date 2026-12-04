"use client";

import { ImageUp, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { FormError } from "@/components/ui/form-error";
import { api, apiUpload, errorText } from "@/lib/api";

const MAX_BYTES = 1024 * 1024;
const TYPES = ["image/png", "image/jpeg", "image/webp"];

/** Company logo (PNG, JPG or WebP, up to 1 MB). Stored privately; shown through a short-lived link. */
export function LogoUpload({ readOnly }: { readOnly: boolean }) {
  const t = useTranslations("wizard.company");
  const tc = useTranslations("common");
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api<{ logoUrl: string | null }>("/v1/company/logo")
      .then((r) => setUrl(r.logoUrl))
      .catch(() => undefined);
  }, []);

  async function upload(file: File) {
    setError(null);
    if (!TYPES.includes(file.type)) return setError(t("logoType"));
    if (file.size > MAX_BYTES) return setError(t("logoSize"));
    setBusy(true);
    try {
      const r = await apiUpload<{ logoUrl: string }>("/v1/company/logo", file, "PUT");
      setUrl(r.logoUrl);
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setError(null);
    try {
      await api("/v1/company/logo", { method: "DELETE" });
      setUrl(null);
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm font-semibold">{t("logoLabel")}</p>
      <div className="flex flex-wrap items-center gap-4">
        <div className="flex size-20 items-center justify-center overflow-hidden rounded-md border bg-muted">
          {url ? (
            // A plain img: the link is short-lived and signed, so it cannot go through image optimisation.
            <img src={url} alt={t("logoAlt")} className="max-h-full max-w-full object-contain" />
          ) : (
            <ImageUp aria-hidden className="size-8 text-muted-foreground" />
          )}
        </div>
        {readOnly ? null : (
          <div className="flex gap-2">
            <Button
              type="button"
              variant="secondary"
              icon={ImageUp}
              loading={busy}
              onClick={() => input.current?.click()}
            >
              {url ? t("logoChange") : t("logoAdd")}
            </Button>
            {url ? (
              <Button type="button" variant="ghost" icon={Trash2} onClick={() => void remove()}>
                {t("logoRemove")}
              </Button>
            ) : null}
            <input
              ref={input}
              type="file"
              accept={TYPES.join(",")}
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void upload(f);
                e.target.value = "";
              }}
            />
          </div>
        )}
      </div>
      <p className="text-sm text-muted-foreground">{t("logoHint")}</p>
      <FormError message={error} />
    </div>
  );
}
