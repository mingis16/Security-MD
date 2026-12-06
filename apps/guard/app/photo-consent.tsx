import { PHOTO_CONSENT_VERSION } from "@guardops/shared";
import { router } from "expo-router";
import { Building2, Check, ScanFace, Trash2, X } from "lucide-react-native";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { BigButton } from "@/components/big-button";
import { Screen } from "@/components/screen";
import { feedback } from "@/feedback";
import { api } from "@/lib/api";
import { kv } from "@/lib/services";
import { appStore } from "@/lib/store";
import { useTokens } from "@/theme";

const POINTS = [
  { icon: ScanFace, key: "photoConsent.why" },
  { icon: Building2, key: "photoConsent.clients" },
  { icon: Trash2, key: "photoConsent.kept" },
] as const;

/**
 * Asked again when the face-photo text changes (spec §9.4). v2 (Phase 8, D-093) adds: clients may see
 * the clock-in photo. Until the guard agrees, clients never see it. "Not now" is always allowed.
 */
export default function PhotoConsentScreen() {
  const { t } = useTranslation();
  const tokens = useTokens();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const agree = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await api("POST", "/v1/me/consents/photo", { version: PHOTO_CONSENT_VERSION });
      const today = appStore.get().today;
      if (today) {
        const next = { ...today, photoConsentVersion: PHOTO_CONSENT_VERSION };
        appStore.set({ today: next });
        await kv.set("today.cache", JSON.stringify(next));
      }
      feedback.success();
      router.replace("/(tabs)");
    } catch {
      feedback.error();
      setMsg(t("tracking.consentOffline"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      title={t("photoConsent.title")}
      say={(tt) => [tt("photoConsent.title"), ...POINTS.map((p) => tt(p.key))].join(". ")}
      footer={
        <>
          <BigButton
            testID="photo-consent-agree"
            status="ok"
            icon={Check}
            label={t("tracking.consentAgree")}
            disabled={busy}
            onPress={() => void agree()}
          />
          <BigButton
            status="idle"
            icon={X}
            label={t("tracking.consentLater")}
            onPress={() => router.replace("/(tabs)")}
          />
        </>
      }
    >
      {POINTS.map((p) => (
        <View
          key={p.key}
          className="flex-row items-start gap-4 rounded-xl bg-white p-4 dark:bg-slate-900"
        >
          <p.icon color={tokens.surface.foreground} size={32} />
          <Text className="flex-1 text-xl leading-8 text-slate-900 dark:text-slate-50">
            {t(p.key)}
          </Text>
        </View>
      ))}
      {msg ? (
        <Text className="text-xl font-semibold text-status-danger-fg dark:text-status-dark-danger-fg">
          {msg}
        </Text>
      ) : null}
    </Screen>
  );
}
