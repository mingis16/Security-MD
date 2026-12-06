import { TRACKING_CONSENT_VERSION } from "@guardops/shared";
import { router } from "expo-router";
import {
  BatteryMedium,
  Bell,
  CalendarClock,
  Check,
  Clock,
  MapPinned,
  X,
} from "lucide-react-native";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { BigButton } from "@/components/big-button";
import { Screen } from "@/components/screen";
import { feedback } from "@/feedback";
import { api } from "@/lib/api";
import { isClockedIn, localClockState } from "@/lib/local-clock";
import { kv } from "@/lib/services";
import { appStore } from "@/lib/store";
import { syncTracking } from "@/lib/tracking-task";
import { useTokens } from "@/theme";

const POINTS = [
  { icon: Clock, key: "tracking.consentOnlyShift" },
  { icon: MapPinned, key: "tracking.consentWhoSees" },
  { icon: Bell, key: "tracking.consentNotice" },
  { icon: BatteryMedium, key: "tracking.consentBattery" },
  { icon: CalendarClock, key: "tracking.consentKept" },
] as const;

/**
 * Asked once (and again if the wording changes) before live tracking starts (spec §9.7, §16): what is
 * shared, when, who sees it, how long it is kept. "Not now" is always allowed.
 */
export default function TrackingConsentScreen() {
  const { t } = useTranslation();
  const tokens = useTokens();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const agree = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await api("POST", "/v1/me/consents/tracking", { version: TRACKING_CONSENT_VERSION });
      const today = appStore.get().today;
      if (today) {
        const next = {
          ...today,
          tracking: { ...today.tracking, consentVersion: TRACKING_CONSENT_VERSION },
        };
        appStore.set({ today: next });
        await kv.set("today.cache", JSON.stringify(next));
        const card = next.current;
        const local = card ? await localClockState(kv, card.assignmentId) : null;
        await syncTracking(next, card ? isClockedIn(card, local) : false);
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
      title={t("tracking.consentTitle")}
      say={(tt) => [tt("tracking.consentTitle"), ...POINTS.map((p) => tt(p.key))].join(". ")}
      footer={
        <>
          <BigButton
            testID="consent-agree"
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
