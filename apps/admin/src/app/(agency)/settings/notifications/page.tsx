"use client";

import { type MyNotifications, type StaffChannel, STAFF_CHANNELS } from "@guardops/shared";
import { ArrowDown, ArrowUp, BellRing, BellOff, Save, Send } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { BackToSettings } from "@/components/company/settings-editor";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError, api, errorText } from "@/lib/api";

/** VAPID public key (URL-safe base64) → the bytes PushManager wants. */
function keyBytes(b64: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

const pushSupported = () =>
  typeof window !== "undefined" &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window;

/**
 * My alert settings (spec §14): my phone, my "yes" to WhatsApp, the order to try (WhatsApp → SMS →
 * email by default; email is always the last resort), free browser alerts on this computer or phone,
 * and a test message.
 */
export default function MyNotificationsPage() {
  const t = useTranslations("myAlerts");
  const tc = useTranslations("common");
  const [me, setMe] = useState<MyNotifications | null>(null);
  const [phone, setPhone] = useState("");
  const [optIn, setOptIn] = useState(false);
  const [order, setOrder] = useState<StaffChannel[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [fieldErr, setFieldErr] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [browserOn, setBrowserOn] = useState<boolean | null>(null);

  const fill = (m: MyNotifications) => {
    setMe(m);
    setPhone(m.phone ?? "");
    setOptIn(m.whatsappOptIn);
    setOrder(m.order);
  };

  useEffect(() => {
    api<MyNotifications>("/v1/me/notifications")
      .then(fill)
      .catch((e: unknown) => setError(errorText(e, tc("error"), tc("offline"))));
    if (pushSupported())
      void navigator.serviceWorker
        .getRegistration("/sw.js")
        .then((r) => r?.pushManager.getSubscription())
        .then((s) => setBrowserOn(!!s))
        .catch(() => setBrowserOn(false));
  }, [tc]);

  const all: StaffChannel[] = [...order, ...STAFF_CHANNELS.filter((c) => !order.includes(c))];
  const move = (c: StaffChannel, d: -1 | 1) => {
    const list = order.includes(c) ? [...order] : [...order, c];
    const i = list.indexOf(c);
    const j = i + d;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j]!, list[i]!];
    setOrder(list);
  };
  const toggle = (c: StaffChannel) =>
    setOrder((o) => (o.includes(c) ? (o.length > 1 ? o.filter((x) => x !== c) : o) : [...o, c]));

  const save = async () => {
    setBusy(true);
    setError(null);
    setFieldErr({});
    setSaved(null);
    try {
      fill(
        await api<MyNotifications>("/v1/me/notifications", {
          method: "PUT",
          body: { phone: phone.trim() || null, whatsappOptIn: optIn, order },
        }),
      );
      setSaved(tc("saved"));
    } catch (e) {
      if (e instanceof ApiError) setFieldErr(e.fieldErrors);
      setError(errorText(e, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  };

  const enableBrowser = async () => {
    setError(null);
    try {
      if (!me?.webPush.publicKey) throw new Error("no key");
      const perm = await Notification.requestPermission();
      if (perm !== "granted") return setError(t("browserDenied"));
      const reg = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes(me.webPush.publicKey),
      });
      const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
      await api("/v1/me/notifications/web-push", { method: "POST", body: json });
      setBrowserOn(true);
    } catch (e) {
      setError(errorText(e, t("browserFailed"), tc("offline")));
    }
  };

  const disableBrowser = async () => {
    try {
      const reg = await navigator.serviceWorker.getRegistration("/sw.js");
      const sub = await reg?.pushManager.getSubscription();
      if (sub) {
        await api("/v1/me/notifications/web-push", {
          method: "DELETE",
          body: { endpoint: sub.endpoint },
        });
        await sub.unsubscribe();
      }
      setBrowserOn(false);
    } catch (e) {
      setError(errorText(e, tc("error"), tc("offline")));
    }
  };

  const test = async () => {
    try {
      await api("/v1/me/notifications/test", { method: "POST" });
      setSaved(t("testSent"));
    } catch (e) {
      setError(errorText(e, tc("error"), tc("offline")));
    }
  };

  return (
    <>
      <BackToSettings />
      <PageHeader title={t("title")} description={t("description")} />
      <FormError message={error} />
      {!me ? (
        <Skeleton className="h-64 w-full max-w-2xl" />
      ) : (
        <div className="flex max-w-2xl flex-col gap-6">
          <Card className="flex flex-col gap-4 p-5">
            <Field label={t("phone")} hint={t("phoneHint")} error={fieldErr.phone}>
              {({ inputId }) => (
                <Input
                  id={inputId}
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+232 76 123 456"
                />
              )}
            </Field>
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1 size-6"
                checked={optIn}
                onChange={(e) => setOptIn(e.target.checked)}
              />
              <span>
                <span className="block font-semibold">{t("whatsappYes")}</span>
                <span className="block text-sm text-muted-foreground">{t("whatsappConsent")}</span>
              </span>
            </label>
            <p className="text-sm text-muted-foreground">
              {t("email", { email: me.email ?? "—" })}
            </p>
          </Card>

          <Card className="flex flex-col gap-3 p-5">
            <h2 className="font-semibold">{t("order")}</h2>
            <p className="text-sm text-muted-foreground">{t("orderHelp")}</p>
            <ol className="flex flex-col gap-2">
              {all.map((c) => {
                const on = order.includes(c);
                const notSetUp = !me.available[c];
                return (
                  <li key={c} className="flex items-center gap-3 rounded-md border bg-card p-2">
                    <input
                      type="checkbox"
                      className="size-5"
                      aria-label={t(`channel.${c}`)}
                      checked={on}
                      onChange={() => toggle(c)}
                    />
                    <span className="w-6 text-sm tabular-nums text-muted-foreground">
                      {on ? order.indexOf(c) + 1 : ""}
                    </span>
                    <span className="flex-1 font-medium">
                      {t(`channel.${c}`)}
                      {notSetUp ? (
                        <span className="ml-2 text-sm font-normal text-muted-foreground">
                          ({t("notSetUp")})
                        </span>
                      ) : null}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon"
                      icon={ArrowUp}
                      aria-label={t("up")}
                      disabled={!on || order.indexOf(c) === 0}
                      onClick={() => move(c, -1)}
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      icon={ArrowDown}
                      aria-label={t("down")}
                      disabled={!on || order.indexOf(c) === order.length - 1}
                      onClick={() => move(c, 1)}
                    />
                  </li>
                );
              })}
            </ol>
          </Card>

          <div className="flex flex-wrap items-center gap-3">
            <Button icon={Save} onClick={() => void save()} disabled={busy}>
              {busy ? tc("saving") : tc("save")}
            </Button>
            <Button variant="secondary" icon={Send} onClick={() => void test()}>
              {t("test")}
            </Button>
            {saved ? (
              <span role="status" className="text-sm font-medium text-status-ok-fg">
                {saved}
              </span>
            ) : null}
          </div>

          <Card className="flex flex-col gap-3 p-5">
            <h2 className="font-semibold">{t("browser")}</h2>
            <p className="text-sm text-muted-foreground">{t("browserHelp")}</p>
            {!pushSupported() || !me.webPush.publicKey ? (
              <p className="text-sm">
                {!me.webPush.publicKey ? t("browserNotSetUp") : t("browserNo")}
              </p>
            ) : browserOn ? (
              <Button variant="secondary" icon={BellOff} onClick={() => void disableBrowser()}>
                {t("browserOff")}
              </Button>
            ) : (
              <Button icon={BellRing} onClick={() => void enableBrowser()}>
                {t("browserOn")}
              </Button>
            )}
            <p className="text-sm text-muted-foreground">
              {t("browserCount", { count: me.webPush.subscriptions })}
            </p>
          </Card>
        </div>
      )}
    </>
  );
}
