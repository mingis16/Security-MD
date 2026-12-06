import type { GuardHelp } from "@guardops/shared";
import * as Linking from "expo-linking";
import { router, useFocusEffect } from "expo-router";
import {
  BatteryCharging,
  BookOpen,
  Languages,
  Lock,
  MessageCircle,
  Phone,
} from "lucide-react-native";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text } from "react-native";
import { BigButton } from "@/components/big-button";
import { Screen } from "@/components/screen";
import { SosBar } from "@/components/sos-bar";
import { api } from "@/lib/api";
import { kv } from "@/lib/services";
import { lock } from "@/lib/session";

const CACHE = "help.cache";

/** Help (spec §5.2, §12.1): call or WhatsApp the supervisor, replay the guide, change language. */
export default function HelpScreen() {
  const { t } = useTranslation();
  const [help, setHelp] = useState<GuardHelp | null>(null);

  useFocusEffect(
    useCallback(() => {
      void api<GuardHelp>("GET", "/v1/me/help")
        .then(async (h) => {
          setHelp(h);
          await kv.set(CACHE, JSON.stringify(h));
        })
        .catch(async () => {
          const raw = await kv.get(CACHE);
          if (raw) setHelp(JSON.parse(raw) as GuardHelp);
        });
    }, []),
  );

  const sup = help?.supervisor ?? null;
  const digits = (p: string) => p.replace(/[^\d+]/g, "");
  return (
    <Screen
      title={t("help.title")}
      say={(tt) =>
        [tt("help.call"), tt("help.whatsapp"), tt("help.tutorial"), tt("help.language")].join(". ")
      }
      footer={<SosBar />}
    >
      {sup ? (
        <>
          <Text className="text-2xl font-bold text-slate-900 dark:text-slate-50">{sup.name}</Text>
          <BigButton
            status="ok"
            icon={Phone}
            label={t("help.call")}
            onPress={() => void Linking.openURL(`tel:${digits(sup.phone)}`)}
          />
          <BigButton
            status="ok"
            icon={MessageCircle}
            label={t("help.whatsapp")}
            onPress={() =>
              void Linking.openURL(`https://wa.me/${digits(sup.phone).replace("+", "")}`)
            }
          />
        </>
      ) : help?.companyPhone ? (
        <BigButton
          status="ok"
          icon={Phone}
          label={t("help.callCompany")}
          onPress={() => void Linking.openURL(`tel:${digits(help.companyPhone!)}`)}
        />
      ) : (
        <Text className="text-xl text-slate-900 dark:text-slate-50">{t("help.noNumber")}</Text>
      )}
      <BigButton
        status="idle"
        icon={BookOpen}
        label={t("help.tutorial")}
        onPress={() => router.push({ pathname: "/welcome/tutorial", params: { from: "help" } })}
      />
      <BigButton
        status="idle"
        icon={BatteryCharging}
        label={t("battery.title")}
        onPress={() => router.push("/battery-guide")}
      />
      <BigButton
        status="idle"
        icon={Languages}
        label={t("help.language")}
        onPress={() => router.push({ pathname: "/welcome/language", params: { from: "help" } })}
      />
      <BigButton
        status="idle"
        icon={Lock}
        label={t("help.signOut")}
        onPress={() => {
          lock();
          router.replace("/pin");
        }}
      />
    </Screen>
  );
}
