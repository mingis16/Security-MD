import type { EventLocation, LivenessChallenge } from "@guardops/shared";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Crypto from "expo-crypto";
import { router, useLocalSearchParams } from "expo-router";
import {
  Camera,
  CircleCheck,
  Clock,
  Home,
  OctagonAlert,
  QrCode,
  RotateCcw,
  Send,
  TriangleAlert,
} from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Platform, Text, View } from "react-native";
import { BigButton } from "@/components/big-button";
import { Screen } from "@/components/screen";
import { feedback } from "@/feedback";
import { sendEvent, type SendOutcome } from "@/lib/actions";
import { challengeMet, checkStraight, pickChallenge } from "@/lib/liveness";
import { rememberClock } from "@/lib/local-clock";
import { getFix } from "@/lib/location";
import { prepareSelfie, safeDelete } from "@/lib/selfie";
import { kv } from "@/lib/services";
import { useApp } from "@/lib/store";
import { clearPresenceCheck, stopTracking } from "@/lib/tracking-task";
import { useTokens } from "@/theme";
import { GuardDevice } from "../modules/guard-device";

type Step = "gps" | "gpsPoor" | "qr" | "selfie" | "sending" | "done";
const CHALLENGE_TRIES = 8;

/**
 * Clock in / out (spec §9, §12.1): wait for a good GPS fix → scan the post's code (Maximum, or when GPS
 * is weak) → live selfie with a random challenge (strict/maximum, and always after a code) → sign and
 * queue → show the answer (or "saved, will send").
 */
export default function ClockScreen() {
  const { t } = useTranslation();
  const tokens = useTokens();
  const { type } = useLocalSearchParams<{ type: "CLOCK_IN" | "CLOCK_OUT" | "PRESENCE_CHECK" }>();
  const today = useApp((s) => s.today);
  // Presence check (Phase 6): same steps, always with a face photo, never a code.
  const isPresence = type === "PRESENCE_CHECK";
  const check = useApp((s) => s.presenceCheck);
  const card = today?.current ?? null;
  const threshold = card?.site.accuracyThresholdM ?? 50;
  const [step, setStep] = useState<Step>("gps");
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const [fix, setFix] = useState<EventLocation | null>(null);
  const [outcome, setOutcome] = useState<SendOutcome | null>(null);
  const [qr, setQr] = useState<string | null>(null);

  const findGps = async () => {
    setStep("gps");
    setAccuracy(null);
    const f = await getFix({
      wantAccuracyM: threshold,
      maxWaitMs: 25_000,
      onProgress: setAccuracy,
    });
    setFix(f);
    if (!f || f.accuracyM > threshold) setStep("gpsPoor");
    else if (today?.qrRequired && !isPresence) setStep("qr");
    else next(f, null);
  };

  /** A scanned code always needs a face photo too (a code alone could be photographed and shared). */
  const next = (f: EventLocation | null, code: string | null) => {
    if (today?.selfieRequired || code || isPresence) setStep("selfie");
    else void send(f, null, null);
  };

  const send = async (
    f: EventLocation | null,
    code: string | null,
    selfie: {
      uri: string;
      photoId: string;
      sha256: string;
      challenge: LivenessChallenge;
      passed: boolean;
    } | null,
  ) => {
    setStep("sending");
    try {
      const o = await sendEvent({
        type: type ?? "CLOCK_IN",
        assignmentId: card?.assignmentId ?? null,
        location: f,
        selfie,
        qr: code,
        presence: isPresence && check ? { checkId: check.id } : null,
      });
      const rejected = o.kind === "answered" && o.result.status === "rejected";
      if (card && !rejected && !isPresence)
        await rememberClock(kv, card.assignmentId, type === "CLOCK_OUT" ? "out" : "in");
      // Clocked out: send the last points and stop sharing the location now (spec §9.7).
      if (!rejected && type === "CLOCK_OUT") void stopTracking();
      if (!rejected && isPresence) void clearPresenceCheck();
      if (rejected) feedback.error();
      else feedback.success();
      setOutcome(o);
    } catch {
      feedback.error();
      setOutcome({ kind: "queued" });
    }
    setStep("done");
  };

  useEffect(() => {
    void findGps();
  }, []);

  const label = isPresence
    ? t("tracking.presenceTitle")
    : type === "CLOCK_OUT"
      ? t("clock.clockOut")
      : t("clock.clockIn");

  if (step === "gps" || step === "sending") {
    const words = step === "gps" ? t("clock.gpsWait") : t("clock.saving");
    return (
      <Screen title={label} say={() => words}>
        <View className="items-center gap-4 py-16">
          <ActivityIndicator size="large" />
          <Text className="text-2xl text-slate-900 dark:text-slate-50">{words}</Text>
          {step === "gps" && accuracy !== null ? (
            <Text className="text-3xl font-bold text-slate-900 dark:text-slate-50">
              {t("clock.gpsAccuracy", { meters: Math.round(accuracy) })}
            </Text>
          ) : null}
        </View>
      </Screen>
    );
  }

  if (step === "gpsPoor") {
    const words = fix ? t("clock.gpsPoor") : t("clock.gpsNone");
    return (
      <Screen
        title={label}
        say={() => words}
        footer={
          <>
            <BigButton
              status="ok"
              icon={RotateCcw}
              label={t("clock.tryAgain")}
              onPress={() => void findGps()}
            />
            {/* Weak GPS: the post's printed code proves the place instead (a person still checks). */}
            {isPresence ? null : (
              <BigButton
                status="ok"
                icon={QrCode}
                label={t("qr.scan")}
                onPress={() => setStep("qr")}
              />
            )}
            {/* Never lock an honest guard out: send anyway and let a person check it (spec §9). */}
            <BigButton
              status="idle"
              icon={Send}
              label={t("clock.sendAnyway")}
              onPress={() => next(fix, null)}
            />
          </>
        }
      >
        <View className="items-center gap-4 py-8">
          <TriangleAlert color={tokens.status.warn.fg} size={96} />
          <Text className="text-center text-2xl text-slate-900 dark:text-slate-50">{words}</Text>
          {fix ? (
            <Text className="text-3xl font-bold text-slate-900 dark:text-slate-50">
              {t("clock.gpsAccuracy", { meters: Math.round(fix.accuracyM) })}
            </Text>
          ) : null}
        </View>
      </Screen>
    );
  }

  if (step === "qr") {
    return (
      <QrStep
        title={label}
        onScanned={(code) => {
          setQr(code);
          next(fix, code);
        }}
        onSkip={() => next(fix, null)}
      />
    );
  }

  if (step === "selfie") {
    return <SelfieStep title={label} onDone={(s) => void send(fix, qr, s)} />;
  }

  // done
  const r = outcome?.kind === "answered" ? outcome.result : null;
  const view = !r
    ? { icon: Clock, tone: "warn" as const, words: t("clock.resultQueued") }
    : r.status === "rejected"
      ? { icon: OctagonAlert, tone: "danger" as const, words: t("clock.resultRejected") }
      : r.status === "flagged"
        ? { icon: TriangleAlert, tone: "warn" as const, words: t("clock.resultFlagged") }
        : { icon: CircleCheck, tone: "ok" as const, words: t("clock.resultAccepted") };
  const title = isPresence
    ? t("tracking.presenceDone")
    : type === "CLOCK_OUT"
      ? t("clock.clockedOut")
      : t("clock.clockedIn");
  return (
    <Screen
      title={r?.status === "rejected" ? label : title}
      say={() => view.words}
      footer={
        <BigButton
          status="ok"
          icon={Home}
          label={t("clock.back")}
          onPress={() => router.replace("/(tabs)")}
        />
      }
    >
      <View className="items-center gap-6 py-10">
        <view.icon color={tokens.status[view.tone].fg} size={120} strokeWidth={2} />
        <Text className="text-center text-2xl font-semibold leading-9 text-slate-900 dark:text-slate-50">
          {view.words}
        </Text>
      </View>
    </Screen>
  );
}

/**
 * Scan the post's printed code (Phase 4). Any QR is accepted here; the server decides whether it is one
 * of this site's codes. "Can't scan" always continues: the clock-in is then checked by a person.
 */
function QrStep({
  title,
  onScanned,
  onSkip,
}: {
  title: string;
  onScanned: (code: string) => void;
  onSkip: () => void;
}) {
  const { t } = useTranslation();
  const [perm, requestPerm] = useCameraPermissions();
  const done = useRef(false);

  useEffect(() => {
    if (perm && !perm.granted && perm.canAskAgain) void requestPerm();
  }, [perm, requestPerm]);

  if (!perm?.granted) {
    return (
      <Screen
        title={t("qr.title")}
        say={(tt) => tt("qr.cameraNeeded")}
        footer={
          <>
            <BigButton
              status="ok"
              icon={Camera}
              label={t("common.ok")}
              onPress={() => void requestPerm()}
            />
            <BigButton status="idle" icon={Send} label={t("qr.cantScan")} onPress={onSkip} />
          </>
        }
      >
        <Text className="text-2xl text-slate-900 dark:text-slate-50">{t("qr.cameraNeeded")}</Text>
      </Screen>
    );
  }

  return (
    <Screen
      title={title}
      say={(tt) => tt("qr.instruction")}
      scroll={false}
      footer={<BigButton status="idle" icon={Send} label={t("qr.cantScan")} onPress={onSkip} />}
    >
      <Text className="text-center text-3xl font-extrabold text-slate-900 dark:text-slate-50">
        {t("qr.instruction")}
      </Text>
      <View className="flex-1 overflow-hidden rounded-xl">
        <CameraView
          facing="back"
          style={{ flex: 1 }}
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={({ data }) => {
            if (done.current || !data) return;
            done.current = true;
            feedback.success();
            onScanned(data.slice(0, 128));
          }}
        />
      </View>
    </Screen>
  );
}

/**
 * Live selfie (spec §9.4): in-app camera only (no gallery). Photo 1 must show one face looking
 * straight; then a random challenge (turn head / smile) is checked on follow-up frames on the phone.
 * Only photo 1 is sent. If the challenge isn't seen, it's still sent with passed=false (a person checks).
 */
function SelfieStep({
  title,
  onDone,
}: {
  title: string;
  onDone: (s: {
    uri: string;
    photoId: string;
    sha256: string;
    challenge: LivenessChallenge;
    passed: boolean;
  }) => void;
}) {
  const { t } = useTranslation();
  const [perm, requestPerm] = useCameraPermissions();
  const cam = useRef<CameraView>(null);
  const [phase, setPhase] = useState<"straight" | "challenge" | "busy">("straight");
  const [msg, setMsg] = useState<string | null>(null);
  const [challenge] = useState<LivenessChallenge>(() =>
    pickChallenge(Platform.OS === "ios" ? "ios" : "android"),
  );

  useEffect(() => {
    if (perm && !perm.granted && perm.canAskAgain) void requestPerm();
  }, [perm, requestPerm]);

  const shoot = async () => {
    const p = await cam.current?.takePictureAsync({ quality: 0.7, exif: false });
    if (!p?.uri) throw new Error("no photo");
    return p.uri;
  };

  const takeStraight = async () => {
    setPhase("busy");
    setMsg(null);
    try {
      const uri = await shoot();
      const check = checkStraight(await GuardDevice.detectFaces(uri));
      if (check !== "ok") {
        safeDelete(uri);
        setMsg(
          t(
            check === "no_face"
              ? "selfie.noFace"
              : check === "many_faces"
                ? "selfie.manyFaces"
                : check === "too_far"
                  ? "selfie.tooFar"
                  : "selfie.notStraight",
          ),
        );
        setPhase("straight");
        return;
      }
      setPhase("challenge");
      let passed = false;
      for (let i = 0; i < CHALLENGE_TRIES && !passed; i++) {
        await new Promise((r) => setTimeout(r, 600));
        const frame = await shoot();
        passed = challengeMet(challenge, await GuardDevice.detectFaces(frame).catch(() => []));
        safeDelete(frame);
      }
      const photoId = Crypto.randomUUID();
      const prepared = await prepareSelfie(uri, photoId);
      onDone({ uri: prepared.uri, photoId, sha256: prepared.sha256, challenge, passed });
    } catch {
      setMsg(t("selfie.failed"));
      setPhase("straight");
    }
  };

  if (!perm?.granted) {
    return (
      <Screen
        title={t("selfie.title")}
        say={(tt) => tt("selfie.cameraNeeded")}
        footer={
          <BigButton
            status="ok"
            icon={Camera}
            label={t("common.ok")}
            onPress={() => void requestPerm()}
          />
        }
      >
        <Text className="text-2xl text-slate-900 dark:text-slate-50">
          {t("selfie.cameraNeeded")}
        </Text>
      </Screen>
    );
  }

  const instruction =
    phase === "challenge" ? t(`selfie.challenge.${challenge}`) : t("selfie.lookStraight");
  return (
    <Screen
      title={title}
      say={() => instruction}
      scroll={false}
      footer={
        phase === "straight" ? (
          <BigButton
            status="ok"
            icon={Camera}
            label={t("selfie.take")}
            onPress={() => void takeStraight()}
          />
        ) : (
          <ActivityIndicator size="large" />
        )
      }
    >
      <Text className="text-center text-3xl font-extrabold text-slate-900 dark:text-slate-50">
        {instruction}
      </Text>
      {msg ? (
        <Text className="text-center text-xl font-semibold text-status-warn-fg dark:text-status-dark-warn-fg">
          {msg}
        </Text>
      ) : null}
      <View className="flex-1 overflow-hidden rounded-xl">
        <CameraView ref={cam} facing="front" style={{ flex: 1 }} animateShutter={false} />
      </View>
    </Screen>
  );
}
