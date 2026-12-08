/**
 * Alerts, escalation ladders and notifications (spec §14; Phase 7). Shared by the API (settings,
 * Alerts page), the worker (the minute scheduler and sending) and the admin app (the ladder editor).
 *
 * The model:
 * - One incident = one alert row. Late / absent can only happen once per shift.
 * - Each alert kind has a ladder: steps "after N minutes, tell these people". The worker's minute
 *   scheduler runs the step that is due, then moves the alert to the next one. A person acknowledging
 *   or resolving the alert stops the ladder. SOS and wellness repeat their last step until acknowledged.
 * - Each person is told each step once (`dedupKey`). When several alerts reach the same person in the
 *   same minute, they get ONE summary message (digest).
 * - WhatsApp and SMS cost money: a monthly allowance per company. SOS and wellness always go through.
 */
import { z } from "zod";

const int = (min: number, max: number) => z.number().int().min(min).max(max);

export const ALERT_KINDS = [
  "late",
  "absent",
  "sos",
  "wellness_missed",
  "left_site",
  "tracking_lost",
  "presence_missed",
  "patrol_missed",
  "patrol_issue",
  "fake_gps",
] as const;
export const AlertKind = z.enum(ALERT_KINDS);
export type AlertKind = z.infer<typeof AlertKind>;

export const ALERT_STATUSES = ["open", "acknowledged", "resolved"] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

/** Emergencies: never held back by the message allowance, repeat until someone acknowledges. */
export const EMERGENCY_KINDS: ReadonlySet<AlertKind> = new Set(["sos", "wellness_missed"]);

/** Kinds that offer "Send a replacement" (the guard isn't there). */
export const REPLACEABLE_KINDS: ReadonlySet<AlertKind> = new Set(["late", "absent"]);

/** Who a step tells. Supervisors are those of the alert's site; the others are company-wide. */
export const RECIPIENT_GROUPS = ["guard", "site_supervisors", "ops_managers", "owners"] as const;
export const RecipientGroup = z.enum(RECIPIENT_GROUPS);
export type RecipientGroup = z.infer<typeof RecipientGroup>;

/** Roles behind each company-wide group. */
export const GROUP_ROLES: Record<
  Exclude<RecipientGroup, "guard" | "site_supervisors">,
  string[]
> = {
  ops_managers: ["OPS_MANAGER"],
  owners: ["OWNER", "ADMIN"],
};

export const EscalationStep = z.object({
  /** Minutes after the alert was raised. */
  afterMinutes: int(0, 720),
  to: z.array(RecipientGroup).min(1).max(4),
});
export type EscalationStep = z.infer<typeof EscalationStep>;

export const EscalationLadder = z
  .object({
    enabled: z.boolean().default(true),
    steps: z.array(EscalationStep).min(1).max(5),
    /** Emergencies: repeat the last step every N minutes until acknowledged (null = never). */
    repeatEveryMinutes: int(1, 60).nullable().default(null),
    maxRepeats: int(0, 10).default(0),
  })
  .refine(
    (l) => l.steps.every((s, i) => i === 0 || s.afterMinutes > l.steps[i - 1]!.afterMinutes),
    { message: "Each step must come later than the one before", path: ["steps"] },
  );
export type EscalationLadder = z.infer<typeof EscalationLadder>;

const ladder = (
  steps: [number, RecipientGroup[]][],
  repeat?: { every: number; times: number },
): z.input<typeof EscalationLadder> => ({
  enabled: true,
  steps: steps.map(([afterMinutes, to]) => ({ afterMinutes, to })),
  repeatEveryMinutes: repeat?.every ?? null,
  maxRepeats: repeat?.times ?? 0,
});

/**
 * Default ladders (spec §14). "Late" is raised when the guard is `lateAfterMinutes` past the start
 * without a clock-in; its steps count from then: push the guard, +10 the supervisor (red, "Send a
 * replacement"), +30 the ops manager and owner.
 */
export const DEFAULT_LADDERS: Record<AlertKind, z.input<typeof EscalationLadder>> = {
  late: ladder([
    [0, ["guard"]],
    [10, ["site_supervisors"]],
    [30, ["ops_managers", "owners"]],
  ]),
  absent: ladder([[0, ["site_supervisors", "ops_managers"]]]),
  sos: ladder([[0, ["site_supervisors", "ops_managers"]]], { every: 5, times: 3 }),
  wellness_missed: ladder([[0, ["site_supervisors", "ops_managers"]]], { every: 5, times: 3 }),
  left_site: ladder([
    [0, ["site_supervisors"]],
    [15, ["ops_managers"]],
  ]),
  tracking_lost: ladder([
    [0, ["site_supervisors"]],
    [30, ["ops_managers"]],
  ]),
  presence_missed: ladder([[0, ["site_supervisors"]]]),
  patrol_missed: ladder([
    [0, ["site_supervisors"]],
    [30, ["ops_managers"]],
  ]),
  patrol_issue: ladder([[0, ["site_supervisors"]]]),
  fake_gps: ladder([[0, ["site_supervisors", "ops_managers"]]]),
};

export const WellnessSettings = z.object({
  /** "Are you safe?" checks during shifts (spec §12.1, optional; off by default). */
  enabled: z.boolean().default(false),
  everyMinutes: int(30, 240).default(60),
  answerMinutes: int(2, 15).default(5),
});
export type WellnessSettings = z.infer<typeof WellnessSettings>;

const laddersSchema = z
  .object(
    Object.fromEntries(
      ALERT_KINDS.map((k) => [
        k,
        EscalationLadder.default(EscalationLadder.parse(DEFAULT_LADDERS[k])),
      ]),
    ) as Record<AlertKind, z.ZodDefault<typeof EscalationLadder>>,
  )
  .prefault({});

/** `settings.alerts` (Settings → Alerts). */
export const AlertSettings = z.object({
  ladders: laddersSchema,
  wellness: WellnessSettings.prefault({}),
  /** Low-priority patrol problems only show in the admin; high ones follow the ladder. */
  lowPriorityIssuesNotify: z.boolean().default(false),
});
export type AlertSettings = z.infer<typeof AlertSettings>;

// ── channels and people's choices ───────────────────────────────────────────────────────────────

/** push = the guard app (Expo); webpush = the admin website in a browser. */
export const NOTIFY_CHANNELS = ["push", "webpush", "whatsapp", "sms", "email"] as const;
export type NotifyChannel = (typeof NOTIFY_CHANNELS)[number];
/** The channels a staff member can put in order (push is for guards; webpush is always added free). */
export const STAFF_CHANNELS = ["whatsapp", "sms", "email"] as const;
export const StaffChannel = z.enum(STAFF_CHANNELS);
export type StaffChannel = z.infer<typeof StaffChannel>;
/** Cost money, counted against the company's monthly allowance. */
export const PAID_CHANNELS: ReadonlySet<NotifyChannel> = new Set(["whatsapp", "sms"]);

export const DEFAULT_MESSAGE_QUOTA = 1000;
/** The owner is warned once a month at this share of the allowance. */
export const QUOTA_WARN_SHARE = 0.8;

export interface Recipient {
  userId: string;
  role: string;
  locale: string;
  /** Normalised phone (+232…) or null. */
  phone: string | null;
  email: string | null;
  /** Their order, e.g. ["whatsapp", "sms", "email"]. */
  order: StaffChannel[];
  whatsappOptIn: boolean;
  /** Guard app push token (guards only). */
  pushToken: string | null;
  webPushCount: number;
}

export interface ChannelAvailability {
  push: boolean;
  webpush: boolean;
  whatsapp: boolean;
  sms: boolean;
  email: boolean;
}

/**
 * The channels to use for one person, in order: the first is tried now, the rest are fallbacks when it
 * fails. Browser alerts (free) are sent in addition, never as a fallback. Guards get the app push only.
 * Paid channels are left out when the allowance is used up, unless it's an emergency.
 */
export function planChannels(
  r: Recipient,
  available: ChannelAvailability,
  opts: { emergency: boolean; quotaLeft: boolean },
): { primary: NotifyChannel[]; extra: NotifyChannel[] } {
  if (r.role === "GUARD") {
    return { primary: available.push && r.pushToken ? ["push"] : [], extra: [] };
  }
  const can = (c: StaffChannel): boolean => {
    if (!available[c]) return false;
    if (PAID_CHANNELS.has(c) && !opts.quotaLeft && !opts.emergency) return false;
    if (c === "whatsapp") return !!r.phone && r.whatsappOptIn;
    if (c === "sms") return !!r.phone;
    return !!r.email;
  };
  const order = r.order.length ? r.order : [...STAFF_CHANNELS];
  const primary: NotifyChannel[] = order.filter(can);
  // Email is the last resort even if the person left it out, so nobody is silently missed.
  if (!primary.includes("email") && can("email")) primary.push("email");
  const extra: NotifyChannel[] = available.webpush && r.webPushCount > 0 ? ["webpush"] : [];
  return { primary, extra };
}

export function quotaState(
  used: number,
  cap: number,
): { left: boolean; warn: boolean; share: number } {
  const share = cap <= 0 ? 1 : used / cap;
  return { left: used < cap, warn: share >= QUOTA_WARN_SHARE, share };
}

/** One person, one channel, one step of one alert: the key that makes "told once" exact. */
export function dedupKey(alertId: string, step: number, userId: string, channel: NotifyChannel) {
  return `a:${alertId}:${step}:${userId}:${channel}`;
}

// ── messages ────────────────────────────────────────────────────────────────────────────────────

/** What one step says about one alert (rendered into words per language by `renderNotice`). */
export interface NoticeFacts {
  alertId: string;
  kind: AlertKind;
  guardName: string | null;
  siteName: string | null;
  /** Minutes since the shift start (late/absent), or other kind-specific numbers. */
  minutes: number | null;
  at: string;
}

export interface RenderedNotice {
  title: string;
  body: string;
  /** Path in the admin (or app) to open. */
  path: string;
}

type Words = Record<string, string>;

const EN: Words = {
  late: "{guard} has not clocked in at {site} ({min} min late)",
  absent: "{guard} is absent at {site} (no clock-in after {min} min)",
  sos: "SOS from {guard} at {site}",
  wellness_missed: "{guard} did not answer “Are you safe?” at {site}",
  left_site: "{guard} left {site}",
  tracking_lost: "{guard}'s phone stopped sending its location at {site}",
  presence_missed: "{guard} missed a presence check at {site}",
  patrol_missed: "{guard} missed patrols at {site}",
  patrol_issue: "{guard} reported a problem at {site}",
  fake_gps: "{guard} used a fake location app at {site}",
  guard_late: "Your shift at {site} has started. Clock in now.",
  digest: "{n} new alerts: {list}",
  open: "Open the Alerts page",
  someone: "A guard",
  somewhere: "their site",
  quota_warning: "Your company has used {used} of its {cap} WhatsApp/SMS messages this month.",
  quota_over:
    "Your company has used all {cap} WhatsApp/SMS messages this month. Alerts now go by email and the admin website (SOS still sends).",
  test: "Test message from GuardOps. Your alerts will arrive like this.",
  late_short: "not clocked in",
  absent_short: "absent",
  sos_short: "SOS",
  wellness_missed_short: "no answer to “Are you safe?”",
  left_site_short: "left site",
  tracking_lost_short: "tracking lost",
  presence_missed_short: "presence check missed",
  patrol_missed_short: "patrols missed",
  patrol_issue_short: "problem reported",
  fake_gps_short: "fake location",
};

const FR: Words = {
  late: "{guard} n'a pas pointé à {site} ({min} min de retard)",
  absent: "{guard} est absent à {site} (pas de pointage après {min} min)",
  sos: "SOS de {guard} à {site}",
  wellness_missed: "{guard} n'a pas répondu à « Tout va bien ? » à {site}",
  left_site: "{guard} a quitté {site}",
  tracking_lost: "Le téléphone de {guard} n'envoie plus sa position à {site}",
  presence_missed: "{guard} a manqué un contrôle de présence à {site}",
  patrol_missed: "{guard} a manqué des rondes à {site}",
  patrol_issue: "{guard} a signalé un problème à {site}",
  fake_gps: "{guard} a utilisé une fausse position à {site}",
  guard_late: "Votre service à {site} a commencé. Pointez maintenant.",
  digest: "{n} nouvelles alertes : {list}",
  open: "Ouvrir la page Alertes",
  someone: "Un agent",
  somewhere: "son site",
  quota_warning: "Votre entreprise a utilisé {used} de ses {cap} messages WhatsApp/SMS ce mois-ci.",
  quota_over:
    "Votre entreprise a utilisé ses {cap} messages WhatsApp/SMS ce mois-ci. Les alertes passent par e-mail et le site d'administration (le SOS part toujours).",
  test: "Message de test de GuardOps. Vos alertes arriveront ainsi.",
  late_short: "pas de pointage",
  absent_short: "absent",
  sos_short: "SOS",
  wellness_missed_short: "pas de réponse à « Tout va bien ? »",
  left_site_short: "a quitté le site",
  tracking_lost_short: "position perdue",
  presence_missed_short: "contrôle de présence manqué",
  patrol_missed_short: "rondes manquées",
  patrol_issue_short: "problème signalé",
  fake_gps_short: "fausse position",
};

/** Krio (DRAFT, like the guard app's Krio) — only the guard's own push. */
const KRI: Words = {
  ...EN,
  guard_late: "Yu wok don bigin na {site}. Klok in naw.",
};

export const NOTICE_WORDS: Record<string, Words> = { en: EN, fr: FR, kri: KRI };

function fill(t: string, vars: Record<string, string | number>): string {
  return t.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ""));
}

export function words(locale: string): Words {
  return NOTICE_WORDS[locale] ?? EN;
}

/** The words for one alert, for staff (or, `forGuard`, the guard's own push). */
export function renderNotice(f: NoticeFacts, locale: string, forGuard = false): RenderedNotice {
  const w = words(locale);
  const vars = {
    guard: f.guardName ?? w.someone!,
    site: f.siteName ?? w.somewhere!,
    min: f.minutes ?? "",
  };
  if (forGuard) {
    return { title: "GuardOps", body: fill(w.guard_late!, vars), path: "/clock" };
  }
  const body = fill(w[f.kind] ?? f.kind, vars);
  return {
    title: f.kind === "sos" ? "🚨 SOS" : "GuardOps",
    body,
    path: `/alerts?id=${f.alertId}`,
  };
}

/** Several alerts for one person in the same minute become one message. */
export function renderDigest(facts: NoticeFacts[], locale: string): RenderedNotice {
  if (facts.length === 1) return renderNotice(facts[0]!, locale);
  const w = words(locale);
  const counts = new Map<AlertKind, number>();
  for (const f of facts) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1);
  const list = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${n} × ${w[`${k}_short`] ?? k}`)
    .join(", ");
  const urgent = facts.some((f) => EMERGENCY_KINDS.has(f.kind));
  return {
    title: urgent ? "🚨 GuardOps" : "GuardOps",
    body: `${fill(w.digest!, { n: facts.length, list })}. ${w.open}.`,
    path: "/alerts",
  };
}

export function renderSystem(
  key: "quota_warning" | "quota_over" | "test",
  locale: string,
  vars: Record<string, string | number> = {},
): RenderedNotice {
  return { title: "GuardOps", body: fill(words(locale)[key]!, vars), path: "/settings/alerts" };
}

// ── API shapes ─────────────────────────────────────────────────────────────────────────────────

export interface AlertTimelineEntry {
  at: string;
  /** "raised", "step", "repeat", "acknowledged", "resolved", "replaced", "auto_resolved". */
  type: string;
  step?: number;
  by?: string | null;
  byName?: string | null;
  told?: number;
  note?: string | null;
}

export interface AlertListItem {
  id: string;
  kind: AlertKind;
  priority: "high" | "low";
  status: AlertStatus;
  siteId: string | null;
  siteName: string | null;
  guardId: string | null;
  guardName: string | null;
  assignmentId: string | null;
  data: Record<string, unknown>;
  createdAt: string;
  acknowledgedAt: string | null;
  acknowledgedByName: string | null;
  resolvedAt: string | null;
  /** Ladder progress: steps done / total. */
  stepsDone: number;
  stepsTotal: number;
}

export interface AlertNotificationView {
  id: string;
  userName: string | null;
  channel: NotifyChannel;
  status: string;
  step: number | null;
  createdAt: string;
  error: string | null;
}

export interface AlertDetail extends AlertListItem {
  timeline: AlertTimelineEntry[];
  notifications: AlertNotificationView[];
  shift: { startAt: string; endAt: string } | null;
}

export const AlertListQuery = z.object({
  /** active = open + acknowledged (default); all = everything. */
  status: z.enum(["open", "acknowledged", "resolved", "active", "all"]).optional(),
  /** Older admin pages: open=1 → active, open=0 → all. */
  open: z.enum(["1", "0"]).optional(),
  kind: AlertKind.optional(),
  siteId: z.uuid().optional(),
  before: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type AlertListQuery = z.infer<typeof AlertListQuery>;

export const ResolveAlertRequest = z.object({
  note: z.string().trim().max(500).optional(),
});

export const ReplaceRequest = z.object({ guardId: z.uuid() });

export interface ReplacementCandidate {
  guardId: string;
  name: string;
  badge: string | null;
  /** Metres from the guard's home site to this site (null if unknown). */
  distanceM: number | null;
  /** Hours already booked in the 7 days around the shift. */
  hoursThisWeek: number;
  warnings: string[];
}

/**
 * Orders replacement guards: nearest first, then fewest hours (spec §12.2). Unknown distances go last.
 * Candidates with a blocking conflict are removed by the caller (checkConflicts).
 */
export function rankReplacements<T extends { distanceM: number | null; hoursThisWeek: number }>(
  xs: readonly T[],
): T[] {
  return [...xs].sort((a, b) => {
    const da = a.distanceM ?? Number.POSITIVE_INFINITY;
    const db = b.distanceM ?? Number.POSITIVE_INFINITY;
    // Within ~2 km, the one who worked less comes first (fairness, rest).
    if (Math.abs(da - db) > 2000 || !Number.isFinite(da) || !Number.isFinite(db)) {
      if (da !== db) return da - db;
    }
    return a.hoursThisWeek - b.hoursThisWeek || da - db;
  });
}

// ── people's notification choices ───────────────────────────────────────────────────────────────

export const MyNotificationsRequest = z.object({
  phone: z.string().trim().max(40).nullable(),
  whatsappOptIn: z.boolean(),
  order: z.array(StaffChannel).min(1).max(3),
});
export type MyNotificationsRequest = z.infer<typeof MyNotificationsRequest>;

export interface MyNotifications {
  phone: string | null;
  email: string | null;
  whatsappOptIn: boolean;
  order: StaffChannel[];
  webPush: { publicKey: string | null; subscriptions: number };
  available: ChannelAvailability;
}

export const WebPushSubscription = z.object({
  endpoint: z.url().max(1000),
  keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(4).max(100) }),
});
export type WebPushSubscription = z.infer<typeof WebPushSubscription>;

export const PushTokenRequest = z.object({
  token: z
    .string()
    .max(200)
    .regex(/^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$/),
});

export interface MessageUsage {
  month: string;
  used: number;
  cap: number;
}

/** Notification job for the worker's `notify` queue (guard pushes from the API, fallbacks). */
export const NotifyJob = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("guard_push"),
    tenantId: z.uuid(),
    userIds: z.array(z.uuid()).min(1).max(1000),
    kind: z.string().max(40),
    data: z.record(z.string(), z.string()),
  }),
  z.object({ type: z.literal("alert_now"), tenantId: z.uuid(), alertId: z.uuid() }),
  z.object({ type: z.literal("fallback"), tenantId: z.uuid(), logId: z.uuid() }),
  z.object({ type: z.literal("test"), tenantId: z.uuid(), userId: z.uuid() }),
]);
export type NotifyJob = z.infer<typeof NotifyJob>;

// ── pushes to guards (shift changes etc.) ───────────────────────────────────────────────────────

export const GUARD_PUSH_KINDS = [
  "shift_added",
  "shift_removed",
  "shift_changed",
  "open_shift",
  "reference_photo",
  "replacement",
  "sos_seen",
] as const;
export type GuardPushKind = (typeof GUARD_PUSH_KINDS)[number];

const GUARD_PUSH: Record<string, Record<GuardPushKind, string>> = {
  en: {
    shift_added: "You have a new shift. Open the app to see it.",
    shift_removed: "One of your shifts was removed. Open the app to see your shifts.",
    shift_changed: "One of your shifts changed. Open the app to see it.",
    open_shift: "A shift is free to take. Open the app to accept it.",
    reference_photo: "Your face photo needs attention. Open the app.",
    replacement: "You are asked to cover a shift at {site}. Open the app.",
    sos_seen: "Help is coming: {name} saw your SOS.",
  },
  fr: {
    shift_added: "Vous avez un nouveau service. Ouvrez l'application.",
    shift_removed: "Un de vos services a été supprimé. Ouvrez l'application.",
    shift_changed: "Un de vos services a changé. Ouvrez l'application.",
    open_shift: "Un service est libre. Ouvrez l'application pour l'accepter.",
    reference_photo: "Votre photo doit être refaite. Ouvrez l'application.",
    replacement: "On vous demande de remplacer à {site}. Ouvrez l'application.",
    sos_seen: "Les secours arrivent : {name} a vu votre SOS.",
  },
  kri: {
    shift_added: "Yu get nyu wok. Opin di ap fɔ si am.",
    shift_removed: "Dɛn don pul wan pan yu wok. Opin di ap.",
    shift_changed: "Wan pan yu wok don chenj. Opin di ap.",
    open_shift: "Wok de we nobɔdi nɔ tek yet. Opin di ap fɔ tek am.",
    reference_photo: "Yu foto nid fɔ chenj. Opin di ap.",
    replacement: "Dɛn want yu fɔ kɔba wok na {site}. Opin di ap.",
    sos_seen: "Ɛp de kam: {name} don si yu SOS.",
  },
};

export function renderGuardPush(
  kind: string,
  locale: string,
  data: Record<string, string>,
): RenderedNotice {
  const table = GUARD_PUSH[locale] ?? GUARD_PUSH.en!;
  const t = (table as Record<string, string>)[kind] ?? GUARD_PUSH.en![kind as GuardPushKind];
  return { title: "GuardOps", body: fill(t ?? kind, data), path: "/" };
}

// ── WhatsApp delivery reports ───────────────────────────────────────────────────────────────────

/**
 * Redis key the worker writes after sending a WhatsApp message: provider message id → "tenantId:logId,…".
 * The webhook (no login, no company) finds the right company's rows from it without a cross-company
 * search. Kept for 7 days — reports come within minutes.
 */
export const whatsappMessageKey = (providerId: string) => `guardops:wa:${providerId}`;
export const WHATSAPP_KEY_TTL_S = 7 * 24 * 3600;

/**
 * Which channels can be used, from the provider settings. A console provider (prints to the log)
 * counts in development and test, never in production. Browser alerts need the VAPID keys.
 */
export function channelAvailability(c: {
  production: boolean;
  push: "console" | "expo";
  whatsapp: "console" | "cloud";
  sms: "console" | "africastalking" | "twilio";
  email: "console" | "smtp";
  vapid: boolean;
}): ChannelAvailability {
  const ok = (real: boolean) => real || !c.production;
  return {
    push: ok(c.push !== "console"),
    webpush: c.vapid,
    whatsapp: ok(c.whatsapp !== "console"),
    sms: ok(c.sms !== "console"),
    email: ok(c.email !== "console"),
  };
}
