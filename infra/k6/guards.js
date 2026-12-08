/**
 * Guard traffic at the SPEC §3 rates (docs/LOAD_TEST.md, DECISIONS D-113):
 *
 *   pings    1,000 location points/s (POINTS_PER_BATCH points per upload, default 4 — a phone that
 *            takes a fix every 30 s and uploads every 2 min)
 *   patrols  35 patrol ticks/s
 *   livemap  one office browser on the live map WebSocket: time from "API took the batch" to
 *            "the browser got the change" (target < 5 s)
 *
 * Warm-up first (WARMUP, default 3m): every phone signs in and clocks in, spread over that time like a
 * shift change (measured on its own as `clock_in`). Then the steady traffic runs for DURATION and the
 * thresholds judge only that part. Thresholds fail the run when a target is missed.
 *
 *   pnpm db:seed --guards 5000 --sites 750        # once: the 5,000-guard demo company + phone keys
 *   RATE_LIMITS=off pnpm --filter @guardops/api start    # sign-in limits off (development only)
 *   k6 run infra/k6/guards.js
 *   k6 run -e POINTS_PER_S=2000 -e DURATION=10m infra/k6/guards.js
 *
 * Settings (-e NAME=value): API_URL, KEYS (default .sim/demo-keys.json), POINTS_PER_S, TICKS_PER_S,
 * POINTS_PER_BATCH, DURATION, WARMUP, PHONES (how many guards take part), OWNER_EMAIL, OWNER_PASSWORD,
 * MFA_SECRET, ORIGIN.
 */
import { check, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";
import ws from "k6/ws";
import { API, onShiftNow, Phone } from "./lib/guard.js";
import { ORIGIN, ownerEmail, ownerPassword, signIn } from "./lib/office.js";

const KEYS = JSON.parse(open(__ENV.KEYS || "../../.sim/demo-keys.json"));
const ON_NOW = onShiftNow(KEYS);
const POINTS_PER_S = Number(__ENV.POINTS_PER_S || 1000);
const TICKS_PER_S = Math.max(1, Math.round(Number(__ENV.TICKS_PER_S || 35))); // k6 rates are whole numbers
const PER_BATCH = Number(__ENV.POINTS_PER_BATCH || 4);
const DURATION = __ENV.DURATION || "5m";
const WARMUP = __ENV.WARMUP || "3m";
const PHONES = Math.min(Number(__ENV.PHONES || 1000), ON_NOW.length);
const UPLOADS_PER_S = Math.max(1, Math.round(POINTS_PER_S / PER_BATCH));

const pointsSent = new Counter("points_sent");
const pointsKept = new Counter("points_kept");
const liveLag = new Trend("live_map_lag_ms", true);
const tickStatus = new Counter("patrol_tick_results");
const liveChanges = new Counter("live_map_changes");

// Each scenario gets its own slice of the on-duty guards, so one phone never sends twice at once.
const pingPhones = Math.max(1, Math.floor(PHONES * 0.8));

export const options = {
  discardResponseBodies: false,
  scenarios: {
    // Shift change: every phone signs in and clocks in once, spread over the warm-up.
    signin: {
      executor: "per-vu-iterations",
      exec: "signin",
      vus: PHONES,
      iterations: 1,
      maxDuration: WARMUP,
    },
    pings: {
      executor: "constant-arrival-rate",
      exec: "pings",
      startTime: WARMUP,
      rate: UPLOADS_PER_S,
      timeUnit: "1s",
      duration: DURATION,
      // Every phone is ready from the start: the API allows 30 uploads a minute per phone, so the
      // uploads must be spread over enough phones (250 a second over 800 phones ≈ 19 a minute each).
      preAllocatedVUs: pingPhones,
      maxVUs: pingPhones,
    },
    patrols: {
      executor: "constant-arrival-rate",
      exec: "patrols",
      startTime: WARMUP,
      rate: TICKS_PER_S,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: Math.max(1, PHONES - pingPhones),
      maxVUs: Math.max(1, PHONES - pingPhones),
    },
    livemap: {
      executor: "constant-vus",
      exec: "livemap",
      startTime: WARMUP,
      vus: 1,
      duration: DURATION,
    },
  },
  thresholds: {
    "http_req_duration{name:clock_in}": ["p(95)<400"],
    "http_req_duration{name:patrol_tick}": ["p(95)<400"],
    "http_req_duration{name:pings}": ["p(95)<400"],
    "http_req_failed{name:pings}": ["rate<0.01"],
    "http_req_failed{name:patrol_tick}": ["rate<0.01"],
    live_map_lag_ms: ["p(95)<5000"],
    dropped_iterations: ["count<100"],
    // A run that sent nothing must not pass.
    "http_reqs{name:pings}": ["count>0"],
    "http_reqs{name:patrol_tick}": ["count>0"],
    live_map_changes: ["count>0"],
  },
  summaryTrendStats: ["avg", "med", "p(90)", "p(95)", "p(99)", "max"],
};

// VU-local: the phone this VU plays (VU numbers are unique across scenarios).
let phone = null;
let idle = false;
let warned = false;

async function myPhone(offset, count) {
  if (idle) return null;
  // A guard may have no shift on now (day off): try other guards in this scenario's slice, so no
  // virtual phone sits idle and swallows its share of the traffic.
  for (let tries = 0; !phone || !phone.card; tries++) {
    if (tries >= 10) {
      idle = true;
      console.warn(`VU ${__VU}: no guard on shift found after 10 tries`);
      return null;
    }
    const i = tries === 0 ? (__VU - 1) % count : Math.floor(Math.random() * count);
    phone = new Phone(KEYS, ON_NOW[offset + i]);
    if (!(await phone.ready())) phone = null;
  }
  return phone;
}

/** Warm-up: this VU's phone signs in and clocks in, after a random wait inside the warm-up. */
export async function signin() {
  const warmS = Number(String(WARMUP).replace(/m$/, "")) * 60 || 180;
  sleep(Math.random() * warmS * 0.6);
  const i = (__VU - 1) % PHONES;
  const p =
    i < pingPhones ? await myPhone(0, pingPhones) : await myPhone(pingPhones, PHONES - pingPhones);
  if (!p) console.warn(`VU ${__VU}: no guard on shift`);
}

export async function pings() {
  const p = await myPhone(0, pingPhones);
  if (!p) return;
  const r = await p.pings(PER_BATCH);
  pointsSent.add(PER_BATCH);
  if (check(r, { "pings accepted": (x) => x.status === 200 })) {
    pointsKept.add(r.json("accepted") || 0);
  } else if (!warned) {
    warned = true; // once per phone
    console.error(`pings ${r.status}: ${String(r.body).slice(0, 300)}`);
  }
}

export async function patrols() {
  const p = await myPhone(pingPhones, Math.max(1, PHONES - pingPhones));
  if (!p) return;
  const r = await p.patrolTick();
  check(r, { "tick answered": (x) => x.status === 200 });
  if (r.status === 200) tickStatus.add(1, { status: String(r.json("results.0.status")) });
}

/** The office side signs in once (an authenticator code works once) and shares the session. */
export function setup() {
  return { cookies: signIn(ownerEmail(), ownerPassword()) };
}

/** One office browser on the live map socket: times every change from "API took it" to "seen". */
export function livemap(data) {
  const cookie = Object.entries(data.cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  const url = `${API.replace(/^http/, "ws")}/socket.io/?EIO=4&transport=websocket`;
  const res = ws.connect(url, { headers: { cookie, origin: ORIGIN } }, (socket) => {
    socket.on("message", (m) => {
      if (m === "2") return socket.send("3"); // engine.io ping → pong
      if (m.startsWith("0")) return socket.send("40"); // open → join the default namespace
      if (m.startsWith("44")) console.error(`live map refused: ${m}`);
      if (!m.startsWith("42")) return;
      const [event, list] = JSON.parse(m.slice(2));
      if (event !== "live:guards" || !Array.isArray(list)) return;
      const now = Date.now();
      for (const d of list) {
        if (!d.acceptedAt) continue;
        liveLag.add(now - Date.parse(d.acceptedAt));
        liveChanges.add(1);
      }
    });
    socket.setTimeout(() => socket.close(), 55_000);
  });
  if (!res || res.status !== 101) {
    console.error(`live map socket: ${res && res.status}`);
    sleep(5);
  }
}
