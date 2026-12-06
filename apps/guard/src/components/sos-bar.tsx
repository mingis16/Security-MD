import * as Linking from "expo-linking";
import { MessageSquareWarning } from "lucide-react-native";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { helpPhones, sosSmsText, sosSmsUrl } from "../lib/alerts";
import { sendSos } from "../lib/actions";
import { cachedHelp } from "../lib/services";
import { useApp } from "../lib/store";
import { BigButton } from "./big-button";
import { SosButton } from "./sos-button";

/**
 * The SOS button wired to the queue; shown on every tab (spec §5.2 "always reachable"). With no signal
 * the SOS waits in the queue, and the guard can also text the supervisor (Phase 7): the phone's messages
 * app opens with the numbers, the words and a map link filled in — the guard only presses Send.
 */
export function SosBar() {
  const { t } = useTranslation();
  const assignmentId = useApp((s) => s.today?.current?.assignmentId ?? null);
  const guardName = useApp((s) => s.today?.guard.fullName ?? "");
  const siteName = useApp((s) => s.today?.current?.site.name ?? null);
  const [msg, setMsg] = useState<string | null>(null);
  const [sms, setSms] = useState<string | null>(null);
  const [noNumber, setNoNumber] = useState(false);

  const trigger = () => {
    setMsg(t("clock.saving"));
    setSms(null);
    setNoNumber(false);
    void sendSos(assignmentId)
      .then(async (o) => {
        if (o.kind === "answered") return setMsg(t("clock.sosSent"));
        setMsg(t("clock.sosSaved"));
        const url = sosSmsUrl(
          helpPhones(await cachedHelp()),
          sosSmsText(t("sos.smsBody", { name: guardName, site: siteName ?? "—" }), o.location),
        );
        if (url) setSms(url);
        else setNoNumber(true);
      })
      .catch(() => setMsg(t("clock.sosSaved")));
  };

  return (
    <View className="gap-2">
      <SosButton onTrigger={trigger} />
      {msg ? (
        <Text
          accessibilityLiveRegion="polite"
          className="text-center text-lg font-semibold text-slate-900 dark:text-slate-50"
        >
          {msg}
        </Text>
      ) : null}
      {sms ? (
        <BigButton
          testID="sos-sms"
          status="danger"
          icon={MessageSquareWarning}
          label={t("sos.smsButton")}
          onPress={() => void Linking.openURL(sms)}
        />
      ) : null}
      {noNumber ? (
        <Text className="text-center text-base text-slate-700 dark:text-slate-300">
          {t("sos.noNumber")}
        </Text>
      ) : null}
    </View>
  );
}
