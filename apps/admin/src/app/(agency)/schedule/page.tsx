"use client";

import { addDays, localDateOf, startOfWeek } from "@guardops/shared";
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clock,
  Megaphone,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  UserCheck,
  X,
} from "lucide-react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { type GuardOption, type Pattern, PatternForm } from "@/components/schedule/pattern-form";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/field";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { completionTone } from "@/components/patrols/shift-detail";
import { StatusChip } from "@/components/ui/status-chip";
import { api, ApiError, errorText } from "@/lib/api";
import { useSession } from "@/lib/session";
import { cn } from "@/lib/utils";

interface Assignment {
  id: string;
  shiftId: string;
  guardId: string;
  guardName: string;
  badgeNumber: string;
  isSecondary: boolean;
  needsApproval: boolean;
  approvedAt: string | null;
  status?: string;
  lateMinutes?: number | null;
  /** Patrols done so far on this booking (Phase 7); null before any round closed. */
  patrolPercent?: number | null;
}

interface Shift {
  id: string;
  postId: string | null;
  templateId: string | null;
  date: string;
  startAt: string;
  endAt: string;
  requiredGuards: number;
  isOpen: boolean;
  notes: string | null;
  filled: number;
  assignments: Assignment[];
}

interface Week {
  site: { id: string; name: string; timezone: string };
  start: string;
  days: string[];
  posts: { id: string; name: string }[];
  templates: { id: string; name: string }[];
  shifts: Shift[];
}

interface Warning {
  code: string;
  message: string;
}

type Outcome =
  | { status: "needs_confirmation"; warnings: Warning[] }
  | { status: "assigned"; needsApproval: boolean; warnings: Warning[] };

/** What a confirmation prompt will do when the person says yes. */
interface Pending {
  warnings: Warning[];
  retry: () => Promise<Outcome>;
}

const DRAG_GUARD = "application/x-guardops-guard";
const DRAG_ASSIGNMENT = "application/x-guardops-assignment";

/** Manage → Schedule: one site's week. Drag guards onto shifts; problems are explained before saving. */
export default function SchedulePage() {
  const t = useTranslations("schedule");
  const tc = useTranslations("common");
  const format = useFormatter();
  const { session, can } = useSession();
  const writable = can("schedule.write");
  const companyTz = session!.company.timezone;
  const [sites, setSites] = useState<{ id: string; name: string }[] | null>(null);
  const [siteId, setSiteId] = useState("");
  const [start, setStart] = useState(() => startOfWeek(localDateOf(new Date(), companyTz)));
  const [week, setWeek] = useState<Week | null>(null);
  const [guards, setGuards] = useState<GuardOption[]>([]);
  const [patterns, setPatterns] = useState<Pattern[]>([]);
  const [guardQuery, setGuardQuery] = useState("");
  const [editing, setEditing] = useState<Pattern | "new" | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [blocked, setBlocked] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [newShiftDay, setNewShiftDay] = useState<{ date: string; postId: string } | null>(null);

  useEffect(() => {
    api<{ id: string; name: string }[]>("/v1/sites")
      .then((s) => {
        setSites(s);
        const saved =
          typeof window !== "undefined" ? window.localStorage.getItem("schedule.siteId") : null;
        setSiteId((cur) => cur || (s.find((x) => x.id === saved) ?? s[0])?.id || "");
      })
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [tc]);

  const load = useCallback(async () => {
    if (!siteId) return;
    try {
      const [w, p] = await Promise.all([
        api<Week>(`/v1/schedule/week?siteId=${siteId}&start=${start}`),
        api<Pattern[]>(`/v1/roster-templates?siteId=${siteId}`),
      ]);
      setWeek(w);
      setPatterns(p);
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    }
  }, [siteId, start, tc]);

  useEffect(() => {
    setWeek(null);
    void load();
    if (siteId) window.localStorage.setItem("schedule.siteId", siteId);
  }, [load, siteId]);

  useEffect(() => {
    if (!siteId) return;
    const id = setTimeout(() => {
      api<GuardOption[]>(
        `/v1/schedule/guards?siteId=${siteId}&start=${start}${guardQuery ? `&q=${encodeURIComponent(guardQuery)}` : ""}`,
      )
        .then(setGuards)
        .catch(() => undefined);
    }, 250);
    return () => clearTimeout(id);
  }, [siteId, start, guardQuery, week]);

  /** Runs an assignment action, asking first when there are warnings; refused moves explain why. */
  async function attempt(fn: (confirm: boolean) => Promise<Outcome>, okMessage: string) {
    setError(null);
    setMessage(null);
    setBlocked(null);
    try {
      const out = await fn(false);
      if (out.status === "needs_confirmation") {
        setPending({ warnings: out.warnings, retry: () => fn(true) });
        return;
      }
      setMessage(out.needsApproval ? t("needsApprovalSaved") : okMessage);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.problem?.errors?.length)
        setBlocked(err.problem.errors.map((e) => e.message));
      else setError(errorText(err, tc("error"), tc("offline")));
    }
  }

  async function confirmPending() {
    if (!pending) return;
    const p = pending;
    setPending(null);
    try {
      const out = await p.retry();
      setMessage(
        out.status === "assigned" && out.needsApproval ? t("needsApprovalSaved") : t("assigned"),
      );
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.problem?.errors?.length)
        setBlocked(err.problem.errors.map((e) => e.message));
      else setError(errorText(err, tc("error"), tc("offline")));
    }
  }

  const assign = (shiftId: string, guardId: string) =>
    attempt(
      (confirm) =>
        api<Outcome>(`/v1/shifts/${shiftId}/assignments`, {
          method: "POST",
          body: { guardId, confirm },
        }),
      t("assigned"),
    );
  const move = (assignmentId: string, shiftId: string) =>
    attempt(
      (confirm) =>
        api<Outcome>(`/v1/assignments/${assignmentId}/move`, {
          method: "POST",
          body: { shiftId, confirm },
        }),
      t("moved"),
    );
  const secondShift = (assignmentId: string) =>
    attempt(
      (confirm) =>
        api<Outcome>(`/v1/assignments/${assignmentId}/second-shift`, {
          method: "POST",
          body: { confirm },
        }),
      t("secondShiftSaved"),
    );

  async function simple(fn: () => Promise<unknown>, ok: string) {
    setError(null);
    setMessage(null);
    try {
      await fn();
      setMessage(ok);
      await load();
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    }
  }

  function onDrop(e: React.DragEvent, shift: Shift) {
    e.preventDefault();
    const guardId = e.dataTransfer.getData(DRAG_GUARD);
    const assignmentId = e.dataTransfer.getData(DRAG_ASSIGNMENT);
    if (guardId) void assign(shift.id, guardId);
    else if (assignmentId) void move(assignmentId, shift.id);
  }

  const time = (iso: string) =>
    format.dateTime(new Date(iso), {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone: week?.site.timezone,
    });
  const today = localDateOf(new Date(), week?.site.timezone ?? companyTz);

  if (sites && sites.length === 0) {
    return (
      <div className="max-w-4xl">
        <PageHeader title={t("title")} />
        <EmptyState
          icon={CalendarDays}
          title={t("noSitesTitle")}
          body={t("noSitesBody")}
          actionLabel={t("addSite")}
          onAction={() => (window.location.href = "/sites/new")}
        />
      </div>
    );
  }

  const posts = week?.posts.length ? week.posts : [{ id: "", name: t("noPost") }];

  return (
    <div>
      <PageHeader
        title={t("title")}
        description={t("body")}
        action={
          writable && siteId ? (
            <Button icon={Plus} onClick={() => setEditing("new")}>
              {t("newPattern")}
            </Button>
          ) : null
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <select
          aria-label={t("site")}
          className="h-11 min-w-56 rounded-md border border-input bg-card px-3"
          value={siteId}
          onChange={(e) => setSiteId(e.target.value)}
        >
          {(sites ?? []).map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <Button
          variant="secondary"
          size="icon"
          icon={ChevronLeft}
          aria-label={t("prevWeek")}
          onClick={() => setStart(addDays(start, -7))}
        />
        <Button variant="secondary" onClick={() => setStart(startOfWeek(today))}>
          {t("thisWeek")}
        </Button>
        <Button
          variant="secondary"
          size="icon"
          icon={ChevronRight}
          aria-label={t("nextWeek")}
          onClick={() => setStart(addDays(start, 7))}
        />
        <span className="ml-2 font-semibold">
          {format.dateTimeRange(
            new Date(`${start}T12:00:00Z`),
            new Date(`${addDays(start, 6)}T12:00:00Z`),
            { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" },
          )}
        </span>
      </div>

      <div className="mb-4 flex flex-col gap-3">
        <FormSuccess message={message} />
        <FormError message={error} />
        {blocked ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-status-danger-border bg-status-danger-bg p-3 text-status-danger-fg"
          >
            <CircleAlert aria-hidden className="mt-0.5 size-5 shrink-0" />
            <div className="flex-1">
              <p className="font-semibold">{t("blockedTitle")}</p>
              <ul className="list-disc pl-5">
                {blocked.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            </div>
            <Button
              size="icon"
              variant="ghost"
              icon={X}
              aria-label={tc("cancel")}
              onClick={() => setBlocked(null)}
            />
          </div>
        ) : null}
      </div>

      {editing ? (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>
              {editing === "new" ? t("newPattern") : t("editPattern", { name: editing.name })}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <PatternForm
              siteId={siteId}
              posts={week?.posts ?? []}
              guards={guards}
              today={today}
              initial={editing === "new" ? null : editing}
              onCancel={() => setEditing(null)}
              onSaved={(m) => {
                setEditing(null);
                setMessage(m);
                void load();
              }}
            />
          </CardContent>
        </Card>
      ) : null}

      <div className="flex flex-col gap-4 xl:flex-row">
        <div className="min-w-0 flex-1">
          {!week ? (
            <Skeleton className="h-96 w-full" />
          ) : (
            <div className="overflow-x-auto rounded-lg border bg-card">
              <table className="w-full min-w-[960px] table-fixed border-collapse text-sm">
                <thead>
                  <tr>
                    <th className="w-32 border-b p-2 text-left">{t("post")}</th>
                    {week.days.map((d) => (
                      <th
                        key={d}
                        className={`border-b border-l p-2 text-left ${d === today ? "bg-muted" : ""}`}
                      >
                        {format.dateTime(new Date(`${d}T12:00:00Z`), {
                          weekday: "short",
                          day: "numeric",
                          month: "short",
                          timeZone: "UTC",
                        })}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {posts.map((post) => (
                    <tr key={post.id} className="align-top">
                      <th scope="row" className="border-b p-2 text-left font-semibold">
                        {post.name}
                      </th>
                      {week.days.map((d) => {
                        const cell = week.shifts.filter(
                          (s) => s.date === d && (s.postId ?? "") === post.id,
                        );
                        return (
                          <td
                            key={d}
                            className={`border-b border-l p-1.5 ${d === today ? "bg-muted/50" : ""}`}
                          >
                            <div className="flex flex-col gap-1.5">
                              {cell.map((s) => {
                                const short = s.filled < s.requiredGuards;
                                return (
                                  <div
                                    key={s.id}
                                    onDragOver={writable ? (e) => e.preventDefault() : undefined}
                                    onDrop={writable ? (e) => onDrop(e, s) : undefined}
                                    className={`rounded-md border p-1.5 ${short ? "border-status-warn-border bg-status-warn-bg" : "bg-card"}`}
                                    aria-label={t("shiftLabel", {
                                      from: time(s.startAt),
                                      to: time(s.endAt),
                                      filled: s.filled,
                                      required: s.requiredGuards,
                                    })}
                                  >
                                    <div className="mb-1 flex items-center justify-between gap-1">
                                      <span className="flex items-center gap-1 font-semibold">
                                        <Clock aria-hidden className="size-3.5" />
                                        {time(s.startAt)}–{time(s.endAt)}
                                      </span>
                                      <span
                                        className={
                                          short
                                            ? "font-semibold text-status-warn-fg"
                                            : "text-muted-foreground"
                                        }
                                      >
                                        {s.filled}/{s.requiredGuards}
                                      </span>
                                    </div>
                                    {s.isOpen ? (
                                      <p className="mb-1 flex items-center gap-1 text-xs text-status-warn-fg">
                                        <Megaphone aria-hidden className="size-3.5" />
                                        {t("open")}
                                      </p>
                                    ) : null}
                                    <ul className="flex flex-col gap-1">
                                      {s.assignments.map((a) => (
                                        <li
                                          key={a.id}
                                          draggable={writable}
                                          onDragStart={(e) =>
                                            e.dataTransfer.setData(DRAG_ASSIGNMENT, a.id)
                                          }
                                          className="group flex items-center gap-1 rounded bg-muted px-1.5 py-1"
                                        >
                                          <span
                                            className="min-w-0 flex-1 truncate"
                                            title={`${a.guardName} · ${a.badgeNumber}`}
                                          >
                                            {a.guardName}
                                          </span>
                                          <DutyChip a={a} />
                                          <PatrolPercent a={a} />
                                          {a.isSecondary ? (
                                            <span className="text-xs text-muted-foreground">
                                              {t("second")}
                                            </span>
                                          ) : null}
                                          {a.needsApproval && !a.approvedAt ? (
                                            <button
                                              type="button"
                                              className="text-xs font-semibold text-status-warn-fg underline"
                                              onClick={() =>
                                                void simple(
                                                  () =>
                                                    api(`/v1/assignments/${a.id}/approve`, {
                                                      method: "POST",
                                                    }),
                                                  t("approved"),
                                                )
                                              }
                                            >
                                              {t("approve")}
                                            </button>
                                          ) : null}
                                          {writable ? (
                                            <span className="hidden gap-0.5 group-focus-within:flex group-hover:flex">
                                              <button
                                                type="button"
                                                title={t("addSecond")}
                                                aria-label={t("addSecondFor", {
                                                  name: a.guardName,
                                                })}
                                                onClick={() => void secondShift(a.id)}
                                              >
                                                <Plus aria-hidden className="size-4" />
                                              </button>
                                              <button
                                                type="button"
                                                title={t("remove")}
                                                aria-label={t("removeFor", { name: a.guardName })}
                                                onClick={() =>
                                                  void simple(
                                                    () =>
                                                      api(`/v1/assignments/${a.id}`, {
                                                        method: "DELETE",
                                                      }),
                                                    t("removed"),
                                                  )
                                                }
                                              >
                                                <X aria-hidden className="size-4" />
                                              </button>
                                            </span>
                                          ) : null}
                                        </li>
                                      ))}
                                    </ul>
                                    {writable ? (
                                      <div className="mt-1 flex gap-2 text-xs">
                                        {short && !s.isOpen ? (
                                          <button
                                            type="button"
                                            className="text-muted-foreground underline"
                                            onClick={() =>
                                              void simple(
                                                () =>
                                                  api(`/v1/shifts/${s.id}`, {
                                                    method: "PUT",
                                                    body: { isOpen: true },
                                                  }),
                                                t("offered"),
                                              )
                                            }
                                          >
                                            {t("offer")}
                                          </button>
                                        ) : null}
                                        {!s.templateId ? (
                                          <button
                                            type="button"
                                            className="text-muted-foreground underline"
                                            onClick={() =>
                                              void simple(
                                                () =>
                                                  api(`/v1/shifts/${s.id}`, { method: "DELETE" }),
                                                t("cancelled"),
                                              )
                                            }
                                          >
                                            {t("cancelShift")}
                                          </button>
                                        ) : null}
                                      </div>
                                    ) : null}
                                  </div>
                                );
                              })}
                              {writable ? (
                                <button
                                  type="button"
                                  className="rounded-md border border-dashed py-1 text-xs text-muted-foreground hover:bg-muted"
                                  onClick={() => setNewShiftDay({ date: d, postId: post.id })}
                                >
                                  + {t("oneOff")}
                                </button>
                              ) : null}
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <Card className="mt-6">
            <CardHeader>
              <CardTitle>{t("patterns")}</CardTitle>
            </CardHeader>
            <CardContent>
              {patterns.length === 0 ? (
                <p className="text-muted-foreground">{t("noPatterns")}</p>
              ) : (
                <ul className="divide-y">
                  {patterns.map((p) => (
                    <li key={p.id} className="flex flex-wrap items-center gap-3 py-3 text-sm">
                      <div className="min-w-48 flex-1">
                        <p className="font-semibold">{p.name}</p>
                        <p className="text-muted-foreground">
                          {t("patternSummary", {
                            start: p.startTime,
                            hours: p.durationMinutes / 60,
                            guards: p.requiredGuards,
                          })}{" "}
                          · {t(`rule.${p.rule.kind}`)} · {t("people", { count: p.guardIds.length })}
                        </p>
                      </div>
                      {writable ? (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={Pencil}
                            onClick={() => setEditing(p)}
                          >
                            {t("edit")}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={RefreshCw}
                            onClick={() =>
                              void simple(
                                () =>
                                  api(`/v1/roster-templates/${p.id}/generate`, {
                                    method: "POST",
                                    body: { weeks: 4 },
                                  }),
                                t("regenerated"),
                              )
                            }
                          >
                            {t("regenerate")}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={Trash2}
                            onClick={() => {
                              if (window.confirm(t("confirmRemovePattern", { name: p.name })))
                                void simple(
                                  () => api(`/v1/roster-templates/${p.id}`, { method: "DELETE" }),
                                  t("patternRemoved"),
                                );
                            }}
                          >
                            {t("remove")}
                          </Button>
                        </>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>

        {writable ? (
          <aside className="w-full shrink-0 xl:w-72" aria-label={t("guardsPanel")}>
            <Card className="xl:sticky xl:top-4">
              <CardHeader>
                <CardTitle>{t("guardsPanel")}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-2">
                <p className="text-sm text-muted-foreground">{t("dragHint")}</p>
                <div className="relative">
                  <Search
                    aria-hidden
                    className="absolute left-3 top-3 size-5 text-muted-foreground"
                  />
                  <Input
                    className="pl-10"
                    placeholder={t("findGuard")}
                    aria-label={t("findGuard")}
                    value={guardQuery}
                    onChange={(e) => setGuardQuery(e.target.value)}
                  />
                </div>
                <ul className="flex max-h-[60vh] flex-col gap-1 overflow-y-auto">
                  {guards.map((g) => (
                    <li
                      key={g.id}
                      draggable
                      onDragStart={(e) => e.dataTransfer.setData(DRAG_GUARD, g.id)}
                      className="flex cursor-grab items-center gap-2 rounded-md border bg-card px-2 py-1.5 text-sm active:cursor-grabbing"
                    >
                      <UserCheck aria-hidden className="size-4 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{g.fullName}</span>
                      <span className="text-xs text-muted-foreground">
                        {t("hoursShort", { h: g.hoursThisWeek })}
                      </span>
                    </li>
                  ))}
                  {guards.length === 0 ? (
                    <li className="text-sm text-muted-foreground">
                      {t("noGuards")}{" "}
                      <Link href="/staff" className="underline">
                        {t("goStaff")}
                      </Link>
                    </li>
                  ) : null}
                </ul>
              </CardContent>
            </Card>
          </aside>
        ) : null}
      </div>

      {pending ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="confirm-title"
            className="w-full max-w-md rounded-lg bg-card p-6 shadow-xl"
          >
            <h2 id="confirm-title" className="mb-3 text-lg font-bold">
              {t("confirmTitle")}
            </h2>
            <ul className="mb-4 flex flex-col gap-2">
              {pending.warnings.map((w) => (
                <li key={w.code}>
                  <StatusChip status="warn" label={w.message} />
                </li>
              ))}
            </ul>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setPending(null)}>
                {tc("cancel")}
              </Button>
              <Button autoFocus onClick={() => void confirmPending()}>
                {t("confirmYes")}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {newShiftDay && week ? (
        <OneOffShift
          siteId={siteId}
          date={newShiftDay.date}
          postId={newShiftDay.postId}
          onClose={() => setNewShiftDay(null)}
          onSaved={() => {
            setNewShiftDay(null);
            setMessage(t("shiftAdded"));
            void load();
          }}
        />
      ) : null}
    </div>
  );
}

function OneOffShift({
  siteId,
  date,
  postId,
  onClose,
  onSaved,
}: {
  siteId: string;
  date: string;
  postId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations("schedule");
  const tc = useTranslations("common");
  const [startTime, setStartTime] = useState("06:00");
  const [hours, setHours] = useState(12);
  const [required, setRequired] = useState(1);
  const [isOpen, setIsOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api("/v1/shifts", {
        method: "POST",
        body: {
          siteId,
          postId: postId || null,
          date,
          startTime,
          durationMinutes: hours * 60,
          requiredGuards: required,
          isOpen,
        },
      });
      onSaved();
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="oneoff-title"
        onSubmit={save}
        onClick={(e) => e.stopPropagation()}
        className="flex w-full max-w-sm flex-col gap-3 rounded-lg bg-card p-6 shadow-xl"
      >
        <h2 id="oneoff-title" className="text-lg font-bold">
          {t("oneOffTitle", { date })}
        </h2>
        <label className="flex flex-col gap-1 text-sm font-semibold">
          {t("pattern.start")}
          <Input
            type="time"
            step={900}
            value={startTime}
            onChange={(e) => setStartTime(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-semibold">
          {t("pattern.hours")}
          <Input
            type="number"
            min={1}
            max={24}
            value={hours}
            onChange={(e) => setHours(Number(e.target.value))}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-semibold">
          {t("pattern.guardsNeeded")}
          <Input
            type="number"
            min={1}
            max={20}
            value={required}
            onChange={(e) => setRequired(Number(e.target.value))}
          />
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="size-5"
            checked={isOpen}
            onChange={(e) => setIsOpen(e.target.checked)}
          />
          {t("offerNow")}
        </label>
        <FormError message={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            {tc("cancel")}
          </Button>
          <Button type="submit">{tc("save")}</Button>
        </div>
      </form>
    </div>
  );
}

/** Live attendance on a schedule cell (Phase 3): on duty (late?) / done. Nothing for "not yet". */
function DutyChip({ a }: { a: Assignment }) {
  const t = useTranslations("schedule");
  if (a.status === "on_duty")
    return (
      <StatusChip
        size="sm"
        status={a.lateMinutes ? "warn" : "ok"}
        label={a.lateMinutes ? t("onDutyLate", { minutes: a.lateMinutes }) : t("onDuty")}
      />
    );
  if (a.status === "completed") return <StatusChip size="sm" status="idle" label={t("done")} />;
  if (a.status === "no_show") return <StatusChip size="sm" status="danger" label={t("absent")} />;
  return null;
}

/** Patrol % on a schedule cell (spec §10.6, Phase 7): green ≥ 90, amber 70–89, red below. */
function PatrolPercent({ a }: { a: Assignment }) {
  const t = useTranslations("schedule");
  if (a.patrolPercent === null || a.patrolPercent === undefined) return null;
  const tone = completionTone(a.patrolPercent);
  return (
    <span
      data-testid="cell-patrol"
      data-status={tone}
      title={t("patrolPercent")}
      className={cn(
        "text-xs font-semibold tabular-nums",
        tone === "ok"
          ? "text-status-ok-fg"
          : tone === "warn"
            ? "text-status-warn-fg"
            : tone === "danger"
              ? "text-status-danger-fg"
              : "text-muted-foreground",
      )}
    >
      {a.patrolPercent}%
    </span>
  );
}
