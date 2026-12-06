import { useFocusEffect } from "expo-router";
import {
  ChevronLeft,
  ChevronRight,
  CircleMinus,
  CirclePlus,
  MessageCircleQuestion,
  Send,
  Wallet,
} from "lucide-react-native";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text, TextInput, View } from "react-native";
import { BigButton } from "@/components/big-button";
import { Screen } from "@/components/screen";
import { SosBar } from "@/components/sos-bar";
import { StatusChip } from "@/components/status-chip";
import { feedback } from "@/feedback";
import { api, ApiError, isOffline } from "@/lib/api";
import {
  addMonths,
  lineText,
  moneyText,
  monthKeyIn,
  monthName,
  type MyPay,
  payWords,
} from "@/lib/my-pay";
import { kv } from "@/lib/services";
import { useTokens } from "@/theme";

const cacheKey = (period: string) => `pay.cache.${period}`;
const QUESTION_MAX = 1000;

/**
 * My Pay (spec §11.5, Phase 8): this month's take-home in big numbers, salary / added / taken off,
 * the reasons line by line, past payslips, and "Ask about my pay". 🔊 reads it all out. The last
 * copy of each month is kept on the phone for when there is no network.
 */
export default function PayScreen() {
  const { t, i18n } = useTranslation();
  const tokens = useTokens();
  const locale = i18n.language === "kri" ? "en-SL" : i18n.language;
  // The phone's own time zone is the company's in practice; near midnight on the 1st it only decides
  // which month opens first.
  const thisMonth = monthKeyIn(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [period, setPeriod] = useState(thisMonth);
  const [data, setData] = useState<MyPay | null>(null);
  const [offline, setOffline] = useState(false);
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (p: string) => {
    try {
      const r = await api<MyPay>("GET", `/v1/me/pay?period=${p}`);
      setData(r);
      setOffline(false);
      await kv.set(cacheKey(p), JSON.stringify(r));
    } catch {
      const raw = await kv.get(cacheKey(p));
      setData(raw ? (JSON.parse(raw) as MyPay) : null);
      setOffline(true);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load(period);
    }, [load, period]),
  );

  const go = (by: number) => {
    feedback.tap();
    setSent(null);
    setPeriod((p) => addMonths(p, by));
  };

  const ask = async () => {
    setBusy(true);
    setSent(null);
    try {
      await api("POST", "/v1/me/pay/questions", { period, message: question.trim() });
      feedback.success();
      setQuestion("");
      setAsking(false);
      setSent(t("myPay.sent"));
      void load(period);
    } catch (e) {
      feedback.error();
      setSent(
        isOffline(e)
          ? t("myPay.askOffline")
          : e instanceof ApiError && e.status === 429
            ? t("myPay.askTooMany")
            : t("myPay.askFailed"),
      );
    } finally {
      setBusy(false);
    }
  };

  const m = (v?: string | null) => moneyText(v, data?.currency ?? "SLE", locale);
  const pay = data?.pay;
  const s = pay?.summary;
  const atLatest = period >= thisMonth;

  return (
    <Screen
      title={t("myPay.title")}
      say={(tt) => (data ? payWords(tt, data, locale) : tt("myPay.nothing"))}
      footer={<SosBar />}
    >
      <View className="flex-row items-center justify-between">
        <Pressable
          testID="pay-prev"
          accessibilityRole="button"
          accessibilityLabel={t("myPay.prev")}
          onPress={() => go(-1)}
          className="h-14 w-14 items-center justify-center rounded-full bg-white dark:bg-slate-900"
        >
          <ChevronLeft color={tokens.surface.foreground} size={32} />
        </Pressable>
        <Text testID="pay-month" className="text-2xl font-bold text-slate-900 dark:text-slate-50">
          {monthName(period, locale)}
        </Text>
        <Pressable
          testID="pay-next"
          accessibilityRole="button"
          accessibilityLabel={t("myPay.next")}
          accessibilityState={{ disabled: atLatest }}
          disabled={atLatest}
          onPress={() => go(1)}
          className={`h-14 w-14 items-center justify-center rounded-full bg-white dark:bg-slate-900 ${atLatest ? "opacity-30" : ""}`}
        >
          <ChevronRight color={tokens.surface.foreground} size={32} />
        </Pressable>
      </View>

      {offline ? <StatusChip status="warn" label={t("myPay.offline")} /> : null}

      {!data ? (
        <View className="items-center gap-4 py-8">
          <Wallet color={tokens.surface.mutedForeground} size={80} />
          <Text className="text-center text-xl text-slate-700 dark:text-slate-300">
            {t("myPay.nothing")}
          </Text>
        </View>
      ) : !pay?.ok ? (
        <View
          testID="pay-problem"
          className="rounded-xl border-2 border-status-warn-border bg-status-warn-bg p-4 dark:border-status-dark-warn-border dark:bg-status-dark-warn-bg"
        >
          <Text className="text-xl font-semibold leading-8 text-status-warn-fg dark:text-status-dark-warn-fg">
            {t("myPay.noSalary")}
          </Text>
        </View>
      ) : (
        <>
          <View
            testID="pay-net"
            className="items-center gap-2 rounded-2xl bg-white p-5 dark:bg-slate-900"
          >
            <Text className="text-xl text-slate-600 dark:text-slate-400">
              {pay.estimate ? t("myPay.soFar") : t("myPay.youGet")}
            </Text>
            <Text className="text-5xl font-extrabold text-slate-900 dark:text-slate-50">
              {m(pay.netMinor)}
            </Text>
            <StatusChip
              status={pay.estimate ? "idle" : "ok"}
              label={pay.estimate ? t("myPay.estimate") : t("myPay.final")}
            />
          </View>

          <View className="gap-2 rounded-2xl bg-white p-4 dark:bg-slate-900">
            <Row label={t("myPay.salary")} value={m(pay.baseMinor)} />
            <Row label={t("myPay.added")} value={`+ ${m(pay.addedMinor)}`} tone="ok" />
            <Row label={t("myPay.takenOff")} value={`− ${m(pay.takenOffMinor)}`} tone="danger" />
          </View>

          {s ? (
            <View className="flex-row flex-wrap gap-2">
              <Fact label={t("myPay.days")} value={s.daysWorked} />
              <Fact label={t("myPay.absent")} value={s.absentDays} />
              <Fact label={t("myPay.lateMin")} value={s.lateMinutes} />
            </View>
          ) : null}

          <Text className="text-xl font-bold text-slate-900 dark:text-slate-50">
            {t("myPay.why")}
          </Text>
          <View className="gap-2">
            {pay.lines
              .filter((l) => l.code !== "SALARY")
              .map((l, i) => {
                const amount = BigInt(l.amountMinor);
                const plus = amount > 0n;
                return (
                  <View
                    key={`${l.code}-${l.date ?? ""}-${i}`}
                    testID="pay-line"
                    className="flex-row items-start gap-3 rounded-xl bg-white p-3 dark:bg-slate-900"
                  >
                    {plus ? (
                      <CirclePlus color={tokens.status.ok.solid} size={28} />
                    ) : (
                      <CircleMinus
                        color={
                          l.waived ? tokens.surface.mutedForeground : tokens.status.danger.solid
                        }
                        size={28}
                      />
                    )}
                    <View className="flex-1">
                      <Text className="text-lg font-semibold text-slate-900 dark:text-slate-50">
                        {lineText(t, l)}
                      </Text>
                      {l.date ? (
                        <Text className="text-base text-slate-600 dark:text-slate-400">
                          {l.date}
                        </Text>
                      ) : null}
                      {l.waived ? (
                        <Text className="text-base text-status-ok-fg dark:text-status-dark-ok-fg">
                          {t("myPay.waived", { reason: l.waived.reason })}
                        </Text>
                      ) : null}
                    </View>
                    <Text className="text-lg font-bold text-slate-900 dark:text-slate-50">
                      {plus ? "+ " : amount < 0n ? "− " : ""}
                      {m((amount < 0n ? -amount : amount).toString())}
                    </Text>
                  </View>
                );
              })}
            {pay.lines.every((l) => l.code === "SALARY") ? (
              <Text className="text-lg text-slate-600 dark:text-slate-400">
                {t("myPay.nothingTaken")}
              </Text>
            ) : null}
          </View>
        </>
      )}

      {sent ? (
        <Text
          testID="ask-result"
          className="text-xl font-semibold text-slate-900 dark:text-slate-50"
        >
          {sent}
        </Text>
      ) : null}
      {asking ? (
        <View className="gap-3">
          <TextInput
            testID="ask-input"
            value={question}
            onChangeText={(v) => setQuestion(v.slice(0, QUESTION_MAX))}
            placeholder={t("myPay.askPlaceholder")}
            multiline
            maxLength={QUESTION_MAX}
            className="min-h-24 rounded-xl border-2 border-slate-300 bg-white p-3 text-xl text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-50"
          />
          <BigButton
            testID="ask-send"
            status="ok"
            icon={Send}
            label={t("myPay.send")}
            disabled={busy || !question.trim()}
            onPress={() => void ask()}
          />
        </View>
      ) : (
        <BigButton
          testID="ask-open"
          status="idle"
          icon={MessageCircleQuestion}
          label={t("myPay.ask")}
          onPress={() => {
            setSent(null);
            setAsking(true);
          }}
        />
      )}

      {data?.questions.length ? (
        <View className="gap-2">
          <Text className="text-xl font-bold text-slate-900 dark:text-slate-50">
            {t("myPay.myQuestions")}
          </Text>
          {data.questions.slice(0, 5).map((q) => (
            <View key={q.id} className="gap-1 rounded-xl bg-white p-3 dark:bg-slate-900">
              <Text className="text-lg text-slate-900 dark:text-slate-50">{q.message}</Text>
              <Text className="text-lg font-semibold text-slate-700 dark:text-slate-300">
                {q.answer ? t("myPay.answer", { answer: q.answer }) : t("myPay.waiting")}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {data?.payslips.length ? (
        <View className="gap-2">
          <Text className="text-xl font-bold text-slate-900 dark:text-slate-50">
            {t("myPay.past")}
          </Text>
          {data.payslips.map((p) => (
            <Pressable
              key={p.id}
              testID="past-payslip"
              accessibilityRole="button"
              onPress={() => {
                feedback.tap();
                setSent(null);
                setPeriod(p.period);
              }}
              className="flex-row items-center justify-between rounded-xl bg-white p-4 dark:bg-slate-900"
            >
              <Text className="text-lg text-slate-900 dark:text-slate-50">
                {monthName(p.period, locale)}
              </Text>
              <Text className="text-lg font-bold text-slate-900 dark:text-slate-50">
                {moneyText(p.netMinor, p.currency, locale)}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </Screen>
  );
}

function Row({ label, value, tone }: { label: string; value: string; tone?: "ok" | "danger" }) {
  const color =
    tone === "ok"
      ? "text-status-ok-fg dark:text-status-dark-ok-fg"
      : tone === "danger"
        ? "text-status-danger-fg dark:text-status-dark-danger-fg"
        : "text-slate-900 dark:text-slate-50";
  return (
    <View className="flex-row items-center justify-between">
      <Text className="text-xl text-slate-700 dark:text-slate-300">{label}</Text>
      <Text className={`text-xl font-bold ${color}`}>{value}</Text>
    </View>
  );
}

function Fact({ label, value }: { label: string; value: number }) {
  return (
    <View className="min-w-24 flex-1 items-center rounded-xl bg-white p-3 dark:bg-slate-900">
      <Text className="text-3xl font-extrabold text-slate-900 dark:text-slate-50">{value}</Text>
      <Text className="text-center text-base text-slate-600 dark:text-slate-400">{label}</Text>
    </View>
  );
}
