import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { sendSos } from "../lib/actions";
import { useApp } from "../lib/store";
import { SosButton } from "./sos-button";

/** The SOS button wired to the queue; shown on every tab (spec §5.2 "always reachable"). */
export function SosBar() {
  const { t } = useTranslation();
  const assignmentId = useApp((s) => s.today?.current?.assignmentId ?? null);
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <View className="gap-2">
      <SosButton
        onTrigger={() => {
          setMsg(t("clock.saving"));
          void sendSos(assignmentId)
            .then((o) => setMsg(o.kind === "answered" ? t("clock.sosSent") : t("clock.sosSaved")))
            .catch(() => setMsg(t("clock.sosSaved")));
        }}
      />
      {msg ? (
        <Text
          accessibilityLiveRegion="polite"
          className="text-center text-lg font-semibold text-slate-900 dark:text-slate-50"
        >
          {msg}
        </Text>
      ) : null}
    </View>
  );
}
