import { CameraView, useCameraPermissions } from "expo-camera";
import * as Crypto from "expo-crypto";
import { router } from "expo-router";
import { Camera, CircleCheck, Clock, Home, ScanFace } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Text, View } from "react-native";
import { BigButton } from "@/components/big-button";
import { Screen } from "@/components/screen";
import { feedback } from "@/feedback";
import { checkStraight } from "@/lib/liveness";
import { prepareSelfie, safeDelete } from "@/lib/selfie";
import { submitReferencePhoto } from "@/lib/services";
import { useTokens } from "@/theme";
import { GuardDevice } from "../modules/guard-device";

type Step = "intro" | "camera" | "sending" | "sent";

/**
 * Registered face photo (D-041): taken once at setup with the in-app camera (no gallery), one face
 * looking straight. A manager confirms "It's them"; later clock-in photos are compared with it.
 * "Later" is always allowed: the Home screen keeps reminding until it's sent.
 */
export default function ReferencePhotoScreen() {
  const { t } = useTranslation();
  const tokens = useTokens();
  const [perm, requestPerm] = useCameraPermissions();
  const cam = useRef<CameraView>(null);
  const [step, setStep] = useState<Step>("intro");
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (step === "camera" && perm && !perm.granted && perm.canAskAgain) void requestPerm();
  }, [step, perm, requestPerm]);

  const home = () => router.replace("/(tabs)");

  const take = async () => {
    setBusy(true);
    setMsg(null);
    let uri: string | undefined;
    try {
      uri = (await cam.current?.takePictureAsync({ quality: 0.8, exif: false }))?.uri;
      if (!uri) throw new Error("no photo");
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
        return;
      }
      const photoId = Crypto.randomUUID();
      const prepared = await prepareSelfie(uri, photoId);
      setStep("sending");
      try {
        await submitReferencePhoto({ uri: prepared.uri, photoId, sha256: prepared.sha256 });
        feedback.success();
        setStep("sent");
      } catch {
        safeDelete(prepared.uri);
        feedback.error();
        setMsg(t("refPhoto.notSent"));
        setStep("camera");
      }
    } catch {
      if (uri) safeDelete(uri);
      setMsg(t("selfie.failed"));
    } finally {
      setBusy(false);
    }
  };

  if (step === "intro") {
    return (
      <Screen
        title={t("refPhoto.title")}
        say={(tt) => `${tt("refPhoto.title")}. ${tt("refPhoto.body")}`}
        footer={
          <>
            <BigButton
              status="ok"
              icon={Camera}
              label={t("refPhoto.start")}
              onPress={() => setStep("camera")}
            />
            <BigButton status="idle" icon={Clock} label={t("refPhoto.later")} onPress={home} />
          </>
        }
      >
        <View className="items-center gap-6 py-8">
          <ScanFace color={tokens.status.ok.fg} size={120} />
          <Text className="text-center text-2xl leading-9 text-slate-900 dark:text-slate-50">
            {t("refPhoto.body")}
          </Text>
        </View>
      </Screen>
    );
  }

  if (step === "sending") {
    return (
      <Screen title={t("refPhoto.title")} say={(tt) => tt("clock.saving")}>
        <View className="items-center gap-4 py-16">
          <ActivityIndicator size="large" />
          <Text className="text-2xl text-slate-900 dark:text-slate-50">{t("clock.saving")}</Text>
        </View>
      </Screen>
    );
  }

  if (step === "sent") {
    return (
      <Screen
        title={t("refPhoto.title")}
        say={(tt) => tt("refPhoto.sent")}
        footer={<BigButton status="ok" icon={Home} label={t("clock.back")} onPress={home} />}
      >
        <View className="items-center gap-6 py-10">
          <CircleCheck color={tokens.status.ok.fg} size={120} />
          <Text className="text-center text-2xl font-semibold leading-9 text-slate-900 dark:text-slate-50">
            {t("refPhoto.sent")}
          </Text>
        </View>
      </Screen>
    );
  }

  if (!perm?.granted) {
    return (
      <Screen
        title={t("refPhoto.title")}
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

  return (
    <Screen
      title={t("refPhoto.title")}
      say={() => msg ?? t("selfie.lookStraight")}
      scroll={false}
      footer={
        busy ? (
          <ActivityIndicator size="large" />
        ) : (
          <BigButton
            status="ok"
            icon={Camera}
            label={t("selfie.take")}
            onPress={() => void take()}
          />
        )
      }
    >
      <Text className="text-center text-3xl font-extrabold text-slate-900 dark:text-slate-50">
        {t("selfie.lookStraight")}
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
