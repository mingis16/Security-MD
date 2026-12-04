"use client";

import type { GeoPolygon, PatrolOverride, Position } from "@guardops/shared";
import { Plus, Printer, QrCode, Save, Search, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import type { z } from "zod";
import { SiteMap } from "@/components/map/site-map";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { api, ApiError, errorText } from "@/lib/api";
import { useSession } from "@/lib/session";
import { PatrolOverrideForm, type ResolvedPatrol } from "./patrol-override";

type Override = z.infer<typeof PatrolOverride>;

interface Checkpoint {
  id: string;
  label: string;
  tagUid: string;
  routeOrder: number;
  location: { type: "Point"; coordinates: Position } | null;
}

interface Post {
  id: string;
  name: string;
  instructions: string | null;
  patrolOverrides: Override | null;
  patrol: ResolvedPatrol | null;
  checkpoints: Checkpoint[];
}

export interface SiteDetail {
  id: string;
  clientId: string | null;
  name: string;
  address: string | null;
  timezone: string;
  boundary: GeoPolygon;
  radiusM: number | null;
  indoor: boolean;
  accuracyThresholdM: number | null;
  patrolOverrides: Override | null;
  patrol: ResolvedPatrol | null;
  posts: Post[];
}

interface Draft {
  clientId: string | null;
  name: string;
  address: string;
  boundary: GeoPolygon | null;
  radiusM: number | null;
  indoor: boolean;
  accuracyThresholdM: number | null;
  patrolOverrides: Override | null;
}

function AddressSearch({ onPick }: { onPick: (p: Position, label: string) => void }) {
  const t = useTranslations("sites.form");
  const tc = useTranslations("common");
  const [q, setQ] = useState("");
  const [results, setResults] = useState<{ label: string; lon: number; lat: number }[] | null>(
    null,
  );
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function search() {
    if (q.trim().length < 3) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await api<{
        enabled: boolean;
        results: { label: string; lon: number; lat: number }[];
      }>(`/v1/geo/search?q=${encodeURIComponent(q)}`);
      if (!r.enabled) setNote(t("searchOff"));
      else if (!r.results.length) setNote(t("searchNone"));
      setResults(r.results);
    } catch (err) {
      setNote(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2">
        <Input
          placeholder={t("searchPlaceholder")}
          aria-label={t("searchPlaceholder")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void search();
            }
          }}
        />
        <Button
          type="button"
          variant="secondary"
          icon={Search}
          loading={busy}
          onClick={() => void search()}
        >
          {t("find")}
        </Button>
      </div>
      {note ? <p className="text-sm text-muted-foreground">{note}</p> : null}
      {results?.length ? (
        <ul className="divide-y rounded-md border">
          {results.map((r) => (
            <li key={`${r.lon},${r.lat}`}>
              <button
                type="button"
                className="w-full px-3 py-2 text-left text-sm hover:bg-muted"
                onClick={() => {
                  onPick([r.lon, r.lat], r.label);
                  setResults(null);
                }}
              >
                {r.label}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function PostCard({
  post,
  writable,
  onChanged,
  canRemove,
}: {
  post: Post;
  writable: boolean;
  onChanged: () => void;
  canRemove: boolean;
}) {
  const t = useTranslations("sites.posts");
  const tc = useTranslations("common");
  const [name, setName] = useState(post.name);
  const [instructions, setInstructions] = useState(post.instructions ?? "");
  const [overrides, setOverrides] = useState<Override | null>(post.patrolOverrides);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function run(fn: () => Promise<unknown>, ok?: string) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await fn();
      if (ok) setMessage(ok);
      onChanged();
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardContent className="flex flex-col gap-4 pt-6">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("name")}>
            {({ inputId }) => (
              <Input
                id={inputId}
                value={name}
                disabled={!writable}
                onChange={(e) => setName(e.target.value)}
              />
            )}
          </Field>
        </div>
        <Field label={t("instructions")} hint={t("instructionsHint")}>
          {({ inputId, describedBy }) => (
            <textarea
              id={inputId}
              aria-describedby={describedBy}
              rows={4}
              disabled={!writable}
              className="rounded-md border border-input bg-card p-3"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
            />
          )}
        </Field>
        <PatrolOverrideForm
          value={overrides}
          onChange={setOverrides}
          resolved={post.patrol}
          level="post"
        />
        {writable ? (
          <div className="flex flex-wrap gap-2">
            <Button
              icon={Save}
              loading={busy}
              onClick={() =>
                void run(
                  () =>
                    api(`/v1/posts/${post.id}`, {
                      method: "PUT",
                      body: { name, instructions, patrolOverrides: overrides },
                    }),
                  tc("saved"),
                )
              }
            >
              {tc("save")}
            </Button>
            {canRemove ? (
              <Button
                variant="ghost"
                icon={Trash2}
                onClick={() => {
                  if (window.confirm(t("confirmRemove", { name: post.name })))
                    void run(() => api(`/v1/posts/${post.id}`, { method: "DELETE" }));
                }}
              >
                {t("remove")}
              </Button>
            ) : null}
          </div>
        ) : null}

        <div>
          <h4 className="mb-2 flex items-center gap-2 font-semibold">
            <QrCode aria-hidden className="size-5" />
            {t("checkpoints")}
          </h4>
          {post.checkpoints.length === 0 ? (
            <p className="mb-2 text-sm text-muted-foreground">{t("noCheckpoints")}</p>
          ) : null}
          <ol className="mb-3 flex flex-col gap-1">
            {post.checkpoints.map((c) => (
              <li key={c.id} className="flex items-center gap-2 text-sm">
                <span className="w-6 text-right text-muted-foreground">{c.routeOrder}.</span>
                <span className="flex-1">{c.label}</span>
                <code className="text-xs text-muted-foreground">{c.tagUid}</code>
                {writable ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={Trash2}
                    aria-label={t("removeCheckpoint", { name: c.label })}
                    onClick={() =>
                      void run(() => api(`/v1/checkpoints/${c.id}`, { method: "DELETE" }))
                    }
                  />
                ) : null}
              </li>
            ))}
          </ol>
          {writable ? (
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (!label.trim()) return;
                void run(async () => {
                  await api(`/v1/posts/${post.id}/checkpoints`, {
                    method: "POST",
                    body: { label },
                  });
                  setLabel("");
                });
              }}
            >
              <Input
                placeholder={t("checkpointPlaceholder")}
                aria-label={t("checkpointPlaceholder")}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
              <Button type="submit" variant="secondary" icon={Plus} disabled={!label.trim()}>
                {t("addCheckpoint")}
              </Button>
            </form>
          ) : null}
        </div>
        <FormSuccess message={message} />
        <FormError message={error} />
      </CardContent>
    </Card>
  );
}

/** Add or edit a site: details, the boundary on the map, patrol settings, posts and checkpoints. */
export function SiteEditor({ site, onSaved }: { site: SiteDetail | null; onSaved?: () => void }) {
  const t = useTranslations("sites.form");
  const tp = useTranslations("sites.posts");
  const tc = useTranslations("common");
  const router = useRouter();
  const { can } = useSession();
  const writable = can("sites.write");
  const [clients, setClients] = useState<{ id: string; name: string }[]>([]);
  const [focus, setFocus] = useState<Position | null>(null);
  const [d, setD] = useState<Draft>(() => ({
    clientId: site?.clientId ?? null,
    name: site?.name ?? "",
    address: site?.address ?? "",
    boundary: site?.boundary ?? null,
    radiusM: site?.radiusM ?? null,
    indoor: site?.indoor ?? false,
    accuracyThresholdM: site?.accuracyThresholdM ?? null,
    patrolOverrides: site?.patrolOverrides ?? null,
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [fe, setFe] = useState<Record<string, string>>({});
  const [newPost, setNewPost] = useState("");

  useEffect(() => {
    api<{ id: string; name: string }[]>("/v1/clients")
      .then(setClients)
      .catch(() => undefined);
  }, []);

  const onMapChange = useCallback(
    (boundary: GeoPolygon | null, radiusM: number | null) =>
      setD((x) => ({ ...x, boundary, radiusM })),
    [],
  );

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!d.boundary) {
      setFe({ boundary: t("drawFirst") });
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    setFe({});
    try {
      const body = { ...d, address: d.address || null };
      if (site) {
        await api(`/v1/sites/${site.id}`, { method: "PUT", body });
        setMessage(tc("saved"));
        onSaved?.();
      } else {
        const r = await api<{ id: string }>("/v1/sites", { method: "POST", body });
        router.push(`/sites/${r.id}?created=1`);
      }
    } catch (err) {
      if (err instanceof ApiError) {
        const f = err.fieldErrors;
        // Boundary problems arrive as boundary.coordinates…; show them by the map.
        const b = Object.entries(f).find(([k]) => k.startsWith("boundary"));
        setFe(b ? { ...f, boundary: b[1] } : f);
      }
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  async function removeSite() {
    if (!site || !window.confirm(t("confirmRemove", { name: site.name }))) return;
    try {
      await api(`/v1/sites/${site.id}`, { method: "DELETE" });
      router.push("/sites");
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <form onSubmit={save} className="flex flex-col gap-6" noValidate>
        <Card>
          <CardHeader>
            <CardTitle>{t("details")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t("name")} error={fe.name}>
                {({ inputId, invalid }) => (
                  <Input
                    id={inputId}
                    aria-invalid={invalid || undefined}
                    disabled={!writable}
                    value={d.name}
                    onChange={(e) => setD({ ...d, name: e.target.value })}
                  />
                )}
              </Field>
              <Field label={t("client")} hint={t("clientHint")}>
                {({ inputId }) => (
                  <select
                    id={inputId}
                    disabled={!writable}
                    className="h-11 rounded-md border border-input bg-card px-3"
                    value={d.clientId ?? ""}
                    onChange={(e) => setD({ ...d, clientId: e.target.value || null })}
                  >
                    <option value="">{t("noClient")}</option>
                    {clients.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            </div>
            <Field label={t("address")} error={fe.address}>
              {({ inputId }) => (
                <Input
                  id={inputId}
                  disabled={!writable}
                  value={d.address}
                  onChange={(e) => setD({ ...d, address: e.target.value })}
                />
              )}
            </Field>
            <div className="flex flex-wrap gap-6">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  className="size-5"
                  disabled={!writable}
                  checked={d.indoor}
                  onChange={(e) => setD({ ...d, indoor: e.target.checked })}
                />
                {t("indoor")}
              </label>
              <label className="flex items-center gap-2 text-sm">
                {t("accuracy")}
                <input
                  type="number"
                  min={10}
                  max={200}
                  placeholder={t("accuracyCompany")}
                  disabled={!writable}
                  className="h-11 w-28 rounded-md border border-input bg-card px-3"
                  value={d.accuracyThresholdM ?? ""}
                  onChange={(e) =>
                    setD({
                      ...d,
                      accuracyThresholdM: e.target.value ? Number(e.target.value) : null,
                    })
                  }
                />
                {t("metres")}
              </label>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("boundary")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {writable ? (
              <AddressSearch
                onPick={(p, label) => {
                  setFocus(p);
                  if (!d.address) setD((x) => ({ ...x, address: label.slice(0, 300) }));
                }}
              />
            ) : null}
            <SiteMap
              boundary={d.boundary}
              radiusM={d.radiusM}
              onChange={writable ? onMapChange : undefined}
              focus={focus}
              points={site?.posts.flatMap((p) =>
                p.checkpoints
                  .filter((c) => c.location)
                  .map((c) => ({ id: c.id, label: c.label, position: c.location!.coordinates })),
              )}
            />
            {fe.boundary ? (
              <p role="alert" className="text-sm font-medium text-status-danger-fg">
                {fe.boundary}
              </p>
            ) : null}
          </CardContent>
        </Card>

        <PatrolOverrideForm
          value={d.patrolOverrides}
          onChange={(v) => setD({ ...d, patrolOverrides: v })}
          resolved={site?.patrol ?? null}
          level="site"
        />

        <FormSuccess message={message} />
        <FormError message={error} />
        {writable ? (
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="lg" icon={Save} loading={busy}>
              {site ? tc("save") : t("create")}
            </Button>
            {site ? (
              <Button type="button" variant="ghost" icon={Trash2} onClick={() => void removeSite()}>
                {t("remove")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </form>

      {site ? (
        <section className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xl font-bold">{tp("title")}</h2>
            <Link href={`/sites/${site.id}/posters`}>
              <Button variant="secondary" icon={Printer}>
                {tp("print")}
              </Button>
            </Link>
          </div>
          {site.posts.map((p) => (
            <PostCard
              key={p.id}
              post={p}
              writable={writable}
              onChanged={() => onSaved?.()}
              canRemove={site.posts.length > 1}
            />
          ))}
          {writable ? (
            <form
              className="flex max-w-md gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void api(`/v1/sites/${site.id}/posts`, { method: "POST", body: { name: newPost } })
                  .then(() => {
                    setNewPost("");
                    onSaved?.();
                  })
                  .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
              }}
            >
              <Input
                placeholder={tp("newPlaceholder")}
                aria-label={tp("newPlaceholder")}
                value={newPost}
                onChange={(e) => setNewPost(e.target.value)}
              />
              <Button
                type="submit"
                variant="secondary"
                icon={Plus}
                disabled={newPost.trim().length < 2}
              >
                {tp("add")}
              </Button>
            </form>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
