import {
  CHECKPOINT_QR_PREFIX,
  type EventLocation,
  PATROL_ISSUES,
  PATROL_NOTE_MAX,
  PATROL_VOICE_MAX_SECONDS,
  type PatrolIssue,
} from "@guardops/shared";
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
} from "expo-audio";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Crypto from "expo-crypto";
import { router } from "expo-router";
import {
  Camera,
  Check,
  CircleCheck,
  Clock,
  Home,
  Mic,
  OctagonAlert,
  RotateCcw,
  Send,
  Square,
  Trash2,
  TriangleAlert,
} from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Pressable, Text, TextInput, View } from "react-native";
import { BigButton } from "@/components/big-button";
import { Screen } from "@/components/screen";
import { feedback } from "@/feedback";
import { sendEvent, type SendOutcome } from "@/lib/actions";
import { getFix } from "@/lib/location";
import { patrolView, rememberPatrol, toggleIssue } from "@/lib/patrol";
import { preparePatrolPhoto, prepareVoice, safeDelete } from "@/lib/selfie";
import { kv } from "@/lib/services";
import { useApp } from "@/lib/store";
import { useTokens } from "@/theme";
import { GuardDevice } from "../modules/guard-device";

type Step = "gps" | "gpsPoor" | "scan" | "report" | "photo" | "sending" | "done";
type Media = { id: string; uri: string; sha256: string };

/** Small voice notes: AAC in .m4a, mono, 32 kbit/s → 30 s ≈ 120 KB (server limit 600 KB). */
const VOICE = {
  ...RecordingPresets.LOW_QUALITY,
  extension: ".m4a",
  sampleRate: 22_050,
  numberOfChannels: 1,
  bitRate: 32_000,
  android: { extension: ".m4a", outputFormat: "mpeg4", audioEncoder: "aac" },
} as typeof RecordingPresets.LOW_QUALITY;

/**
 * One patrol round (spec §10.3): find GPS → (checkpoint mode) scan every tag → quick report: "All
 * clear" or problem chips, a short note, optional photo and voice note → sign and queue → answer.
 * The server works out the round from the trusted time; the phone only sends a hint.
 */
export default function PatrolScreen() {
  const { t } = useTranslation();
  const tokens = useTokens();
  const today = useApp((s) => s.today);
  const card = today?.current ?? null;
  const info = card?.patrol ?? null;
  const checkpointMode = info?.mode === "checkpoints" && info.checkpoints.length > 0;
  const threshold = card?.site.accuracyThresholdM ?? 50;
  const [step, setStep] = useState<Step>("gps");
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const [fix, setFix] = useState<EventLocation | null>(null);
  const [scans, setScans] = useState<{ code: string; elapsedMs: number }[]>([]);
  const [issues, setIssues] = useState<PatrolIssue[]>([]);
  const [note, setNote] = useState("");
  const [photo, setPhoto] = useState<Media | null>(null);
  const [voice, setVoice] = useState<(Media & { seconds: number }) | null>(null);
  const [outcome, setOutcome] = useState<SendOutcome | null>(null);

  const findGps = async () => {
    setStep("gps");
    setAccuracy(null);
    const f = await getFix({
      wantAccuracyM: threshold,
      maxWaitMs: checkpointMode ? 10_000 : 25_000,
      onProgress: setAccuracy,
    });
    setFix(f);
    // Checkpoint mode: the tags prove the place, so weak GPS is fine (spec §10.3).
    if (checkpointMode) setStep("scan");
    else if (!f || f.accuracyM > threshold) setStep("gpsPoor");
    else setStep("report");
  };

  useEffect(() => {
    void findGps();
  }, []);

  const noteNeeded = info?.note === "required_on_issue" && issues.length > 0;

  const send = async () => {
    if (!card || !info) return;
    setStep("sending");
    const serverNow = Date.now() + (today ? Date.parse(today.serverTime) - Date.now() : 0);
    const hint = patrolView(card, info, { now: serverNow, tooFar: false, localDone: [] }).slot;
    try {
      const o = await sendEvent({
        type: "PATROL",
        assignmentId: card.assignmentId,
        location: fix,
        selfie: null,
        patrol: {
          slotHint: hint,
          issues,
          note: note.trim() || null,
          checkpoints: scans,
          photo: photo ? { photoId: photo.id, sha256: photo.sha256 } : null,
          voice: voice ? { voiceId: voice.id, sha256: voice.sha256, seconds: voice.seconds } : null,
        },
        photo: photo ? { photoId: photo.id, sha256: photo.sha256, uri: photo.uri } : null,
        voice: voice ? { voiceId: voice.id, sha256: voice.sha256, uri: voice.uri } : null,
      });
      const rejected = o.kind === "answered" && o.result.status === "rejected";
      if (hint && !rejected) await rememberPatrol(kv, card.assignmentId, hint);
      if (rejected) feedback.error();
      else feedback.success();
      setOutcome(o);
    } catch {
      feedback.error();
      setOutcome({ kind: "queued" });
    }
    setStep("done");
  };

  const title = t("patrol.title");

  if (step === "gps" || step === "sending") {
    const words = step === "gps" ? t("patrol.gpsWait") : t("patrol.sending");
    return (
      <Screen title={title} say={() => words}>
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
    // Weak GPS can't prove the guard is on site, and the server refuses such a patrol: try again.
    return (
      <Screen
        title={title}
        say={(tt) => tt("patrol.gpsPoor")}
        footer={
          <>
            <BigButton
              status="ok"
              icon={RotateCcw}
              label={t("patrol.tryAgain")}
              onPress={() => void findGps()}
            />
            <BigButton
              status="idle"
              icon={Home}
              label={t("patrol.back")}
              onPress={() => router.back()}
            />
          </>
        }
      >
        <View className="items-center gap-4 py-8">
          <TriangleAlert color={tokens.status.warn.fg} size={96} />
          <Text className="text-center text-2xl text-slate-900 dark:text-slate-50">
            {t("patrol.gpsPoor")}
          </Text>
        </View>
      </Screen>
    );
  }

  if (step === "scan" && info) {
    return (
      <ScanStep
        total={info.checkpoints.length}
        scans={scans}
        onScan={(code) =>
          setScans((s) =>
            s.some((x) => x.code === code)
              ? s
              : [...s, { code, elapsedMs: GuardDevice.elapsedRealtime() }],
          )
        }
        onDone={() => setStep("report")}
      />
    );
  }

  if (step === "photo") {
    return (
      <PhotoStep
        onDone={(p) => {
          if (photo) safeDelete(photo.uri);
          setPhoto(p);
          setStep("report");
        }}
        onCancel={() => setStep("report")}
      />
    );
  }

  if (step === "report") {
    return (
      <Screen
        title={t("patrol.reportTitle")}
        say={(tt) => tt("patrol.reportTitle")}
        footer={
          <BigButton
            testID="patrol-send"
            status={issues.length ? "warn" : "ok"}
            icon={Send}
            label={t("patrol.send")}
            onPress={() => void send()}
            disabled={noteNeeded && !note.trim()}
          />
        }
      >
        <View className="flex-row flex-wrap gap-3">
          <Chip
            testID="issue-clear"
            label={t("patrol.allClear")}
            selected={issues.length === 0}
            onPress={() => setIssues(toggleIssue(issues, "clear"))}
          />
          {PATROL_ISSUES.map((i) => (
            <Chip
              key={i}
              testID={`issue-${i}`}
              label={t(`patrol.issue.${i}`)}
              selected={issues.includes(i)}
              danger={i === "fire" || i === "suspicious"}
              onPress={() => setIssues(toggleIssue(issues, i))}
            />
          ))}
        </View>
        <Text className="text-lg font-semibold text-slate-600 dark:text-slate-400">
          {noteNeeded ? t("patrol.noteRequired") : t("patrol.noteLabel")}
        </Text>
        <TextInput
          testID="patrol-note"
          value={note}
          onChangeText={(v) => setNote(v.slice(0, PATROL_NOTE_MAX))}
          placeholder={t("patrol.notePlaceholder")}
          multiline
          maxLength={PATROL_NOTE_MAX}
          className="min-h-24 rounded-xl border-2 border-slate-300 bg-white p-3 text-xl text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-50"
        />
        {info?.photoNotes ? (
          <BigButton
            status={photo ? "ok" : "idle"}
            icon={photo ? Check : Camera}
            label={photo ? t("patrol.photoAdded") : t("patrol.photo")}
            sublabel={photo ? t("patrol.photoRetake") : undefined}
            onPress={() => setStep("photo")}
          />
        ) : null}
        {info?.voiceNotes ? (
          <VoiceNote
            voice={voice}
            onDone={setVoice}
            onDelete={() => {
              if (voice) safeDelete(voice.uri);
              setVoice(null);
            }}
          />
        ) : null}
      </Screen>
    );
  }

  // done
  const r = outcome?.kind === "answered" ? outcome.result : null;
  const view = !r
    ? { icon: Clock, tone: "warn" as const, words: t("patrol.resultQueued") }
    : r.status === "rejected"
      ? { icon: OctagonAlert, tone: "danger" as const, words: t("patrol.resultRejected") }
      : r.status === "duplicate"
        ? { icon: CircleCheck, tone: "ok" as const, words: t("patrol.resultDuplicate") }
        : r.status === "flagged"
          ? { icon: TriangleAlert, tone: "warn" as const, words: t("patrol.resultFlagged") }
          : { icon: CircleCheck, tone: "ok" as const, words: t("patrol.resultAccepted") };
  return (
    <Screen
      title={title}
      say={() => view.words}
      footer={
        <BigButton
          status="ok"
          icon={Home}
          label={t("patrol.back")}
          onPress={() => router.replace("/(tabs)")}
        />
      }
    >
      <View className="items-center gap-6 py-10">
        <view.icon color={tokens.status[view.tone].fg} size={120} strokeWidth={2} />
        <Text
          testID="patrol-result"
          className="text-center text-2xl font-semibold leading-9 text-slate-900 dark:text-slate-50"
        >
          {view.words}
        </Text>
      </View>
    </Screen>
  );
}

function Chip({
  label,
  selected,
  danger,
  onPress,
  testID,
}: {
  label: string;
  selected: boolean;
  danger?: boolean;
  onPress: () => void;
  testID?: string;
}) {
  const on = danger
    ? "border-status-danger-border bg-status-danger-bg dark:border-status-dark-danger-border dark:bg-status-dark-danger-bg"
    : "border-status-ok-border bg-status-ok-bg dark:border-status-dark-ok-border dark:bg-status-dark-ok-bg";
  return (
    <Pressable
      testID={testID}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: selected }}
      accessibilityLabel={label}
      onPress={onPress}
      className={`min-h-16 flex-row items-center gap-2 rounded-xl border-2 px-4 ${
        selected ? on : "border-slate-300 bg-white dark:border-slate-700 dark:bg-slate-900"
      }`}
    >
      {selected ? <Check size={24} color="#0f172a" /> : null}
      <Text className="text-xl font-semibold text-slate-900 dark:text-slate-50">{label}</Text>
    </Pressable>
  );
}

/**
 * Checkpoint mode (QR tags; NFC is deferred to Phase 9): the camera stays open and every tag scanned
 * is ticked off with the phone's boot-clock time, so the server can check each was scanned in this
 * round. The phone can't tell which tag is which (the codes are secret), so it only counts them.
 */
function ScanStep({
  total,
  scans,
  onScan,
  onDone,
}: {
  total: number;
  scans: { code: string }[];
  onScan: (code: string) => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [perm, requestPerm] = useCameraPermissions();
  const last = useRef<string | null>(null);

  useEffect(() => {
    if (perm && !perm.granted && perm.canAskAgain) void requestPerm();
  }, [perm, requestPerm]);

  const count = scans.length;
  return (
    <Screen
      title={t("patrol.scanTitle")}
      say={(tt) => tt("patrol.scanTitle")}
      scroll={false}
      footer={
        <>
          <BigButton
            status="ok"
            icon={Check}
            label={t("patrol.next")}
            onPress={onDone}
            disabled={count < total}
          />
          {count < total ? (
            <BigButton status="idle" icon={Send} label={t("patrol.cantScan")} onPress={onDone} />
          ) : null}
        </>
      }
    >
      <Text className="text-center text-3xl font-extrabold text-slate-900 dark:text-slate-50">
        {t("patrol.scanned", { count, total })}
      </Text>
      {perm?.granted ? (
        <View className="flex-1 overflow-hidden rounded-xl">
          <CameraView
            facing="back"
            style={{ flex: 1 }}
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={({ data }) => {
              if (!data?.startsWith(CHECKPOINT_QR_PREFIX) || data === last.current) return;
              last.current = data;
              if (!scans.some((s) => s.code === data)) feedback.success();
              onScan(data.slice(0, 128));
            }}
          />
        </View>
      ) : (
        <Text className="text-2xl text-slate-900 dark:text-slate-50">{t("qr.cameraNeeded")}</Text>
      )}
    </Screen>
  );
}

/** Back camera only (no gallery): a photo of what the guard saw. */
function PhotoStep({ onDone, onCancel }: { onDone: (p: Media) => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const [perm, requestPerm] = useCameraPermissions();
  const cam = useRef<CameraView>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (perm && !perm.granted && perm.canAskAgain) void requestPerm();
  }, [perm, requestPerm]);

  const take = async () => {
    setBusy(true);
    try {
      const p = await cam.current?.takePictureAsync({ quality: 0.7, exif: false });
      if (!p?.uri) throw new Error("no photo");
      const id = Crypto.randomUUID();
      const prepared = await preparePatrolPhoto(p.uri, id);
      onDone({ id, uri: prepared.uri, sha256: prepared.sha256 });
    } catch {
      setBusy(false);
    }
  };

  return (
    <Screen
      title={t("patrol.photo")}
      say={(tt) => tt("patrol.photo")}
      scroll={false}
      footer={
        busy ? (
          <ActivityIndicator size="large" />
        ) : (
          <>
            <BigButton
              status="ok"
              icon={Camera}
              label={t("patrol.photoTake")}
              onPress={() => void take()}
              disabled={!perm?.granted}
            />
            <BigButton status="idle" icon={Home} label={t("patrol.cancel")} onPress={onCancel} />
          </>
        )
      }
    >
      {perm?.granted ? (
        <View className="flex-1 overflow-hidden rounded-xl">
          <CameraView ref={cam} facing="back" style={{ flex: 1 }} />
        </View>
      ) : (
        <Text className="text-2xl text-slate-900 dark:text-slate-50">
          {t("patrol.cameraNeeded")}
        </Text>
      )}
    </Screen>
  );
}

/** Tap to record (stops by itself after 30 s), tap to stop; delete to try again. */
function VoiceNote({
  voice,
  onDone,
  onDelete,
}: {
  voice: (Media & { seconds: number }) | null;
  onDone: (v: Media & { seconds: number }) => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const recorder = useAudioRecorder(VOICE);
  const state = useAudioRecorderState(recorder, 250);
  const [msg, setMsg] = useState<string | null>(null);
  const seconds = Math.min(PATROL_VOICE_MAX_SECONDS, Math.round(state.durationMillis / 1000));

  const stop = async () => {
    const secs = Math.min(PATROL_VOICE_MAX_SECONDS, state.durationMillis / 1000);
    await recorder.stop();
    await setAudioModeAsync({ allowsRecording: false });
    if (!recorder.uri) return;
    const id = Crypto.randomUUID();
    const v = await prepareVoice(recorder.uri, id);
    onDone({ id, uri: v.uri, sha256: v.sha256, seconds: Math.round(secs * 10) / 10 });
  };

  // Stopped by the 30-second limit.
  useEffect(() => {
    if (!state.isRecording && state.durationMillis > 0 && !voice && recorder.uri) void stop();
  }, [state.isRecording]);

  const start = async () => {
    setMsg(null);
    const p = await requestRecordingPermissionsAsync();
    if (!p.granted) {
      setMsg(t("patrol.micNeeded"));
      return;
    }
    await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
    await recorder.prepareToRecordAsync();
    recorder.record({ forDuration: PATROL_VOICE_MAX_SECONDS });
  };

  if (voice) {
    return (
      <BigButton
        status="ok"
        icon={Trash2}
        label={t("patrol.voiceAdded", { seconds: Math.round(voice.seconds) })}
        sublabel={t("patrol.voiceDelete")}
        onPress={onDelete}
      />
    );
  }
  return (
    <View className="gap-2">
      <BigButton
        status={state.isRecording ? "danger" : "idle"}
        icon={state.isRecording ? Square : Mic}
        label={state.isRecording ? t("patrol.voiceStop", { seconds }) : t("patrol.voice")}
        onPress={() => void (state.isRecording ? stop() : start())}
      />
      {msg ? (
        <Text className="text-xl font-semibold text-status-warn-fg dark:text-status-dark-warn-fg">
          {msg}
        </Text>
      ) : null}
    </View>
  );
}
