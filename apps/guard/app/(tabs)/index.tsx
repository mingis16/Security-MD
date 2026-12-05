import { distanceToPolygonM, type GuardShiftCard } from "@guardops/shared";
import * as Battery from "expo-battery";
import * as Linking from "expo-linking";
import * as Location from "expo-location";
import { router, useFocusEffect } from "expo-router";
import {
  BatteryMedium,
  CloudCheck,
  LogIn,
  LogOut,
  MapPin,
  Navigation,
  Satellite,
  Save,
  ScanFace,
  WifiOff,
} from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Image, Text, View } from "react-native";
import { BigButton } from "@/components/big-button";
import { PatrolCard } from "@/components/patrol-card";
import { Screen } from "@/components/screen";
import { SosBar } from "@/components/sos-bar";
import { StatusChip } from "@/components/status-chip";
import { formatDistance, formatDuration, formatTime } from "@/lib/format";
import { isClockedIn, localClockState } from "@/lib/local-clock";
import { localPatrolSlots, patrolView } from "@/lib/patrol";
import { planPatrolReminders } from "@/lib/reminders";
import { kv, loadToday } from "@/lib/services";
import { useApp } from "@/lib/store";

/** Home (spec §12.1): today's site and post, countdown, the giant context-aware button, status chips. */
export default function HomeScreen() {
  const { t, i18n } = useTranslation();
  const today = useApp((s) => s.today);
  const pending = useApp((s) => s.pending);
  const online = useApp((s) => s.online);
  const [local, setLocal] = useState<"in" | "out" | null>(null);
  const [localPatrols, setLocalPatrols] = useState<number[]>([]);
  const [here, setHere] = useState<{ distanceM: number; accuracyM: number } | null>(null);
  const [battery, setBattery] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const card: GuardShiftCard | null = today?.current ?? null;
  // The server's clock, so countdowns are right even if the phone clock is wrong.
  const offset = today ? Date.parse(today.serverTime) - Date.now() : 0;

  useFocusEffect(
    useCallback(() => {
      void loadToday();
      void Battery.getBatteryLevelAsync().then((l) =>
        setBattery(l >= 0 ? Math.round(l * 100) : null),
      );
      const tick = setInterval(() => setNow(Date.now()), 30_000);
      return () => clearInterval(tick);
    }, []),
  );

  useEffect(() => {
    if (card) void localClockState(kv, card.assignmentId).then(setLocal);
    if (card) void localPatrolSlots(kv, card.assignmentId).then(setLocalPatrols);
  }, [card, pending]);

  // Patrol reminders ring on the phone even without signal; re-planned when the shift changes.
  useEffect(() => {
    void planPatrolReminders(kv, card).catch(() => undefined);
  }, [card?.assignmentId, card?.clockedInAt, card?.clockedOutAt, card?.patrol?.completed.length]);

  // Watch roughly where the guard is, to grey out the button when clearly too far (the server decides).
  useFocusEffect(
    useCallback(() => {
      if (!card) return;
      let sub: Location.LocationSubscription | null = null;
      void Location.getForegroundPermissionsAsync().then((p) => {
        if (!p.granted) return;
        void Location.watchPositionAsync(
          { accuracy: Location.Accuracy.Balanced, timeInterval: 15_000, distanceInterval: 20 },
          (l) =>
            setHere({
              distanceM: distanceToPolygonM(
                [l.coords.longitude, l.coords.latitude],
                card.site.boundary,
              ),
              accuracyM: l.coords.accuracy ?? 999,
            }),
        ).then((s) => (sub = s));
      });
      return () => (sub as Location.LocationSubscription | null)?.remove();
    }, [card]),
  );

  const clockedIn = card ? isClockedIn(card, local) : false;
  const buffer = today?.boundaryBufferM ?? 100;
  const tooFar = !!here && here.distanceM > buffer + Math.min(here.accuracyM, 100);
  const serverNow = now + offset;

  let button;
  if (!card) {
    const next = today?.next[0];
    button = (
      <BigButton
        size="giant"
        status="idle"
        icon={MapPin}
        label={t("clock.noShift")}
        sublabel={
          next
            ? t("clock.nextShift", {
                when: formatTime(next.startAt, next.site.timezone, i18n.language),
              })
            : undefined
        }
        disabled
      />
    );
  } else if (clockedIn) {
    button = (
      <BigButton
        testID="clock-out"
        size="giant"
        status="danger"
        icon={LogOut}
        label={t("clock.clockOut")}
        onPress={() => router.push({ pathname: "/clock", params: { type: "CLOCK_OUT" } })}
      />
    );
  } else if (tooFar) {
    button = (
      <BigButton
        size="giant"
        status="idle"
        icon={MapPin}
        label={t("clock.tooFar")}
        sublabel={t("clock.away", { distance: formatDistance(here!.distanceM) })}
        disabled
      />
    );
  } else {
    button = (
      <BigButton
        testID="clock-in"
        size="giant"
        status="ok"
        icon={LogIn}
        label={t("clock.clockIn")}
        onPress={() => router.push({ pathname: "/clock", params: { type: "CLOCK_IN" } })}
      />
    );
  }

  const patrol =
    card?.patrol && clockedIn
      ? patrolView(card, card.patrol, { now: serverNow, tooFar, localDone: localPatrols })
      : null;

  const starts = card ? Date.parse(card.startAt) - serverNow : 0;
  const ends = card ? Date.parse(card.endAt) - serverNow : 0;

  return (
    <Screen
      title={today?.company.name ?? ""}
      say={(tt) =>
        [
          card ? `${tt("home.site")}: ${card.site.name}` : tt("clock.noShift"),
          card?.post ? `${tt("home.post")}: ${card.post.name}` : "",
          card?.post?.instructions ?? "",
        ]
          .filter(Boolean)
          .join(". ")
      }
      footer={
        <>
          {button}
          <SosBar />
        </>
      }
    >
      {today?.company.logoUrl ? (
        <Image
          source={{ uri: today.company.logoUrl }}
          className="h-14 w-32"
          resizeMode="contain"
          accessibilityIgnoresInvertColors
        />
      ) : null}

      <View className="flex-row flex-wrap gap-2">
        {here ? (
          <StatusChip
            status={here.accuracyM <= (card?.site.accuracyThresholdM ?? 50) ? "ok" : "warn"}
            icon={Satellite}
            label={t("clock.gpsAccuracy", { meters: Math.round(here.accuracyM) })}
          />
        ) : null}
        {!online ? <StatusChip status="warn" icon={WifiOff} label={t("home.offline")} /> : null}
        {pending > 0 ? (
          <StatusChip status="warn" icon={Save} label={t("home.waiting", { count: pending })} />
        ) : (
          <StatusChip status="ok" icon={CloudCheck} label={t("home.allSent")} />
        )}
        {battery !== null ? (
          <StatusChip
            status={battery < 20 ? "warn" : "ok"}
            icon={BatteryMedium}
            label={t("home.battery", { pct: battery })}
          />
        ) : null}
      </View>

      {today && (today.referencePhoto === "none" || today.referencePhoto === "rejected") ? (
        <View
          testID="ref-photo-card"
          className="gap-3 rounded-xl border-2 border-status-warn-border bg-status-warn-bg p-4 dark:border-status-dark-warn-border dark:bg-status-dark-warn-bg"
        >
          <Text className="text-xl font-semibold leading-8 text-status-warn-fg dark:text-status-dark-warn-fg">
            {today.referencePhoto === "rejected" ? t("refPhoto.retake") : t("refPhoto.needed")}
          </Text>
          <BigButton
            status="warn"
            icon={ScanFace}
            label={t("refPhoto.start")}
            onPress={() => router.push("/reference-photo")}
          />
        </View>
      ) : null}

      {patrol ? (
        <PatrolCard
          done={patrol.done}
          total={patrol.total}
          minutesToNext={patrol.minutesToNext}
          state={patrol.state}
          onPress={() => router.push("/patrol")}
        />
      ) : null}

      {card ? (
        <View className="gap-3 rounded-xl bg-white p-4 dark:bg-slate-900">
          <Text className="text-lg text-slate-600 dark:text-slate-400">{t("home.site")}</Text>
          <Text className="text-3xl font-extrabold text-slate-900 dark:text-slate-50">
            {card.site.name}
          </Text>
          {card.post ? (
            <Text className="text-xl text-slate-900 dark:text-slate-50">
              {t("home.post")}: {card.post.name}
            </Text>
          ) : null}
          <Text className="text-3xl font-bold text-slate-900 dark:text-slate-50">
            {formatTime(card.startAt, card.site.timezone, i18n.language)} –{" "}
            {formatTime(card.endAt, card.site.timezone, i18n.language)}
          </Text>
          <Text className="text-xl font-semibold text-slate-900 dark:text-slate-50">
            {starts > 0
              ? t("home.startsIn", { time: formatDuration(starts) })
              : t("home.endsIn", { time: formatDuration(ends) })}
          </Text>
          <BigButton
            status="idle"
            icon={Navigation}
            label={t("home.navigate")}
            onPress={() =>
              void Linking.openURL(
                `https://www.google.com/maps/dir/?api=1&destination=${card.site.center[1]},${card.site.center[0]}`,
              )
            }
          />
          <Text className="pt-2 text-lg font-semibold text-slate-600 dark:text-slate-400">
            {t("home.instructions")}
          </Text>
          <Text className="text-xl leading-8 text-slate-900 dark:text-slate-50">
            {card.post?.instructions || t("home.noInstructions")}
          </Text>
        </View>
      ) : null}
    </Screen>
  );
}
