import { Battery, CloudCheck, LogIn, LogOut, MapPin, Satellite, Save } from "lucide-react-native";
import { Redirect } from "expo-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { BigButton } from "@/components/big-button";
import { PatrolCard, type PatrolButtonState } from "@/components/patrol-card";
import { ReadAloudButton } from "@/components/read-aloud-button";
import { SosButton } from "@/components/sos-button";
import { StatusChip } from "@/components/status-chip";
import { TabBarPreview } from "@/components/tab-bar-preview";
import { feedback } from "@/feedback";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View className="gap-3">
      <Text className="text-xl font-bold text-slate-900 dark:text-slate-50">{title}</Text>
      {children}
    </View>
  );
}

/**
 * Phase 0 mobile UI kit showcase (spec §18 Phase 0). Every guard-app building block in all its states,
 * for the founder's look-and-feel approval. Nothing here talks to the server. Development builds only.
 */
export default function KitScreen() {
  if (!__DEV__) return <Redirect href="/" />;
  return <Kit />;
}

function Kit() {
  const { t } = useTranslation();
  const [clockedIn, setClockedIn] = useState(false);
  const [patrol, setPatrol] = useState<{ done: number; state: PatrolButtonState }>({
    done: 4,
    state: "due",
  });

  return (
    <SafeAreaView className="flex-1 bg-slate-50 dark:bg-slate-950">
      <ScrollView contentContainerClassName="gap-8 p-4 pb-16">
        <View className="flex-row items-center justify-between gap-4">
          <View className="flex-1">
            <Text className="text-3xl font-extrabold text-slate-900 dark:text-slate-50">
              {t("kit.title")}
            </Text>
            <Text className="text-lg text-slate-600 dark:text-slate-400">{t("kit.intro")}</Text>
          </View>
          <ReadAloudButton text={t("kit.readAloudSample")} />
        </View>

        <View className="rounded-lg border border-status-warn-border bg-status-warn-bg p-3 dark:border-status-dark-warn-border dark:bg-status-dark-warn-bg">
          <Text className="text-lg font-semibold text-status-warn-fg dark:text-status-dark-warn-fg">
            STUB · {t("kit.note")}
          </Text>
        </View>

        <Section title={t("kit.chips")}>
          <View className="flex-row flex-wrap gap-2">
            <StatusChip status="ok" icon={Satellite} label={t("kit.gpsGood")} />
            <StatusChip status="warn" icon={Satellite} label={t("kit.gpsWeak")} />
            <StatusChip status="warn" icon={Save} label={t("guard.savedWillSend")} />
            <StatusChip status="ok" icon={CloudCheck} label={t("guard.sent")} />
            <StatusChip status="ok" icon={Battery} label={t("kit.battery", { pct: 82 })} />
            <StatusChip status="danger" label={t("status.late")} />
            <StatusChip status="idle" label={t("status.notYet")} />
          </View>
        </Section>

        <Section title={t("kit.giantButton")}>
          <BigButton
            size="giant"
            status="idle"
            icon={MapPin}
            label={t("clock.tooFar")}
            sublabel={t("clock.away", { distance: "420 m" })}
            disabled
          />
          {clockedIn ? (
            <BigButton
              testID="clock-out"
              size="giant"
              status="danger"
              icon={LogOut}
              label={t("actions.clockOut")}
              onPress={() => {
                feedback.success();
                setClockedIn(false);
              }}
            />
          ) : (
            <BigButton
              testID="clock-in"
              size="giant"
              status="ok"
              icon={LogIn}
              label={t("actions.clockIn")}
              onPress={() => {
                feedback.success();
                setClockedIn(true);
              }}
            />
          )}
        </Section>

        <Section title={t("kit.patrolCard")}>
          <PatrolCard
            done={patrol.done}
            total={23}
            minutesToNext={12}
            state={patrol.state}
            onPress={() => {
              feedback.success();
              setPatrol((p) => ({ done: Math.min(p.done + 1, 23), state: "notYet" }));
            }}
          />
          <PatrolCard done={7} total={23} minutesToNext={0} state="late" />
          <PatrolCard done={7} total={23} minutesToNext={5} state="outside" />
        </Section>

        <Section title={t("kit.buttons")}>
          <BigButton status="ok" icon={Save} label={t("actions.save")} />
          <BigButton status="idle" icon={Save} label={t("actions.skipNote")} />
        </Section>

        <Section title={t("kit.sos")}>
          <SosButton onTrigger={() => Alert.alert(t("actions.sos"), t("clock.sosSent"))} />
        </Section>

        <TabBarPreview />
      </ScrollView>
    </SafeAreaView>
  );
}
