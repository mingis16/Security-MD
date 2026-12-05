"use client";

import { MapPin, Phone, Siren } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useSession } from "@/lib/session";
import { api } from "@/lib/api";

interface Sos {
  id: string;
  at: string;
  guardName: string;
  guardPhone: string | null;
  siteName: string | null;
  location: [number, number] | null;
  accuracyM: number | null;
}

const REFRESH_MS = 30_000;

/**
 * Home: SOS from guards in the last 24 h. Polls every 30 s (live map + real-time push arrive in
 * Phases 6–7 — STUB until then). Hidden when there is nothing to show.
 */
export function SosCard() {
  const t = useTranslations("attendance.sos");
  const format = useFormatter();
  const { can } = useSession();
  const allowed = can("live.view");
  const [items, setItems] = useState<Sos[]>([]);

  useEffect(() => {
    if (!allowed) return;
    let stop = false;
    const tick = () =>
      api<Sos[]>("/v1/attendance/sos?hours=24")
        .then((r) => !stop && setItems(r))
        .catch(() => undefined);
    void tick();
    const id = setInterval(() => void tick(), REFRESH_MS);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [allowed]);

  if (!allowed || !items.length) return null;
  return (
    <Card className="mb-6 border-status-danger-border bg-status-danger-bg" role="alert">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-status-danger-fg">
          <Siren aria-hidden className="size-6" />
          {t("title", { count: items.length })}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="flex flex-col gap-2">
          {items.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="font-semibold">{s.guardName}</span>
              <span className="text-sm">
                {format.relativeTime(new Date(s.at))}
                {s.siteName ? ` · ${s.siteName}` : ""}
              </span>
              {s.location ? (
                <a
                  className="flex items-center gap-1 text-sm font-medium underline"
                  href={`https://www.openstreetmap.org/?mlat=${s.location[1]}&mlon=${s.location[0]}#map=18/${s.location[1]}/${s.location[0]}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  <MapPin aria-hidden className="size-4" />
                  {t("map")}
                </a>
              ) : null}
              {s.guardPhone ? (
                <a
                  className="flex items-center gap-1 text-sm font-medium underline"
                  href={`tel:${s.guardPhone}`}
                >
                  <Phone aria-hidden className="size-4" />
                  {t("call")}
                </a>
              ) : null}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
