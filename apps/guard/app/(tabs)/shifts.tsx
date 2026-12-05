import { FlashList } from "@shopify/flash-list";
import { useFocusEffect } from "expo-router";
import { CalendarCheck, Moon, Sun } from "lucide-react-native";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { BigButton } from "@/components/big-button";
import { ReadAloudButton } from "@/components/read-aloud-button";
import { SosBar } from "@/components/sos-bar";
import { feedback } from "@/feedback";
import { api } from "@/lib/api";
import { formatDay, formatTime } from "@/lib/format";
import { kv } from "@/lib/services";
import { useTokens } from "@/theme";

interface MyShift {
  assignmentId: string;
  startAt: string;
  endAt: string;
  status: string;
  siteName: string;
  siteTimezone: string;
  postName: string | null;
}
interface OpenShift {
  id: string;
  startAt: string;
  endAt: string;
  siteName: string;
  siteTimezone: string;
}
type Row =
  { kind: "shift"; s: MyShift } | { kind: "header"; text: string } | { kind: "open"; s: OpenShift };

const CACHE = "shifts.cache";

/** My Shifts (spec §12.1): the next 2 weeks as simple day cards, plus open shifts to take. */
export default function ShiftsScreen() {
  const { t, i18n } = useTranslation();
  const tokens = useTokens();
  const [mine, setMine] = useState<MyShift[]>([]);
  const [open, setOpen] = useState<OpenShift[]>([]);
  const [taken, setTaken] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [m, o] = await Promise.all([
        api<MyShift[]>("GET", "/v1/me/shifts"),
        api<OpenShift[]>("GET", "/v1/me/open-shifts"),
      ]);
      setMine(m);
      setOpen(o);
      await kv.set(CACHE, JSON.stringify(m));
    } catch {
      const raw = await kv.get(CACHE);
      if (raw) setMine(JSON.parse(raw) as MyShift[]);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const rows: Row[] = [
    ...mine.map((s) => ({ kind: "shift" as const, s })),
    ...(open.length ? [{ kind: "header" as const, text: t("shifts.open") }] : []),
    ...open.map((s) => ({ kind: "open" as const, s })),
  ];
  const isNight = (iso: string, tz: string) => {
    const h = Number(formatTime(iso, tz, "en-GB").slice(0, 2));
    return h >= 17 || h < 5;
  };

  return (
    <SafeAreaView edges={["top", "left", "right"]} className="flex-1 bg-slate-50 dark:bg-slate-950">
      <View className="flex-row items-center justify-between px-4 pt-2">
        <Text
          accessibilityRole="header"
          className="text-3xl font-extrabold text-slate-900 dark:text-slate-50"
        >
          {t("shifts.title")}
        </Text>
        <ReadAloudButton
          say={(tt) =>
            mine.length
              ? mine
                  .slice(0, 5)
                  .map(
                    (s) =>
                      `${formatDay(s.startAt, s.siteTimezone, i18n.language)}, ${s.siteName}, ${formatTime(s.startAt, s.siteTimezone)}`,
                  )
                  .join(". ")
              : tt("shifts.none")
          }
        />
      </View>
      <FlashList
        data={rows}
        contentContainerStyle={{ padding: 16 }}
        ItemSeparatorComponent={() => <View className="h-3" />}
        ListEmptyComponent={
          <Text className="text-2xl text-slate-900 dark:text-slate-50">{t("shifts.none")}</Text>
        }
        renderItem={({ item }) => {
          if (item.kind === "header") {
            return (
              <Text className="pt-4 text-2xl font-bold text-slate-900 dark:text-slate-50">
                {item.text}
              </Text>
            );
          }
          const s = item.s;
          const night = isNight(s.startAt, s.siteTimezone);
          const Icon = night ? Moon : Sun;
          return (
            <View className="gap-2 rounded-xl bg-white p-4 dark:bg-slate-900">
              <View className="flex-row items-center gap-3">
                <Icon color={night ? tokens.brand.primary : tokens.status.warn.fg} size={32} />
                <Text className="flex-1 text-2xl font-bold text-slate-900 dark:text-slate-50">
                  {formatDay(s.startAt, s.siteTimezone, i18n.language)}
                </Text>
              </View>
              <Text className="text-3xl font-extrabold text-slate-900 dark:text-slate-50">
                {formatTime(s.startAt, s.siteTimezone)} – {formatTime(s.endAt, s.siteTimezone)}
              </Text>
              <Text className="text-xl text-slate-900 dark:text-slate-50">
                {s.siteName}
                {item.kind === "shift" && item.s.postName ? ` · ${item.s.postName}` : ""}
              </Text>
              {item.kind === "open" ? (
                taken === item.s.id ? (
                  <Text className="text-xl font-semibold text-status-ok-fg dark:text-status-dark-ok-fg">
                    {t("shifts.taken")}
                  </Text>
                ) : (
                  <BigButton
                    status="ok"
                    icon={CalendarCheck}
                    label={t("shifts.take")}
                    onPress={() =>
                      void api("POST", `/v1/me/open-shifts/${item.s.id}/claim`)
                        .then(() => {
                          feedback.success();
                          setTaken(item.s.id);
                          void load();
                        })
                        .catch(() => feedback.error())
                    }
                  />
                )
              ) : null}
            </View>
          );
        }}
      />
      <View className="p-4">
        <SosBar />
      </View>
    </SafeAreaView>
  );
}
