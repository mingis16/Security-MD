import { Camera as CameraPerms } from "expo-camera";
import * as Location from "expo-location";
import { router } from "expo-router";
import { Camera, Check, MapPin, ShieldCheck, type LucideIcon } from "lucide-react-native";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Text, View } from "react-native";
import { BigButton } from "@/components/big-button";
import { PinPad } from "@/components/pin-pad";
import { Screen } from "@/components/screen";
import { feedback } from "@/feedback";
import { ApiError } from "@/lib/api";
import { runIntegrityCheck } from "@/lib/services";
import { activate } from "@/lib/session";
import { useTokens } from "@/theme";
import { isAvailable } from "../modules/guard-device";

type Step = "code" | "pin" | "pin2" | "consent" | "location" | "camera" | "working" | "error";
const PIN_LENGTH = 4;

/**
 * Set up this phone (spec §12.1): the 8-digit code from the manager → a new PIN, typed twice → photo
 * consent (§9.4) → a picture explainer before each OS permission prompt → hardware key + activation.
 */
export default function ActivateScreen() {
  const { t } = useTranslation();
  const tokens = useTokens();
  const [step, setStep] = useState<Step>("code");
  const [code, setCode] = useState("");
  const [pin, setPin] = useState("");
  const [pin2, setPin2] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (step === "code" && code.length === 8) setStep("pin");
  }, [step, code]);
  useEffect(() => {
    if (step === "pin" && pin.length === PIN_LENGTH) setStep("pin2");
  }, [step, pin]);
  useEffect(() => {
    if (step !== "pin2" || pin2.length !== PIN_LENGTH) return;
    if (pin2 === pin) setStep("consent");
    else {
      feedback.error();
      setError(t("activate.pinMismatch"));
      setPin("");
      setPin2("");
      setStep("pin");
    }
  }, [step, pin, pin2, t]);

  const run = async () => {
    setStep("working");
    try {
      await activate(code, pin);
      feedback.success();
      // Phone safety check right away (D-040), then the registered face photo (D-041).
      void runIntegrityCheck({ force: true });
      router.replace("/reference-photo");
    } catch (e) {
      feedback.error();
      setError(
        e instanceof ApiError
          ? e.code === "CODE_INVALID"
            ? t("activate.codeWrong")
            : t("common.error")
          : t("common.noSignal"),
      );
      setCode("");
      setPin("");
      setPin2("");
      setStep("error");
    }
  };

  if (!isAvailable) {
    return (
      <Screen title={t("activate.title")} say={(tt) => tt("activate.noSecurity")}>
        <Text className="text-2xl text-slate-900 dark:text-slate-50">
          {t("activate.noSecurity")}
        </Text>
      </Screen>
    );
  }

  const explainer = (
    icon: LucideIcon,
    title: string,
    body: string,
    onOk: () => void,
    sayKeys: string[],
  ) => (
    <Screen
      title={title}
      say={(tt) => sayKeys.map((k) => tt(k)).join(". ")}
      footer={<BigButton status="ok" icon={Check} label={t("activate.allow")} onPress={onOk} />}
    >
      <View className="items-center gap-6 py-6">
        {(() => {
          const Icon = icon;
          return <Icon color={tokens.brand.primary} size={110} strokeWidth={2} />;
        })()}
        <Text className="text-center text-2xl leading-9 text-slate-900 dark:text-slate-50">
          {body}
        </Text>
      </View>
    </Screen>
  );

  switch (step) {
    case "code":
    case "error":
      return (
        <Screen title={t("activate.title")} say={(tt) => tt("activate.code")}>
          <Text className="text-2xl font-semibold text-slate-900 dark:text-slate-50">
            {t("activate.code")}
          </Text>
          {error ? (
            <Text className="text-xl font-semibold text-status-danger-fg dark:text-status-dark-danger-fg">
              {error}
            </Text>
          ) : null}
          <PinPad
            value={code}
            length={8}
            masked={false}
            onChange={(v) => {
              setError(null);
              setStep("code");
              setCode(v);
            }}
          />
        </Screen>
      );
    case "pin":
    case "pin2": {
      const second = step === "pin2";
      return (
        <Screen
          title={t("activate.title")}
          say={(tt) => tt(second ? "activate.pinAgain" : "activate.pin")}
        >
          <Text className="text-2xl font-semibold text-slate-900 dark:text-slate-50">
            {t(second ? "activate.pinAgain" : "activate.pin")}
          </Text>
          {error && !second ? (
            <Text className="text-xl font-semibold text-status-danger-fg dark:text-status-dark-danger-fg">
              {error}
            </Text>
          ) : null}
          <PinPad
            value={second ? pin2 : pin}
            length={PIN_LENGTH}
            onChange={second ? setPin2 : setPin}
          />
        </Screen>
      );
    }
    case "consent":
      return explainer(
        ShieldCheck,
        t("activate.consentTitle"),
        t("activate.consentBody"),
        () => setStep("location"),
        ["activate.consentTitle", "activate.consentBody"],
      );
    case "location":
      return explainer(
        MapPin,
        t("activate.permTitleLocation"),
        t("activate.permBodyLocation"),
        () => {
          void Location.requestForegroundPermissionsAsync().finally(() => setStep("camera"));
        },
        ["activate.permTitleLocation", "activate.permBodyLocation"],
      );
    case "camera":
      return explainer(
        Camera,
        t("activate.permTitleCamera"),
        t("activate.permBodyCamera"),
        () => {
          void CameraPerms.requestCameraPermissionsAsync().finally(() => void run());
        },
        ["activate.permTitleCamera", "activate.permBodyCamera"],
      );
    case "working":
      return (
        <Screen title={t("activate.title")} say={(tt) => tt("activate.working")}>
          <View className="items-center gap-4 py-16">
            <ActivityIndicator size="large" />
            <Text className="text-2xl text-slate-900 dark:text-slate-50">
              {t("activate.working")}
            </Text>
          </View>
        </Screen>
      );
  }
}
