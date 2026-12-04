"use client";

import { ArrowLeft, Building2, Pencil, Plus, Save, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Field, Input } from "@/components/ui/field";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { api, ApiError, errorText } from "@/lib/api";
import { useSession } from "@/lib/session";

interface ClientRow {
  id: string;
  name: string;
  contactName: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  notes: string | null;
  siteCount?: number;
}

type Draft = Omit<ClientRow, "id" | "siteCount">;
const blank: Draft = { name: "", contactName: "", contactPhone: "", contactEmail: "", notes: "" };

function ClientForm({
  initial,
  onSave,
  onCancel,
}: {
  initial: Draft;
  onSave: (d: Draft) => Promise<void>;
  onCancel: () => void;
}) {
  const t = useTranslations("clients");
  const tc = useTranslations("common");
  const [d, setD] = useState<Draft>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fe, setFe] = useState<Record<string, string>>({});
  const set = (k: keyof Draft) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setD({ ...d, [k]: e.target.value });

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFe({});
    try {
      await onSave(d);
    } catch (err) {
      if (err instanceof ApiError) setFe(err.fieldErrors);
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t("name")} error={fe.name}>
          {({ inputId, invalid }) => (
            <Input
              id={inputId}
              aria-invalid={invalid || undefined}
              value={d.name}
              onChange={set("name")}
            />
          )}
        </Field>
        <Field label={t("contactName")} error={fe.contactName}>
          {({ inputId }) => (
            <Input id={inputId} value={d.contactName ?? ""} onChange={set("contactName")} />
          )}
        </Field>
        <Field label={t("contactPhone")} error={fe.contactPhone}>
          {({ inputId }) => (
            <Input
              id={inputId}
              type="tel"
              value={d.contactPhone ?? ""}
              onChange={set("contactPhone")}
            />
          )}
        </Field>
        <Field label={t("contactEmail")} error={fe.contactEmail}>
          {({ inputId, invalid }) => (
            <Input
              id={inputId}
              type="email"
              aria-invalid={invalid || undefined}
              value={d.contactEmail ?? ""}
              onChange={set("contactEmail")}
            />
          )}
        </Field>
      </div>
      <Field label={t("notes")} error={fe.notes}>
        {({ inputId }) => (
          <textarea
            id={inputId}
            rows={3}
            className="rounded-md border border-input bg-card p-3"
            value={d.notes ?? ""}
            onChange={set("notes")}
          />
        )}
      </Field>
      <FormError message={error} />
      <div className="flex gap-2">
        <Button type="submit" icon={Save} loading={busy} disabled={d.name.trim().length < 2}>
          {tc("save")}
        </Button>
        <Button type="button" variant="ghost" icon={X} onClick={onCancel}>
          {tc("cancel")}
        </Button>
      </div>
    </form>
  );
}

/** Sites → Clients: the businesses that hire the company. */
export default function ClientsPage() {
  const t = useTranslations("clients");
  const tc = useTranslations("common");
  const ts = useTranslations("sites");
  const { can } = useSession();
  const [clients, setClients] = useState<ClientRow[] | null>(null);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const writable = can("sites.write");

  const load = useCallback(() => {
    api<ClientRow[]>("/v1/clients")
      .then(setClients)
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [tc]);
  useEffect(load, [load]);

  async function save(id: string | "new", d: Draft) {
    await api(id === "new" ? "/v1/clients" : `/v1/clients/${id}`, {
      method: id === "new" ? "POST" : "PUT",
      body: d,
    });
    setEditing(null);
    setMessage(tc("saved"));
    load();
  }

  async function remove(c: ClientRow) {
    if (!window.confirm(t("confirmRemove", { name: c.name }))) return;
    setError(null);
    try {
      await api(`/v1/clients/${c.id}`, { method: "DELETE" });
      setMessage(t("removed", { name: c.name }));
      load();
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    }
  }

  return (
    <div className="max-w-4xl">
      <Link
        href="/sites"
        className="mb-4 inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground [&_svg]:size-4"
      >
        <ArrowLeft aria-hidden />
        {ts("title")}
      </Link>
      <PageHeader
        title={t("title")}
        description={t("body")}
        action={
          writable && editing !== "new" ? (
            <Button icon={Plus} onClick={() => setEditing("new")}>
              {t("add")}
            </Button>
          ) : null
        }
      />
      <div className="mb-4 flex flex-col gap-3">
        <FormSuccess message={message} />
        <FormError message={error} />
      </div>
      {editing === "new" ? (
        <Card className="mb-4">
          <CardContent className="pt-6">
            <ClientForm
              initial={blank}
              onSave={(d) => save("new", d)}
              onCancel={() => setEditing(null)}
            />
          </CardContent>
        </Card>
      ) : null}
      {!clients ? (
        <Skeleton className="h-16 w-full" />
      ) : clients.length === 0 && editing !== "new" ? (
        <EmptyState
          icon={Building2}
          title={t("emptyTitle")}
          body={t("emptyBody")}
          actionLabel={t("add")}
          onAction={writable ? () => setEditing("new") : undefined}
        />
      ) : (
        <Card>
          <ul className="divide-y">
            {clients.map((c) =>
              editing === c.id ? (
                <li key={c.id} className="p-4">
                  <ClientForm
                    initial={c}
                    onSave={(d) => save(c.id, d)}
                    onCancel={() => setEditing(null)}
                  />
                </li>
              ) : (
                <li key={c.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <div className="min-w-48 flex-1">
                    <p className="font-semibold">{c.name}</p>
                    <p className="text-sm text-muted-foreground">
                      {[c.contactName, c.contactPhone, c.contactEmail].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                  {writable ? (
                    <>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={Pencil}
                        onClick={() => setEditing(c.id)}
                      >
                        {t("edit")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={Trash2}
                        onClick={() => void remove(c)}
                      >
                        {t("remove")}
                      </Button>
                    </>
                  ) : null}
                </li>
              ),
            )}
          </ul>
        </Card>
      )}
    </div>
  );
}
