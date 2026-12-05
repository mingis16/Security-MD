"use client";

import { VERIFICATION_REASONS } from "@guardops/shared";
import { CheckCheck, LogIn, LogOut, PartyPopper } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { isReason, checkingChanged, ReviewDetail } from "@/components/checking/review-detail";
import { ReferencePhoto } from "@/components/checking/reference-photo";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, errorText } from "@/lib/api";
import { cn } from "@/lib/utils";

interface QueueEvent {
  id: string;
  type: "CLOCK_IN" | "CLOCK_OUT";
  trustedTime: string;
  guardId: string;
  guardName: string;
  badgeNumber: string;
  siteName: string | null;
  decision: "accepted" | "flagged" | "rejected";
  score: number | null;
  reasons: string[];
  sampled: boolean;
  wasOffline: boolean;
}
interface Queue {
  events: QueueEvent[];
  referencePhotos: {
    guardId: string;
    guardName: string;
    badgeNumber: string;
    submittedAt: string | null;
  }[];
  nextBefore: string | null;
}
type Kind = "all" | "flagged" | "sampled";
const KINDS: Kind[] = ["all", "flagged", "sampled"];
const MAX_BULK = 100;
/** Hard-reject reasons never reach this list (the server refused those), so don't offer them. */
const FILTER_REASONS = VERIFICATION_REASONS.filter(
  (r) =>
    ![
      "BAD_SIGNATURE",
      "DEVICE_NOT_BOUND",
      "DEVICE_REVOKED",
      "MOCK_LOCATION",
      "INTEGRITY_FAILED",
    ].includes(r),
);

/**
 * Operations → Needs checking (spec §9.7): flagged clock-ins, a few random ones, and new face photos.
 * Supervisors see only their sites (the API decides). Rejecting always needs a reason.
 */
export default function CheckingPage() {
  const t = useTranslations("checking");
  const ta = useTranslations("attendance");
  const tc = useTranslations("common");
  const format = useFormatter();
  const [sites, setSites] = useState<{ id: string; name: string }[]>([]);
  const [site, setSite] = useState("");
  const [reason, setReason] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  const [queue, setQueue] = useState<Queue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);

  useEffect(() => {
    api<{ id: string; name: string }[]>("/v1/sites")
      .then(setSites)
      .catch(() => undefined);
  }, []);

  const load = useCallback(
    (before?: string) => {
      const q = new URLSearchParams();
      if (site) q.set("site", site);
      if (reason) q.set("reason", reason);
      if (kind !== "all") q.set("kind", kind);
      if (before) q.set("before", before);
      api<Queue>(`/v1/review-queue?${q}`)
        .then((r) =>
          setQueue((old) =>
            before && old
              ? { ...r, events: [...old.events, ...r.events], referencePhotos: old.referencePhotos }
              : r,
          ),
        )
        .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
    },
    [site, reason, kind, tc],
  );
  useEffect(() => {
    setSelected(new Set());
    load();
  }, [load]);

  const removeEvent = (id: string) => {
    setQueue((q) => (q ? { ...q, events: q.events.filter((e) => e.id !== id) } : q));
    setSelected((s) => {
      const n = new Set(s);
      n.delete(id);
      return n;
    });
    setOpen((o) => (o === id ? null : o));
    setDone(t("saved"));
  };

  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else if (n.size < MAX_BULK) n.add(id);
      return n;
    });

  const approveSelected = async () => {
    setBulkBusy(true);
    setError(null);
    try {
      const ids = [...selected];
      const r = await api<{ approved: number }>("/v1/attendance/reviews", {
        method: "POST",
        body: { eventIds: ids },
      });
      setQueue((q) => (q ? { ...q, events: q.events.filter((e) => !selected.has(e.id)) } : q));
      if (open && selected.has(open)) setOpen(null);
      setSelected(new Set());
      setDone(t("approvedMany", { count: r.approved }));
      checkingChanged();
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBulkBusy(false);
    }
  };

  const events = queue?.events ?? [];
  const allSelected =
    events.length > 0 && events.slice(0, MAX_BULK).every((e) => selected.has(e.id));

  return (
    <>
      <PageHeader
        title={t("title")}
        description={t("description")}
        action={
          selected.size ? (
            <Button
              variant="success"
              icon={CheckCheck}
              loading={bulkBusy}
              onClick={() => void approveSelected()}
            >
              {t("approveSelected", { count: selected.size })}
            </Button>
          ) : undefined
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <select
          aria-label={t("allSites")}
          className="h-11 min-w-48 rounded-md border border-input bg-card px-3"
          value={site}
          onChange={(e) => setSite(e.target.value)}
        >
          <option value="">{t("allSites")}</option>
          {sites.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <select
          aria-label={t("allReasons")}
          className="h-11 min-w-48 rounded-md border border-input bg-card px-3"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        >
          <option value="">{t("allReasons")}</option>
          {FILTER_REASONS.map((r) => (
            <option key={r} value={r}>
              {ta(`reason.${r}`)}
            </option>
          ))}
        </select>
        <select
          aria-label={t("kind.all")}
          className="h-11 min-w-48 rounded-md border border-input bg-card px-3"
          value={kind}
          onChange={(e) => setKind(e.target.value as Kind)}
        >
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {t(`kind.${k}`)}
            </option>
          ))}
        </select>
      </div>

      <div className="mb-4 flex flex-col gap-2">
        <FormError message={error} />
        <FormSuccess message={done} />
      </div>

      {!queue ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <div className="flex flex-col gap-6">
          {queue.referencePhotos.length ? (
            <section className="flex flex-col gap-3">
              <h2 className="text-lg font-semibold">{t("photos.title")}</h2>
              <div className="grid gap-3 md:grid-cols-2">
                {queue.referencePhotos.map((p) => (
                  <ReferencePhoto
                    key={p.guardId}
                    guardId={p.guardId}
                    canReview
                    title={`${p.guardName} #${p.badgeNumber}`}
                    onDone={() => {
                      setQueue((q) =>
                        q
                          ? {
                              ...q,
                              referencePhotos: q.referencePhotos.filter(
                                (x) => x.guardId !== p.guardId,
                              ),
                            }
                          : q,
                      );
                      setDone(t("saved"));
                    }}
                  />
                ))}
              </div>
            </section>
          ) : null}

          {!events.length && !queue.referencePhotos.length ? (
            <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed bg-card px-6 py-12 text-center">
              <PartyPopper aria-hidden className="size-10 text-status-ok-fg" />
              <p className="text-lg font-semibold">{t("empty")}</p>
            </div>
          ) : events.length ? (
            <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
              <section className="flex flex-col gap-2">
                <label className="flex items-center gap-2 text-sm font-medium">
                  <input
                    type="checkbox"
                    className="size-5"
                    checked={allSelected}
                    onChange={() =>
                      setSelected(
                        allSelected
                          ? new Set()
                          : new Set(events.slice(0, MAX_BULK).map((e) => e.id)),
                      )
                    }
                  />
                  {t("selectAll")}
                </label>
                <ul className="flex flex-col gap-2">
                  {events.map((e) => {
                    const Icon = e.type === "CLOCK_IN" ? LogIn : LogOut;
                    return (
                      <li key={e.id}>
                        <Card
                          data-testid="queue-item"
                          className={cn(
                            "flex items-start gap-3 p-3",
                            open === e.id && "border-primary ring-2 ring-primary/30",
                          )}
                        >
                          <input
                            type="checkbox"
                            className="mt-1 size-5"
                            aria-label={`${t("select")} ${e.guardName}`}
                            checked={selected.has(e.id)}
                            onChange={() => toggle(e.id)}
                          />
                          <button
                            type="button"
                            className="flex min-w-0 flex-1 flex-col gap-1 text-left"
                            onClick={() => setOpen(e.id)}
                          >
                            <span className="flex flex-wrap items-center gap-2 font-semibold">
                              <Icon aria-hidden className="size-4" />
                              {e.guardName}
                              <span className="font-normal text-muted-foreground">
                                #{e.badgeNumber}
                              </span>
                              {e.decision === "flagged" ? (
                                <StatusChip
                                  size="sm"
                                  status="warn"
                                  label={ta("decision.flagged")}
                                />
                              ) : (
                                <StatusChip size="sm" status="idle" label={ta("sampled")} />
                              )}
                            </span>
                            <span className="text-sm text-muted-foreground">
                              {ta(`type.${e.type}`)} ·{" "}
                              {format.dateTime(new Date(e.trustedTime), {
                                dateStyle: "medium",
                                timeStyle: "short",
                              })}{" "}
                              · {e.siteName ?? t("noSite")}
                            </span>
                            {e.reasons.length ? (
                              <span className="text-sm text-status-warn-fg">
                                {e.reasons
                                  .map((r) => (isReason(r) ? ta(`reason.${r}`) : r))
                                  .join(" · ")}
                              </span>
                            ) : null}
                          </button>
                        </Card>
                      </li>
                    );
                  })}
                </ul>
                {queue.nextBefore ? (
                  <div>
                    <Button variant="secondary" onClick={() => load(queue.nextBefore!)}>
                      {t("older")}
                    </Button>
                  </div>
                ) : null}
              </section>
              <section className="lg:sticky lg:top-4 lg:self-start">
                {open ? (
                  <ReviewDetail eventId={open} onDone={() => removeEvent(open)} />
                ) : (
                  <p className="rounded-lg border border-dashed p-6 text-center text-muted-foreground">
                    {t("pick")}
                  </p>
                )}
              </section>
            </div>
          ) : null}
        </div>
      )}
    </>
  );
}
