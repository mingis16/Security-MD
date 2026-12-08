"use client";

import { canAssignRole, INVITABLE_ROLES, type InvitableRole, type Role } from "@guardops/shared";
import { Mail, Power, PowerOff, RotateCw, Send, UserPlus, X } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { BackToSettings } from "@/components/company/settings-editor";
import { SiteScopes } from "@/components/users/site-scopes";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, ApiError, errorText } from "@/lib/api";
import { useSession } from "@/lib/session";

interface UserRow {
  id: string;
  fullName: string;
  email: string | null;
  role: Role;
  status: "active" | "disabled";
  mfaEnabled: boolean;
  /** Client contacts only: the morning report email goes to them (D-121). */
  dailyReport?: boolean | null;
  lastLoginAt: string | null;
}

interface InviteRow {
  id: string;
  email: string;
  fullName: string;
  role: InvitableRole;
  expiresAt: string;
}

function InviteForm({ onDone }: { onDone: (msg: string) => void }) {
  const t = useTranslations();
  const { session } = useSession();
  const roles = INVITABLE_ROLES.filter((r) => canAssignRole(session!.user.role, r));
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<InvitableRole>("SUPERVISOR");
  const [clientId, setClientId] = useState("");
  const [clients, setClients] = useState<{ id: string; name: string }[]>([]);
  const isClient = role === "CLIENT_VIEWER";
  useEffect(() => {
    if (!isClient) return;
    api<{ id: string; name: string }[]>("/v1/clients")
      .then(setClients)
      .catch(() => undefined);
  }, [isClient]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFieldErrors({});
    try {
      const r = await api<{ email: string; emailSent: boolean }>("/v1/users/invitations", {
        method: "POST",
        body: { fullName, email, role, ...(isClient && clientId ? { clientId } : {}) },
      });
      onDone(r.emailSent ? t("users.sent", { email: r.email }) : t("users.notSent"));
      setFullName("");
      setEmail("");
    } catch (err) {
      if (err instanceof ApiError) setFieldErrors(err.fieldErrors);
      setError(errorText(err, t("common.error"), t("common.offline")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t("users.name")} error={fieldErrors.fullName}>
          {({ inputId, invalid }) => (
            <Input
              id={inputId}
              aria-invalid={invalid || undefined}
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
            />
          )}
        </Field>
        <Field label={t("users.email")} error={fieldErrors.email}>
          {({ inputId, invalid }) => (
            <Input
              id={inputId}
              type="email"
              aria-invalid={invalid || undefined}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          )}
        </Field>
      </div>
      <Field label={t("users.role")}>
        {({ inputId }) => (
          <select
            id={inputId}
            value={role}
            onChange={(e) => setRole(e.target.value as InvitableRole)}
            className="h-11 rounded-md border border-input bg-card px-3"
          >
            {roles.map((r) => (
              <option key={r} value={r}>
                {t(`roles.${r}`)}
              </option>
            ))}
          </select>
        )}
      </Field>
      {isClient ? (
        <Field label={t("users.client")} hint={t("users.clientHelp")} error={fieldErrors.clientId}>
          {({ inputId }) => (
            <select
              id={inputId}
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              className="h-11 rounded-md border border-input bg-card px-3"
              data-testid="invite-client"
            >
              <option value="">{t("users.pickClient")}</option>
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          )}
        </Field>
      ) : null}
      <FormError message={error} />
      <div>
        <Button
          type="submit"
          icon={Send}
          loading={busy}
          disabled={!fullName || !email || (isClient && !clientId)}
        >
          {t("users.send")}
        </Button>
      </div>
    </form>
  );
}

/** Settings → Users & roles. */
export default function UsersPage() {
  const t = useTranslations();
  const format = useFormatter();
  const { session, can } = useSession();
  const [users, setUsers] = useState<UserRow[] | null>(null);
  const [invites, setInvites] = useState<InviteRow[]>([]);
  const [showInvite, setShowInvite] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const writable = session?.company.status !== "suspended";

  const load = useCallback(async () => {
    try {
      const [u, i] = await Promise.all([
        api<{ items: UserRow[] }>("/v1/users?kind=web&limit=100"),
        api<InviteRow[]>("/v1/users/invitations"),
      ]);
      setUsers(u.items);
      setInvites(i);
    } catch (err) {
      setError(errorText(err, t("common.error"), t("common.offline")));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(fn: () => Promise<unknown>, success?: string) {
    setError(null);
    setMessage(null);
    try {
      await fn();
      if (success) setMessage(success);
      await load();
    } catch (err) {
      setError(errorText(err, t("common.error"), t("common.offline")));
    }
  }

  const me = session!.user;
  const canManage = can("users.manage") && writable;
  const canInvite = can("users.invite") && writable;

  return (
    <div className="max-w-4xl">
      <BackToSettings />
      <PageHeader
        title={t("users.title")}
        action={
          canInvite ? (
            <Button
              icon={showInvite ? X : UserPlus}
              variant={showInvite ? "secondary" : "primary"}
              onClick={() => setShowInvite((s) => !s)}
            >
              {showInvite ? t("common.cancel") : t("users.invite")}
            </Button>
          ) : null
        }
      />

      {showInvite ? (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>{t("users.inviteTitle")}</CardTitle>
          </CardHeader>
          <CardContent>
            <InviteForm
              onDone={(msg) => {
                setMessage(msg);
                setShowInvite(false);
                void load();
              }}
            />
          </CardContent>
        </Card>
      ) : null}

      <div className="mb-4 flex flex-col gap-3">
        <FormSuccess message={message} />
        <FormError message={error} />
      </div>

      <Card className="mb-6">
        <CardHeader>
          <CardTitle>{t("users.people")}</CardTitle>
        </CardHeader>
        <CardContent>
          {!users ? (
            <div className="flex flex-col gap-2">
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
            </div>
          ) : (
            <ul className="divide-y">
              {users.map((u) => {
                const isMe = u.id === me.id;
                const editable = canManage && !isMe && (u.role !== "OWNER" || me.role === "OWNER");
                return (
                  <li key={u.id} className="flex flex-wrap items-center gap-3 py-3">
                    <div className="min-w-48 flex-1">
                      <p className="font-semibold">{u.fullName}</p>
                      <p className="text-sm text-muted-foreground">{u.email}</p>
                    </div>
                    {editable ? (
                      <select
                        aria-label={t("users.changeRole")}
                        value={u.role}
                        onChange={(e) =>
                          void act(() =>
                            api(`/v1/users/${u.id}`, {
                              method: "PATCH",
                              body: { role: e.target.value },
                            }),
                          )
                        }
                        className="h-9 rounded-md border border-input bg-card px-2 text-sm"
                      >
                        {INVITABLE_ROLES.filter(
                          (r) => r === u.role || canAssignRole(me.role, r),
                        ).map((r) => (
                          <option key={r} value={r}>
                            {t(`roles.${r}`)}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="text-sm font-medium">{t(`roles.${u.role}`)}</span>
                    )}
                    <StatusChip
                      size="sm"
                      status={u.status === "active" ? "ok" : "idle"}
                      label={u.status === "active" ? t("users.active") : t("users.disabled")}
                    />
                    <StatusChip
                      size="sm"
                      status={u.mfaEnabled ? "ok" : "warn"}
                      label={u.mfaEnabled ? t("users.mfaOn") : t("users.mfaOff")}
                    />
                    <span className="w-40 text-sm text-muted-foreground tabular-nums">
                      {u.lastLoginAt
                        ? format.relativeTime(new Date(u.lastLoginAt))
                        : t("users.never")}
                    </span>
                    {editable ? (
                      u.status === "active" ? (
                        <Button
                          size="sm"
                          variant="danger"
                          icon={PowerOff}
                          onClick={() => {
                            if (window.confirm(t("users.confirmOff", { name: u.fullName }))) {
                              void act(() =>
                                api(`/v1/users/${u.id}`, {
                                  method: "PATCH",
                                  body: { status: "disabled" },
                                }),
                              );
                            }
                          }}
                        >
                          {t("users.switchOff")}
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={Power}
                          onClick={() =>
                            void act(() =>
                              api(`/v1/users/${u.id}`, {
                                method: "PATCH",
                                body: { status: "active" },
                              }),
                            )
                          }
                        >
                          {t("users.switchOn")}
                        </Button>
                      )
                    ) : null}
                    {u.role === "CLIENT_VIEWER" && typeof u.dailyReport === "boolean" ? (
                      <label className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          className="size-5"
                          checked={u.dailyReport}
                          disabled={!canManage}
                          onChange={(e) =>
                            void act(() =>
                              api(`/v1/users/${u.id}/daily-report`, {
                                method: "PUT",
                                body: { dailyReport: e.target.checked },
                              }),
                            )
                          }
                        />
                        {t("users.dailyReport")}
                      </label>
                    ) : null}
                    {canManage && (u.role === "SUPERVISOR" || u.role === "CLIENT_VIEWER") ? (
                      <SiteScopes userId={u.id} onSaved={setMessage} />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          {users && users.length <= 1 ? (
            <p className="mt-2 text-muted-foreground">{t("users.none")}</p>
          ) : null}
        </CardContent>
      </Card>

      {invites.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>{t("users.pending")}</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="divide-y">
              {invites.map((i) => (
                <li key={i.id} className="flex flex-wrap items-center gap-3 py-3">
                  <Mail className="size-5 text-muted-foreground" aria-hidden />
                  <div className="min-w-48 flex-1">
                    <p className="font-semibold">{i.fullName}</p>
                    <p className="text-sm text-muted-foreground">
                      {i.email} · {t(`roles.${i.role}`)}
                    </p>
                  </div>
                  <span className="text-sm text-muted-foreground">
                    {t("users.expires", {
                      date: format.dateTime(new Date(i.expiresAt), { dateStyle: "medium" }),
                    })}
                  </span>
                  {canInvite ? (
                    <>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={RotateCw}
                        onClick={() =>
                          void act(
                            () =>
                              api(`/v1/users/invitations/${i.id}/resend`, {
                                method: "POST",
                                body: {},
                              }),
                            t("users.sent", { email: i.email }),
                          )
                        }
                      >
                        {t("users.resend")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={X}
                        onClick={() =>
                          void act(() => api(`/v1/users/invitations/${i.id}`, { method: "DELETE" }))
                        }
                      >
                        {t("users.cancelInvite")}
                      </Button>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
